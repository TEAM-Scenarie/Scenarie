// 활동 기록(activity_logs)을 남기고 조회하는 서비스.
// 기능 명세 "공통 요구사항": 생성·수정·삭제·상태 변경은 activity_logs에 기록한다.
//
// [action 이름 규칙]  <대상>.<동작>  (과거형)
//   workspace.created / workspace.updated / workspace.deleted / workspace.restored (휴지통에서 되살림) / workspace.ownership_transferred
//   member.role_changed / member.removed / member.left / member.withdrawn (회원 탈퇴. actor는 탈퇴한 본인, users/user.service.ts)
//     (member.* 와 workspace.ownership_transferred의 payload에는 대상의 { userId, name }을 함께 남긴다. name은 기록 시점의 이름이라
//      떠난 사람도 기록에서 누구였는지 보인다. 탈퇴 기록의 name은 탈퇴 표시 이름)
//   invitation.created / invitation.revoked / invitation.accepted / invitation.declined
//     (invitation.revoked의 payload.reason: 'revoked' = 직접 취소, 'inviter_*' = 보낸 사람이 초대 권한을 잃어 자동으로 정리된 것.
//      값은 domains/invitations/invitation-rules.ts의 InvitationRevokeReason)
//     (invitation.*의 payload.email은 받는 사람 주소. 받는 사람이 회원 탈퇴하면 탈퇴 표시 이메일로 바뀐다, user.service.ts anonymizeInvitationEmails.
//      UID로 보낸 초대는 email 대신 payload.uid만 남는다, invitations/invitation.model.ts inviteePayload)
//   project.created / project.updated / project.status_changed / project.archived / project.unarchived / project.deleted
//   project.assignee_added / project.assignee_removed / project.client_removed / project.client_left(광고주 스스로 나감)
//   brief.saved (복원이면 payload.restoredFrom) / brief.confirmed (광고주의 확인) / file.uploaded / file.deleted
//   file.restored (휴지통에서 되살림. payload: fileId·name·kind, domains/trash/trash.ts)
//   draft.created / draft.archived / draft_version.requested / draft_version.ready / draft_version.failed
//   draft_version.cancelled (생성 취소, payload.started: 생성을 시작한 뒤 취소했는지)
//   draft_version.review_requested / draft_version.changes_requested / draft_version.approved (payload.imageIndex)
//   draft_version.approval_revoked (MANAGER의 승인 취소. payload.approval: 취소된 승인의 승인자·이미지·시각, payload.note: 취소 이유)
//   quote.sent (제작팀이 광고주에게 견적서를 보냄·다시 보냄. payload: { title, totalKrw }, quote.service.ts)
//   delivery.created / delivery.updated / delivery.discarded / delivery.file_added / delivery.file_removed
//   delivery.sent / delivery.accepted / delivery.revision_requested
//   delivery.auto_accepted (광고주 응답 없이 기한이 지나 시스템이 수령 확정. payload.system: true,
//     actor는 회차를 만든 제작자, delivery-reminder.service.ts)
//   delivery.closed (응답할 수 있는 광고주가 남지 않아 MANAGER가 회차를 닫음. actor는 닫은 사람,
//     payload.reason: 'no_eligible_client', delivery.service.ts close)
//   draft_comment.created (의견. payload: draftId·title·version·versionId·commentId·imageIndex·shared,
//     shared가 true인 것만 광고주에게 보인다 = 남길 때 버전이 광고주에게 공개돼 있었음. isClientVisible)
//   delivery_comment.created (납품 회차 의견. payload: deliveryId·title·round·commentId·fileId·shared,
//     shared 규칙은 위와 같다: 남길 때 회차가 광고주에게 보였음(준비 중·폐기가 아님). delivery-comment.service.ts)
//   share_link.created (payload.hasPassword) / share_link.revoked
//     (share_link.revoked의 payload.reason이 있으면 자동 취소: 'DELIVERY_REVISION_REQUESTED' = 공유한 회차에 수정 요청,
//      'DRAFT_APPROVAL_REVOKED' = 공유한 시안 버전의 승인 취소)
//   → 새 동작을 추가할 때도 이 규칙을 따르고 이 목록에 적는다. 프론트가 action 값으로 문구를 고르기 때문이다.
//   → 광고주에게도 보여줄 동작이면 activity-visibility.ts의 CLIENT_VISIBLE_ACTIONS에도 추가한다.
//
// [payload]  변경 전·후 값 등 화면에 보여줄 정보. 예) { before: { role: 'MEMBER' }, after: { role: 'MANAGER' } }
//   ※ bigint(내부 PK)는 JSON으로 저장할 수 없으므로 넣지 않는다. 사람을 가리킬 때는 publicId를 쓴다.
//
// [트랜잭션 안에서 쓰기]
//   기록은 "실제 변경과 함께 성공하거나 함께 실패"해야 한다. (변경은 됐는데 기록이 없으면 안 됨)
//   그래서 record()의 첫 인자로 트랜잭션 클라이언트(tx)를 받을 수 있게 했다.
//     await this.prisma.$transaction(async (tx) => {
//       await tx.workspace.update(...);
//       await this.activity.record(tx, { ... });
//     });
import { Injectable } from '@nestjs/common';
import { Prisma } from '../../generated/prisma/client';
import { Paginated } from '../../core/common/response.interceptor';
import { Db, PrismaService } from '../../core/infra/prisma/prisma.service'; // Db = PrismaService 또는 트랜잭션 tx
import { AppException } from '../../core/errors';
import {
  ActivityView,
  toActivityView,
  toWorkspaceActivityView,
  WorkspaceActivityView,
} from './activity.model';
import { toSkipTake } from '../../core/common/pagination.schema';
import { AccessService } from '../workspaces/access.service';
import { hasThumbnail } from '../files/file.model';
import { actionsWhere, workspaceActivityWhere } from './activity-filter';
import { ListProjectActivitiesQuery, ListWorkspaceActivitiesQuery } from './activity.schema';
import { NotificationService } from '../notifications/notification.service';
import { clientVisibleWhere, forClientView } from './activity-visibility';

