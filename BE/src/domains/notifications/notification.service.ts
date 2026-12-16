// 앱 안 알림(벨 아이콘)과 실시간 신호(SSE). 기능: "시안 승인됨", "납품 받음" 같은 소식을 앱 안에서 모아 보고,
// 같은 화면을 보는 다른 사람의 변경이 바로 반영되게 한다.
//
// [언제 만드나]  활동 기록이 남을 때 (activities/activity-log.service.ts record → onActivity, 기록과 같은 트랜잭션)
//   활동 기록은 이미 "생성·수정·삭제·상태 변경은 모두 남긴다"는 규칙이 있어, 알림을 따로 부르는 곳을 서비스마다 두지 않아도
//   새 기능의 기록이 곧 알림이 된다. 받는 사람과 공개 범위는 notification-audience.ts.
//
// [커밋 뒤에 보내기]  알림 행은 트랜잭션 안에서 쓰고, 실시간 신호는 커밋된 뒤 보낸다 (prisma.service.ts afterCommit).
//   롤백된 일을 알리지 않고, 신호를 받은 화면이 다시 읽을 때 이미 바뀐 값을 보게 하기 위해서다.
//
// [정리]
//   - 회원 탈퇴: 내 알림 모두 (user.service.ts withdrawInTx → removeForUser)
//   - 작업실 나가기·내보내짐: 그 작업실의 내 알림 (workspace.service.ts → removeForWorkspace). 더 볼 수 없는 작업실의 소식이 남지 않게
//   - 프로젝트 광고주 제외·담당 해제(MEMBER): 그 프로젝트의 내 알림 (project.service.ts removeProjectMember)
//   - MANAGER 이상에서 MEMBER로 강등: 담당 프로젝트 밖의 그 작업실 알림 (workspace.service.ts removeNotificationsOfDemoted)
//   - 되돌린 활동 기록: 그 기록으로 만든 알림 (invitation.service.ts discardUnqueued → removeForActivity)
//   - 90일이 지난 알림: 주기 정리 (notification.sweeper.ts)
import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ActivityLog, Prisma } from '../../generated/prisma/client';
import { toSkipTake } from '../../core/common/pagination.schema';
import { AuthUser } from '../../core/common/types/auth-user';
import { currentClientId } from '../../core/common/client-context';
import { newPublicId } from '../../core/common/utils/crypto';
import { AppException } from '../../core/errors';
import { Db, PrismaService } from '../../core/infra/prisma/prisma.service';
import { readPreferences } from '../users/preferences';
import { displayName } from '../users/profile';
import { hasRole } from '../workspaces/access.service';
import { iconDataUrl } from '../workspaces/workspace-icon';
import {
  canSee,
  isQuiet,
  payloadFor,
  TARGET_NOTIFY_ACTIONS,
  passesWorkspaceLevel,
  Viewer,
} from './notification-audience';
import { NotificationPage, NotificationView, toNotificationView } from './notification.model';
import { ListNotificationsQuery } from './notification.schema';
import { RealtimeMessage, RealtimeService } from './realtime.service';

/** 알림을 남겨 두는 기간. 이보다 오래된 알림은 주기 정리가 지운다 (읽음 여부와 관계없이) */
export const NOTIFICATION_RETENTION_DAYS = 90;

/**
 * 실시간 연결 티켓(JWT)의 대상(audience). 로그인 토큰(scenarie-api)·소셜 연결 티켓과 달라서 같은 비밀키로 서명했어도
 * 서로 바꿔 쓸 수 없다 (oauth.service.ts LINK_TICKET_AUDIENCE와 같은 방식)
 */
const EVENTS_TICKET_AUDIENCE = 'scenarie-events';

/**
 * 티켓 유효 시간(초).
 * [왜 티켓인가]  브라우저 EventSource는 Authorization 헤더를 보낼 수 없어서 로그인 토큰을 주소(?ticket=)에 실어야 한다.
 *   주소는 프록시·서버 접속 기록에 남으므로 Access Token(15분)을 그대로 싣지 않고, 연결 하나 여는 데만 쓰는 짧은 티켓을 따로 준다.
 *   연결을 연 뒤에는 티켓이 만료돼도 연결은 그대로다. 다시 연결할 때는 새 티켓을 받는다.
 */
export const EVENTS_TICKET_TTL_SEC = 30;

interface EventsTicketPayload {
  sub: string; // users.public_id
  ver: number; // users.token_version (비밀번호 변경 등으로 올라가면 티켓도 무효)
  sid: string; // 로그인 세션 (그 기기가 로그아웃되면 티켓도 무효)
  jti: string; // 1회용 id: 한 번 연결에 쓰면 다시 쓸 수 없다 (티켓이 접근 로그 등으로 새도 다른 연결을 열지 못하게)
}

/** 받을 사람 한 명 */
interface Person {
  publicId: string;
  viewer: Viewer;
}

@Injectable()
export class NotificationService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly jwt: JwtService,
    private readonly realtime: RealtimeService,
  ) {}

  /**
   * 활동 기록 한 건이 남을 때 (기록과 같은 트랜잭션). 받는 사람마다 알림을 쓰고, 커밋된 뒤 실시간 신호를 보낸다.
   * 읽기만 하고(잠그지 않는 일반 조회) 알림 테이블에는 외래 키가 없어, 호출한 트랜잭션의 잠금 순서에 새 잠금을 더하지 않는다.
   */
  async onActivity(db: Db, log: ActivityLog): Promise<void> {
    const activity = { action: log.action, payload: log.payload };
    const { people, workspaceId, projectId } = await this.audience(db, log);

    // 사람이 대상인 활동의 그 사람, 초대의 받는 사람, 행동한 본인 (공개 ID를 한 번에 읽는다).
    // 행동한 본인·대상 사람은 보통 이미 audience에 있어 그 공개 ID를 쓰고, 없는 사람만 DB에서 읽는다
    const targetId = log.targetType === 'member' ? log.targetId : null;
    const invitee = log.targetType === 'invitation' ? await this.invitee(db, log.targetId) : null;
    const missing = [log.actorId, targetId].filter(
      (id): id is bigint => id !== null && !people.has(id),
    );
    const extra = missing.length
      ? await db.user.findMany({
          where: { id: { in: missing } },
          select: { id: true, publicId: true },
        })
      : [];
    const publicIdOf = new Map<bigint, string>([
      ...[...people].map(([id, p]): [bigint, string] => [id, p.publicId]),
      ...extra.map((u): [bigint, string] => [u.id, u.publicId]),
    ]);

    // 알림 받는 사람: 볼 수 있는 사람 + (TARGET_NOTIFY_ACTIONS면) 대상 사람 + (새 초대면) 받는 사람, 본인 제외
    const notify = new Map<bigint, Person>();
    if (!isQuiet(activity)) {
      for (const [id, p] of people) if (canSee(p.viewer, activity)) notify.set(id, p);
      const targetPublicId = targetId ? publicIdOf.get(targetId) : undefined;
      if (targetId && targetPublicId && TARGET_NOTIFY_ACTIONS.includes(log.action)) {
        notify.set(targetId, notify.get(targetId) ?? { publicId: targetPublicId, viewer: 'TEAM' });
      }
      if (invitee && log.action === 'invitation.created') {
        // 초대 내용(작업실·역할)은 받는 사람에게 원래 보이는 것이다 (GET /me/invitations)
        notify.set(invitee.id, { publicId: invitee.publicId, viewer: 'TEAM' });
      }
      // 시스템이 한 일(payload.system, 예: 납품 자동 확정)은 actor_id가 FK용 대리인일 뿐이라 그 사람도 알림을 받아야 한다
      const isSystem = (log.payload as { system?: unknown } | null)?.system === true;
      if (!isSystem) notify.delete(log.actorId);
      // 프로젝트 설정 > 알림에서 이 프로젝트를 끈 사람은 벨 알림을 받지 않는다 (users.preferences.mutedProjects).
      // 아래 'activity' 실시간 신호는 그대로 보낸다: 알림만 끈 것이지 화면이 낡은 채 남으면 안 된다
      // 작업실 알림 단계(ALL·MENTIONS·MUTE, users.preferences.workspaceNotify)도 같은 자리에서 거른다 (passesWorkspaceLevel)
      if (notify.size > 0) {
        const prefs = await db.user.findMany({
          where: { id: { in: [...notify.keys()] } },
          select: { id: true, preferences: true },
        });
        for (const u of prefs) {
          const p = readPreferences(u.preferences);
          // 나를 가리키는 활동: 대상 사람(TARGET_NOTIFY_ACTIONS)이거나 새 초대의 받는 사람
          const aboutMe =
            (u.id === targetId && TARGET_NOTIFY_ACTIONS.includes(log.action)) ||
            (u.id === invitee?.id && log.action === 'invitation.created');
          if (
            (projectId && p.mutedProjects.includes(projectId)) ||
            !passesWorkspaceLevel(p.workspaceNotify[workspaceId] ?? 'ALL', aboutMe)
          )
            notify.delete(u.id);
        }
      }
    }

    const recipients = [...notify.values()].map((p) => p.publicId);
    const rows = [...notify].map(([userId, p]) => ({
      publicId: newPublicId(),
      userId,
      type: log.action,
      workspaceId: log.workspaceId,
      projectId: log.projectId,
      actorId: log.actorId,
      activityId: log.id,
      payload: toJsonInput(payloadFor(p.viewer, activity)),
    }));
    if (rows.length > 0) await db.notification.createMany({ data: rows });

    // 실시간 신호. activity는 행동한 본인(다른 탭)과 대상 사람(내보내진 사람의 화면도 다시 읽어야 한다)에게도 보낸다.
    // 조용한 활동(isQuiet)도 화면은 바뀌었으므로 보낸다. 광고주에게 보이지 않는 활동은 광고주에게 신호도 보내지 않는다
    const activityTo = new Set<string>();
    for (const p of people.values()) if (canSee(p.viewer, activity)) activityTo.add(p.publicId);
    for (const id of [log.actorId, targetId]) {
      const pid = id ? publicIdOf.get(id) : undefined;
      if (pid) activityTo.add(pid);
    }
    const notified = rows.map((r, i) => ({ userId: r.userId, id: r.publicId, to: recipients[i] }));
    const clientId = currentClientId(); // 커밋 뒤 콜백 전에 읽어 둔다 (요청 밖 주기 점검이면 null)
    this.prisma.afterCommit(async () => {
      const unread = await this.unreadCounts(notified.map((n) => n.userId));
      const messages: RealtimeMessage[] = notified.map((n) => ({
        to: [n.to],
        event: 'notification',
        data: { id: n.id, type: log.action, unread: unread.get(n.userId) ?? 0 },
      }));
      messages.push({
        to: [...activityTo],
        event: 'activity',
        // actorId = 행동한 사람(공개 id), clientId = 그 요청을 보낸 탭 (R3). 화면은 clientId가 자기 탭과 같을 때만 신호를 건너뛴다:
        //   그 탭은 저장 뒤 이미 직접 다시 읽었다. 같은 사람의 다른 탭·다른 사람은 모두 다시 읽는다
        data: {
          action: log.action,
          workspaceId,
          projectId,
          actorId: publicIdOf.get(log.actorId) ?? null,
          clientId,
        },
      });
      // 초대가 생기거나(created) 없어지면(revoked·accepted·declined) 받는 사람의 "받은 초대" 수가 바뀐다
      if (invitee) {
        messages.push({
          to: [invitee.publicId],
          event: 'invitation',
          data: { action: log.action },
        });
      }
      await this.realtime.publish(messages);
    });
  }

  /**
   * 활동 기록 없이 시스템이 한 사람에게 알리는 계정 소식 (요금제·결제 안내, billing/billing-notice.service.ts). 호출한 트랜잭션 안에서.
   * 받는 사람 = 요금제를 가진 계정 주인 (요금제는 계정 단위). 작업실에 묶이지 않아 workspace_id는 비운다.
   * 행동한 사람이 없어 actor도 비운다(화면은 'Scenarié'로 보인다).
   * [왜 활동 기록을 거치지 않나]  활동 기록은 actor(사람)와 작업실이 꼭 있어야 하고, 작업실 활동 목록에 남는 '누가 무엇을 했다'는 기록이다.
   *   라이선스가 끝나 감·결제 실패 같은 안내는 사람이 한 일이 아니라서 알림만 쓴다.
   */
  async notifyAccount(
    db: Db,
    userId: bigint,
    type: string,
    payload: Prisma.InputJsonValue,
  ): Promise<void> {
    const user = await db.user.findUniqueOrThrow({
      where: { id: userId },
      select: { publicId: true },
    });
    const id = newPublicId();
    await db.notification.create({ data: { publicId: id, userId, type, payload } });
    this.prisma.afterCommit(async () => {
      const unread = await this.unreadCounts([userId]);
      await this.realtime.publish([
        {
          to: [user.publicId],
          event: 'notification',
          data: { id, type, unread: unread.get(userId) ?? 0 },
        },
      ]);
    });
  }

  /**
   * 이 활동을 볼 수 있는 사람들 (본인 포함, 알림 제외 규칙 적용 전).
   * 작업실 MANAGER 이상은 TEAM, 프로젝트 활동이면 참여자를 더한다 (작업실 역할이 MANAGER 이상이면 TEAM, 작업실 멤버면 MEMBER,
   * 작업실 멤버가 아닌 광고주면 CLIENT. 활동 기록 API의 isClientOnly·canViewOrders와 같은 기준)
   */
  private async audience(
    db: Db,
    log: ActivityLog,
  ): Promise<{ people: Map<bigint, Person>; workspaceId: string; projectId: string | null }> {
    const people = new Map<bigint, Person>();
    const workspace = await db.workspace.findUniqueOrThrow({
      where: { id: log.workspaceId },
      select: {
        publicId: true,
        members: {
          where: { role: { in: ['OWNER', 'MANAGER'] } },
          select: { user: { select: { id: true, publicId: true } } },
        },
      },
    });
    for (const m of workspace.members)
      people.set(m.user.id, { publicId: m.user.publicId, viewer: 'TEAM' });
    if (!log.projectId) return { people, workspaceId: workspace.publicId, projectId: null };

    const project = await db.project.findUniqueOrThrow({
      where: { id: log.projectId },
      select: {
        publicId: true,
        members: {
          select: {
            role: true,
            user: {
              select: {
                id: true,
                publicId: true,
                workspaceMembers: {
                  where: { workspaceId: log.workspaceId },
                  select: { role: true },
                },
              },
            },
          },
        },
      },
    });
    for (const m of project.members) {
      if (people.has(m.user.id)) continue;
      const wsRole = m.user.workspaceMembers[0]?.role;
      const viewer: Viewer = wsRole
        ? hasRole(wsRole, 'MANAGER')
          ? 'TEAM'
          : 'MEMBER'
        : m.role === 'CLIENT'
          ? 'CLIENT'
          : 'MEMBER';
      people.set(m.user.id, { publicId: m.user.publicId, viewer });
    }
    return { people, workspaceId: workspace.publicId, projectId: project.publicId };
  }

  /**
   * 초대를 받는 가입된 계정. 나에게 온 초대 목록(invitation.service.ts listMine)과 같은 기준이다:
   * 초대 이메일과 글자 그대로 같은 계정 이메일, 이메일 인증을 마친 활동 중 계정. (UID 초대도 계정 이메일이 들어 있다)
   */
  private async invitee(db: Db, invitationId: bigint | null) {
    if (!invitationId) return null;
    const inv = await db.invitation.findUnique({
      where: { id: invitationId },
      select: { email: true, inviteeUserId: true },
    });
    if (!inv) return null;
    const user = await db.user.findFirst({
      where: {
        // UID 초대는 그 계정에게만 알린다. 옛 주소로 새로 가입한 사람에게 가지 않게 (invitation-rules.ts isInvitationRecipient)
        ...(inv.inviteeUserId ? { id: inv.inviteeUserId } : {}),
        email: inv.email,
        status: 'ACTIVE',
        deletedAt: null,
        emailVerifiedAt: { not: null },
      },
      select: { id: true, publicId: true, email: true },
    });
    // 이메일 비교 규칙이 글자 그대로(utf8mb4_0900_bin)라 DB에서 이미 같은 값만 나오지만, listMine과 같은 확인을 한 번 더 한다
    return user && user.email === inv.email ? user : null;
  }

  /** 사용자별 안 읽은 알림 수 */
  private async unreadCounts(userIds: bigint[]): Promise<Map<bigint, number>> {
    if (userIds.length === 0) return new Map();
    const groups = await this.prisma.notification.groupBy({
      by: ['userId'],
      where: { userId: { in: userIds }, readAt: null },
      _count: { _all: true },
    });
    return new Map(groups.map((g) => [g.userId, g._count._all]));
  }

  /** 안 읽은 알림 수 */
  unread(userId: bigint): Promise<number> {
    return this.prisma.notification.count({ where: { userId, readAt: null } });
  }

  /** 내 알림 (최신부터). ?unread=true면 안 읽은 것만. meta에 안 읽은 수(unread)가 함께 온다 */
  async list(userId: bigint, query: ListNotificationsQuery): Promise<NotificationPage> {
    const where: Prisma.NotificationWhereInput = {
      userId,
      ...(query.unread === 'true' && { readAt: null }),
      ...(query.type && { type: query.type }),
    };
    const [total, unread, rows] = await this.prisma.$transaction([
      this.prisma.notification.count({ where }),
      this.prisma.notification.count({ where: { userId, readAt: null } }),
      this.prisma.notification.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        ...toSkipTake(query),
      }),
    ]);
    if (rows.length === 0) return { items: [], page: query.page, size: query.size, total, unread };

    // 외래 키·관계가 없어(schema.prisma Notification) 한 페이지에 나온 id만 모아 따로 읽는다
    const ids = <K extends 'actorId' | 'projectId' | 'workspaceId'>(key: K) => [
      ...new Set(rows.flatMap((r) => (r[key] === null ? [] : [r[key]]))),
    ];
    const workspaceIds = ids('workspaceId');
    const [actors, projects, workspaces] = await Promise.all([
      this.prisma.user.findMany({
        where: { id: { in: ids('actorId') } },
        select: {
          id: true,
          publicId: true,
          name: true,
          nickname: true,
          avatar: true,
          // 그 작업실의 별명이 있으면 별명으로 보인다 (활동 기록과 같다, activity-log.service.ts actorWithNickname)
          workspaceMembers: {
            where: { workspaceId: { in: workspaceIds } },
            select: { workspaceId: true, nickname: true },
          },
        },
      }),
      this.prisma.project.findMany({
        where: { id: { in: ids('projectId') } },
        select: { id: true, publicId: true, title: true },
      }),
      this.prisma.workspace.findMany({
        where: { id: { in: workspaceIds } },
        select: { id: true, publicId: true, name: true },
      }),
    ]);
    const actorById = new Map(actors.map((a) => [a.id, a]));
    const projectById = new Map(projects.map((p) => [p.id, p]));
    const workspaceById = new Map(workspaces.map((w) => [w.id, w]));

    const items = rows.map((n): NotificationView => {
      const a = n.actorId === null ? undefined : actorById.get(n.actorId);
      const p = n.projectId === null ? undefined : projectById.get(n.projectId);
      const w = n.workspaceId === null ? undefined : workspaceById.get(n.workspaceId);
      const nickname = a?.workspaceMembers.find((m) => m.workspaceId === n.workspaceId)?.nickname;
      return toNotificationView(n, {
        actor: a && {
          userId: a.publicId,
          name: displayName(a, nickname),
          avatar: iconDataUrl(a.avatar),
        },
        project: p && { id: p.publicId, title: p.title },
        workspace: w && { id: w.publicId, name: w.name },
      });
    });
    return { items, page: query.page, size: query.size, total, unread };
  }

  /** 읽음으로 바꾼다. ids가 없으면 내 알림 모두. 반환: 남은 안 읽은 수 */
  async markRead(
    user: { id: bigint; publicId: string },
    ids?: string[],
  ): Promise<{ unread: number }> {
    const { count } = await this.prisma.notification.updateMany({
      where: { userId: user.id, readAt: null, ...(ids && { publicId: { in: ids } }) },
      data: { readAt: new Date() },
    });
    const unread = await this.unread(user.id);
    // 다른 탭·기기의 벨 숫자와 사이드바 빨간 표시(안 읽은 알림이 있는 탭)도 맞게 신호를 보낸다.
    // 사이드바는 프로젝트 탭을 열면 그 탭의 알림만 읽음으로 바꾼다 (FE2 shell/SideNav.tsx) — 그 뒤 다른 기기에서도 표시가 사라져야 한다
    if (count > 0) {
      await this.realtime.publish([
        { to: [user.publicId], event: 'notification', data: { id: null, type: 'read', unread } },
      ]);
    }
    return { unread };
  }

  /**
   * 내 알림 지우기 (벨 패널의 X·'읽은 알림 지우기'). id를 주면 그것만, readOnly면 읽은 것 모두.
   * 남의 알림은 조건(userId)에서 빠져 조용히 건너뛴다. 지운 뒤 다른 탭의 벨 숫자도 맞게 'notification' 신호를 보낸다
   */
  async remove(
    user: { id: bigint; publicId: string },
    opts: { id?: string; readOnly?: boolean },
  ): Promise<{ unread: number; deleted: number }> {
    if (!opts.id && !opts.readOnly) return { unread: await this.unread(user.id), deleted: 0 };
    const { count } = await this.prisma.notification.deleteMany({
      where: { userId: user.id, ...(opts.id ? { publicId: opts.id } : { readAt: { not: null } }) },
    });
    const unread = await this.unread(user.id);
    if (count > 0) {
      await this.realtime.publish([
        { to: [user.publicId], event: 'notification', data: { id: null, type: 'deleted', unread } },
      ]);
    }
    return { unread, deleted: count };
  }

  /** 회원 탈퇴: 내 알림 모두 (탈퇴 트랜잭션 안에서) */
  async removeForUser(db: Db, userId: bigint): Promise<void> {
    await db.notification.deleteMany({ where: { userId } });
  }

  /** 작업실 나가기·내보내짐: 그 작업실의 내 알림 (같은 트랜잭션, 그 작업실 활동 기록을 남긴 뒤에 부른다) */
  async removeForWorkspace(db: Db, userId: bigint, workspaceId: bigint): Promise<void> {
    await db.notification.deleteMany({ where: { userId, workspaceId } });
  }

  /** 되돌려 지운 활동 기록으로 만든 알림 */
  async removeForActivity(db: Db, activityIds: bigint[]): Promise<void> {
    if (activityIds.length === 0) return;
    await db.notification.deleteMany({ where: { activityId: { in: activityIds } } });
  }

  /** 오래된 알림 정리 (notification.sweeper.ts). 지운 행 수 */
  async prune(now = new Date(), batchSize = 1000, maxBatches = 50): Promise<number> {
    const before = new Date(now.getTime() - NOTIFICATION_RETENTION_DAYS * 24 * 60 * 60_000);
    let total = 0;
    for (let i = 0; i < maxBatches; i++) {
      // 한 문장으로 많이 지우면 인덱스 잠금이 길어져 새 알림을 쓰는 요청이 기다린다. 나눠 지운다 (idempotency.sweeper.ts와 같다)
      const rows = await this.prisma.notification.findMany({
        where: { createdAt: { lt: before } },
        select: { id: true },
        orderBy: { createdAt: 'asc' },
        take: batchSize,
      });
      if (rows.length === 0) break;
      const { count } = await this.prisma.notification.deleteMany({
        where: { id: { in: rows.map((r) => r.id) } },
      });
      total += count;
      if (rows.length < batchSize) break;
    }
    return total;
  }

  // ---------- 실시간 연결 (SSE) ----------

  /** 실시간 연결 티켓 발급 (POST /me/events/ticket). 로그인한 세션·토큰 버전을 담아, 연결할 때 그대로인지 다시 본다 */
  async issueTicket(user: AuthUser): Promise<{ ticket: string; expiresIn: number }> {
    const { tokenVersion } = await this.prisma.user.findUniqueOrThrow({
      where: { id: user.id },
      select: { tokenVersion: true },
    });
    const ticket = await this.jwt.signAsync(
      {
        sub: user.publicId,
        ver: tokenVersion,
        sid: user.sessionId,
        jti: randomUUID(),
      } satisfies EventsTicketPayload,
      { audience: EVENTS_TICKET_AUDIENCE, expiresIn: EVENTS_TICKET_TTL_SEC },
    );
    return { ticket, expiresIn: EVENTS_TICKET_TTL_SEC };
  }

  /**
   * 티켓 확인 (GET /events). 서명·대상·만료를 보고, 로그인 확인(jwt-auth.guard.ts)과 같은 기준으로 계정과 세션이 살아 있는지 본다.
   * 실패: 401 UNAUTHORIZED (위조·만료·다른 용도의 토큰, 그 사이 로그아웃·비밀번호 변경·정지·탈퇴)
   */
  async verifyTicket(
    ticket: string | undefined,
  ): Promise<{ id: bigint; publicId: string; sid: string; ver: number }> {
    const invalid = () =>
      new AppException('UNAUTHORIZED', '실시간 연결이 끊겼어요. 새로고침해 주세요.');
    if (!ticket) throw invalid();
    let payload: EventsTicketPayload;
    try {
      payload = await this.jwt.verifyAsync<EventsTicketPayload>(ticket, {
        audience: EVENTS_TICKET_AUDIENCE,
      });
    } catch {
      throw invalid();
    }
    if (
      typeof payload.sub !== 'string' ||
      typeof payload.sid !== 'string' ||
      !payload.sid ||
      typeof payload.ver !== 'number' ||
      typeof payload.jti !== 'string'
    ) {
      throw invalid();
    }
    // 1회용: 이미 쓴 티켓이면 401 (프론트는 연결할 때마다 새 티켓을 받는다, core/realtime.ts)
    if (!(await this.realtime.claimOnce(`sse:${payload.jti}`, EVENTS_TICKET_TTL_SEC)))
      throw invalid();
    const user = await this.findLiveUser(payload.sub, payload.sid, payload.ver);
    if (!user) throw invalid();
    return { id: user.id, publicId: user.publicId, sid: payload.sid, ver: payload.ver };
  }

  /**
   * 열린 실시간 연결이 아직 유효한지 (notifications.controller.ts가 주기적으로 부른다).
   * 티켓은 연결할 때만 확인하므로, 그 뒤 로그아웃·비밀번호 변경·정지·탈퇴가 있어도 연결이 남아 신호를 계속 받는 것을 막는다.
   */
  async isStreamLive(publicId: string, sid: string, ver: number): Promise<boolean> {
    return (await this.findLiveUser(publicId, sid, ver)) !== null;
  }

  /** 로그인 확인(jwt-auth.guard.ts)과 같은 기준: 계정이 활동 중이고, 세션이 살아 있고, 토큰 버전이 같다 */
  private async findLiveUser(publicId: string, sid: string, ver: number) {
    const user = await this.prisma.user.findFirst({
      where: {
        publicId,
        status: 'ACTIVE',
        deletedAt: null,
        refreshTokens: {
          some: { familyId: sid, revokedAt: null, expiresAt: { gt: new Date() } },
        },
      },
      select: { id: true, publicId: true, tokenVersion: true },
    });
    return user && user.tokenVersion === ver ? user : null;
  }
}

/** payload를 Prisma에 넣을 값으로 (null은 JSON null이 아니라 DB NULL로) */
const toJsonInput = (v: Prisma.JsonValue | null): Prisma.InputJsonValue | typeof Prisma.DbNull =>
  v === null ? Prisma.DbNull : v;