export interface ActivityInput {
  workspaceId: bigint;
  projectId?: bigint; // 프로젝트 관련 기록일 때만
  actorId: bigint; // 누가
  action: string; // 무엇을 (위 규칙)
  targetType: string; // 어떤 대상에 ('workspace', 'member', 'invitation' ...)
  targetId?: bigint;
  payload?: Prisma.InputJsonValue;
}

@Injectable()
export class ActivityLogService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: AccessService,
    private readonly notifications: NotificationService,
  ) {}

  /**
   * db를 생략하면 트랜잭션 없이 바로 기록한다.
   *
   * [알림은 커밋 뒤에 나눈다] (#16)
   *   예전에는 기록과 같은 트랜잭션에서 받는 사람 찾기(중첩 조회 6~10번)와 알림 INSERT까지 했다. 호출한 쪽은 작업실·프로젝트
   *   잠금을 쥔 채라, 업로드·단계 변경·댓글마다 그 시간만큼 다른 요청이 기다렸다.
   *   이제 트랜잭션 안에서는 activity_logs 행(notified_at = NULL)만 쓴다. 이 행이 곧 대기열(outbox)이다:
   *   - 롤백되면 행도 없으니 롤백된 일의 알림은 생기지 않는다 (예전 보장 그대로)
   *   - 커밋되면 afterCommitAwait로 바로 나누고(fanout), 응답 전에 끝나 화면은 예전처럼 알림을 바로 본다
   *   - 그 사이 서버가 죽거나 나누기가 실패하면 행이 NULL로 남아 ActivityFanoutSweeper가 다시 나눈다
   */
  async record(db: Db | undefined, input: ActivityInput): Promise<void> {
    const log = await (db ?? this.prisma).activityLog.create({ data: input, select: { id: true } });
    // 이 앱의 트랜잭션이 아닌 곳(다른 DB 클라이언트로 연 트랜잭션 등)에서 받은 db면 커밋 시점을 알 수 없다.
    // 그때 바로 나누면 아직 커밋되지 않은 행을 기다리다 서로 막히므로, 기다리지 않고 맡겨 둔다
    // (커밋되면 차지 UPDATE가 이어지고, 롤백되면 행이 없어 아무 일도 없다. 놓치면 주기 점검이 나눈다)
    if (db && !this.prisma.inTransaction()) {
      void this.fanout(log.id).catch(() => undefined);
      return;
    }
    await this.prisma.afterCommitAwait(() => this.fanout(log.id));
  }

  /**
   * 여러 건을 기록한다 (보낸 초대 일괄 정리 등). 빈 배열이면 아무것도 하지 않는다.
   * 건마다 알림을 만들려면 활동 기록의 id(알림의 activityId)가 필요해 한 건씩 쓴다. 알림 나누기는 모두 커밋 뒤에 한다(record).
   * 한 번에 들어오는 건수는 사람 한 명이 보낸 초대·담당 프로젝트 수 정도라 크지 않다.
   */
  async recordMany(db: Db, inputs: ActivityInput[]): Promise<void> {
    for (const input of inputs) await this.record(db, input);
  }

  /**
   * 기록 한 건의 알림을 나눈다 (커밋된 뒤, 또는 주기 점검에서). 이미 나눴으면 아무것도 하지 않는다.
   * [한 번만 나누는 방법]  notified_at이 NULL인 행만 바꾸는 UPDATE로 먼저 차지하고, 같은 트랜잭션에서 알림을 쓴다.
   *   요청 쪽과 주기 점검(서버가 여러 대여도)이 겹쳐도 UPDATE는 한쪽만 성공하고, 알림 쓰기가 실패하면 차지도 함께 롤백돼 다음에 다시 한다
   */
  async fanout(id: bigint): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      const claimed = await tx.activityLog.updateMany({
        where: { id, notifiedAt: null },
        data: { notifiedAt: new Date() },
      });
      if (claimed.count === 0) return;
      const log = await tx.activityLog.findUniqueOrThrow({ where: { id } });
      await this.notifications.onActivity(tx, log);
    });
  }

  /** 아직 알림을 못 나눈 기록을 나눈다 (ActivityFanoutSweeper). olderThan보다 먼저 쓴 것만: 막 쓴 것은 요청 쪽이 나누는 중이다 */
  async fanoutPending(olderThan: Date, limit = 100): Promise<number> {
    const rows = await this.prisma.activityLog.findMany({
      where: { notifiedAt: null, createdAt: { lt: olderThan } },
      select: { id: true },
      orderBy: { id: 'asc' },
      take: limit,
    });
    for (const r of rows) await this.fanout(r.id);
    return rows.length;
  }

  /**
   * 워크스페이스 활동 기록 (최신부터). 최소 권한 MANAGER
   * 실패: 400 VALIDATION_FAILED (from이 to보다 늦음), 403 FORBIDDEN, 404 NOT_FOUND
   *
   * [프로젝트 활동도 함께 보여주는 이유]
   *   모든 활동 행에는 workspaceId가 있고, 워크스페이스 MANAGER 이상은 그 워크스페이스의 모든 프로젝트를
   *   볼 수 있다 (access.service.ts의 requireProject: MANAGER면 VIEW 통과). 그래서 프로젝트 활동을 보여줘도
   *   원래 볼 수 있는 범위를 넘지 않는다. 팀 단위 "최근 활동" 화면에는 둘 다 필요하고,
   *   멤버·초대 관리 기록만 보려면 ?scope=workspace 로 거른다.
   *   MEMBER는 담당 프로젝트만 볼 수 있어 이 API를 열지 않는다 (프로젝트별 활동 API를 쓴다).
   */
  async listForWorkspace(
    userId: bigint,
    wid: string,
    query: ListWorkspaceActivitiesQuery,
  ): Promise<Paginated<WorkspaceActivityView>> {
    const me = await this.access.requireWorkspaceRole(userId, wid, 'MANAGER');
    const base = workspaceActivityWhere(me.workspaceId, query);
    if (!base) {
      throw new AppException('VALIDATION_FAILED', '시작 날짜는 끝 날짜와 같거나 그 전이어야 해요.');
    }
    const where = query.feed ? await this.withoutHidden(userId, me.workspaceId, base) : base;
    const [total, logs] = await this.prisma.$transaction([
      this.prisma.activityLog.count({ where }),
      this.prisma.activityLog.findMany({
        where,
        include: {
          actor: actorWithNickname(me.workspaceId),
          project: { select: { publicId: true, title: true } },
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        ...toSkipTake(query),
      }),
    ]);
    return { items: logs.map(toWorkspaceActivityView), page: query.page, size: query.size, total };
  }

  /** 최근 소식에서 내가 지운 것 빼기: 하나씩 지운 기록 + '모두 지우기' 시각까지의 기록 */
  private async withoutHidden(
    userId: bigint,
    workspaceId: bigint,
    base: Prisma.ActivityLogWhereInput,
  ): Promise<Prisma.ActivityLogWhereInput> {
    const clear = await this.prisma.activityFeedClear.findUnique({
      where: { userId_workspaceId: { userId, workspaceId } },
    });
    return {
      AND: [
        base,
        { hides: { none: { userId } } },
        ...(clear ? [{ createdAt: { gt: clear.clearedAt } }] : []),
      ],
    };
  }

  /**
   * 최근 소식에서 기록 하나 지우기 (나에게만 숨김). [권한] MANAGER (최근 소식을 볼 수 있는 사람)
   * 다른 작업실 기록이나 없는 기록이면 404. 이미 지운 것이면 그대로 성공
   */
  async hideForMe(userId: bigint, wid: string, activityId: string): Promise<void> {
    const me = await this.access.requireWorkspaceRole(userId, wid, 'MANAGER');
    const id = /^\d{1,19}$/.test(activityId) ? BigInt(activityId) : null;
    const log = id
      ? await this.prisma.activityLog.findFirst({
          where: { id, workspaceId: me.workspaceId },
          select: { id: true },
        })
      : null;
    if (!log) throw new AppException('NOT_FOUND', '기록을 찾을 수 없어요.');
    await this.prisma.activityHide.upsert({
      where: { userId_activityId: { userId, activityId: log.id } },
      create: { userId, activityId: log.id },
      update: {},
    });
  }

  /** 최근 소식 모두 지우기 (나에게만 숨김): 지금까지의 기록을 숨긴다. 하나씩 지운 표시는 이제 필요 없어 정리한다. [권한] MANAGER */
  async clearForMe(userId: bigint, wid: string): Promise<void> {
    const me = await this.access.requireWorkspaceRole(userId, wid, 'MANAGER');
    const now = new Date();
    await this.prisma.$transaction([
      this.prisma.activityFeedClear.upsert({
        where: { userId_workspaceId: { userId, workspaceId: me.workspaceId } },
        create: { userId, workspaceId: me.workspaceId, clearedAt: now },
        update: { clearedAt: now },
      }),
      this.prisma.activityHide.deleteMany({
        where: { userId, activity: { workspaceId: me.workspaceId, createdAt: { lte: now } } },
      }),
    ]);
  }

  /**
   * 프로젝트 활동 기록 (최신부터). 최소 권한 참여자
   * 광고주는 CLIENT_VISIBLE_ACTIONS에 있는 활동만 보이고, 자동 상태 전이의 팀 내부 이유는 빠진다 (forClientView).
   * 주문 조회 권한이 없는 사람(담당자 MEMBER)은 주문 활동은 보되 금액은 빠진다 (withoutOrderAmount).
   * 진행 상황은 담당자도 알아야 하지만, 금액은 주문 API처럼 MANAGER 이상에게만 보여야 하기 때문이다.
   */
  async listForProject(
    userId: bigint,
    pid: string,
    query: ListProjectActivitiesQuery,
  ): Promise<Paginated<ActivityView>> {
    const { project, projectRole, workspaceRole } = await this.access.requireProject(
      userId,
      pid,
      'VIEW',
    );
    // 워크스페이스 멤버가 아닌 광고주만 제한한다 (워크스페이스 멤버가 광고주로도 등록된 특이한 경우는 전체 공개)
    const isClientOnly = projectRole === 'CLIENT' && workspaceRole === null;

    const where: Prisma.ActivityLogWhereInput = {
      projectId: project.id,
      ...(isClientOnly && clientVisibleWhere),
      // 종류 필터는 AND로 따로 둔다: 광고주 공개 조건(clientVisibleWhere)의 action 조건을 덮어쓰지 않게
      ...(query.actions && { AND: [actionsWhere(query.actions)] }),
    };
    const [total, logs] = await this.prisma.$transaction([
      this.prisma.activityLog.count({ where }),
      this.prisma.activityLog.findMany({
        where,
        include: { actor: actorWithNickname(project.workspaceId) },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        ...toSkipTake(query),
      }),
    ]);
    const items = await this.withDetails(logs, logs.map(toActivityView));
    return {
      items: isClientOnly ? items.map(forClientView) : items,
      page: query.page,
      size: query.size,
      total,
    };
  }
  /**
   * 프로젝트 기록에 짧은 내용을 붙인다 (의견 앞부분, 만든 시안 사진, AI에게 한 말, 의견이 가리킨 파일 이름).
   * [payload에 넣지 않고 읽을 때 원본에서 가져오는 이유]
   *   의견은 지울 수 있다: 기록·알림 payload에 본문을 남기면 지운 뒤에도 보인다. 그래서 지운 의견(deletedAt)은 내용 없이 한 줄만 남는다.
   *   예전 기록도 따로 채우지 않아도 내용이 보인다.
   * 공개 범위는 행을 고를 때(clientVisibleWhere) 이미 정해졌다: 광고주는 광고주에게 공개된 버전·회차의 의견만 받는다.
   *   AI에게 한 말·만든 사진(draft_version.*)은 광고주에게 보이는 행이 아니다.
   */
  private async withDetails(
    logs: { action: string; targetId: bigint | null; payload: Prisma.JsonValue }[],
    items: ActivityView[],
  ): Promise<ActivityView[]> {
    const ids = (action: string) =>
      logs
        .filter((l) => l.action === action && l.targetId !== null)
        .map((l) => l.targetId as bigint);
    const fileIdOf = (p: Prisma.JsonValue) => {
      const v = p && typeof p === 'object' && !Array.isArray(p) ? p.fileId : null;
      return typeof v === 'string' ? v : null;
    };
    const deliveryFileIds = logs
      .filter((l) => l.action === 'delivery_comment.created')
      .map((l) => fileIdOf(l.payload))
      .filter((v): v is string => v !== null);
    const [dc, lc, versions, images, files] = await Promise.all([
      this.prisma.draftComment.findMany({
        where: { id: { in: ids('draft_comment.created') }, deletedAt: null },
        select: { id: true, body: true },
      }),
      this.prisma.deliveryComment.findMany({
        where: { id: { in: ids('delivery_comment.created') }, deletedAt: null },
        select: { id: true, body: true },
      }),
      this.prisma.draftVersion.findMany({
        where: { id: { in: ids('draft_version.requested') } },
        select: { id: true, instructions: true },
      }),
      this.prisma.file.findMany({
        where: { draftVersionId: { in: ids('draft_version.ready') } },
        select: { publicId: true, draftVersionId: true, mimeType: true, width: true, height: true },
        orderBy: { id: 'asc' },
      }),
      this.prisma.file.findMany({
        where: { publicId: { in: deliveryFileIds } },
        select: { publicId: true, originalName: true },
      }),
    ]);
    const body = new Map([...dc, ...lc].map((c) => [`${c.id}`, c.body]));
    const said = new Map(versions.map((v) => [`${v.id}`, v.instructions]));
    const fileName = new Map(files.map((f) => [f.publicId, f.originalName]));
    return items.map((it, i) => {
      const l = logs[i];
      const key = `${l.targetId}`;
      let text: string | undefined;
      if (l.action === 'draft_comment.created') text = excerpt(body.get(key));
      if (l.action === 'delivery_comment.created') {
        text = excerpt(body.get(key));
        const f = fileName.get(fileIdOf(l.payload) ?? '');
        if (text && f) text = `${f} · ${text}`;
      }
      if (l.action === 'draft_version.requested') text = excerpt(said.get(key));
      if (text) return { ...it, detail: { text } };
      if (l.action === 'draft_version.ready') {
        const imgs = images
          .filter((f) => `${f.draftVersionId}` === key)
          .map((f) => ({ fileId: f.publicId, hasThumbnail: hasThumbnail(f) }));
        if (imgs.length) return { ...it, detail: { images: imgs } };
      }
      return it;
    });
  }
}

/** 기록 한 줄에 붙일 짧은 내용의 최대 글자 수 (한 줄로 보인다) */
const DETAIL_MAX = 120;
const excerpt = (s: string | null | undefined) => {
  const one = (s ?? '').replace(/\s+/g, ' ').trim();
  if (!one) return undefined;
  const cps = [...one];
  return cps.length > DETAIL_MAX ? `${cps.slice(0, DETAIL_MAX).join('')}…` : one;
};

/**
 * 기록을 남긴 사람과, 그 사람의 이 작업실 별명 (작업실 별명 → 계정 별명 → 이름 순으로 보인다. users/profile.ts)
 * 이름에 필요한 칸만 고른다: 사용자 행 전체를 읽으면 기록 한 줄마다 프로필 사진·배경 사진 바이트까지 따라온다
 */
function actorWithNickname(workspaceId: bigint) {
  return {
    select: {
      publicId: true,
      name: true,
      nickname: true,
      workspaceMembers: { where: { workspaceId }, select: { nickname: true } },
    },
  } as const;
}
