// AI 시안 검토·수정 요청·승인·의견. (2차)
//
// [검토 상태 흐름]  (draft_versions.review_status)
//   INTERNAL ──검토 요청(제작자)──▶ IN_REVIEW ──승인(광고주)──▶ APPROVED ──승인 취소(MANAGER)──▶ IN_REVIEW
//                                     ├──수정 요청(광고주)──▶ CHANGES_REQUESTED
//                                     └──같은 묶음의 다른 버전 승인·묶음 보관──▶ SUPERSEDED (검토 끝남)
//   수정 요청을 받으면 제작자는 수정 시안(새 버전)을 만들어 다시 검토 요청한다. (draft.service.ts의 createVersion)
//   SUPERSEDED는 승인·수정 요청을 받지 않는다 (409, 다른 버전이 승인됐다는 안내). 승인이 취소되면 IN_REVIEW로 돌아온다.
//
// [프로젝트 상태 자동 전이] (project.service.ts의 systemTransition)
//   검토 요청 → REVIEW / 수정 요청 → DRAFTING / 승인 → APPROVED / 승인 취소 → REVIEW (APPROVED·PRODUCTION이었고, 다른 승인된 묶음이 없을 때)
//
// [승인]
//   광고주(프로젝트 CLIENT)만 할 수 있다. 승인은 "이 방향으로 촬영한다"는 합의의 증거라서
//   approvals 행은 만든 뒤 수정하지 않고, 같은 묶음은 더 이상 새 버전을 만들 수 없다.
//   imageIndex로 촬영 기준 이미지 한 장을 고를 수 있다 (생략하면 버전 전체 승인).
//   검토 중인 버전의 이미지는 바뀌지 않으므로(재생성은 FAILED·CANCELLED 버전만) 번호로 남겨도 가리키는 이미지가 고정된다.
//   같은 묶음에서 아직 검토 중이던 다른 버전은 같은 트랜잭션에서 SUPERSEDED로 바꾼다 (광고주 화면에 "검토 중"으로 남지 않게).
//   이미 승인된 버전에 같은 선택(imageIndex)으로 다시 승인하면 200 (두 번 누름), 다른 선택이면 409.
//   승인·수정 요청은 트랜잭션 안에서 요청한 사람이 아직 광고주인지 참여자 행을 잠가 다시 확인한다 (lockClientMembership).
//   그 사이 광고주에서 제외됐으면 404로 끝나 제외된 사람의 승인·수정 요청이 남지 않는다.
//
// [승인 취소]  (unapprove, 워크스페이스 MANAGER 이상)
//   광고주가 잘못 누른 승인, 광고주가 마음을 바꾼 경우를 제작자 팀이 되돌린다. 승인 기록(approvals 행)은 지우고,
//   지운 승인의 내용(승인한 사람·고른 이미지·메모·시각)은 활동 기록(draft_version.approval_revoked, 광고주에게도 보임)에 남긴다.
//   approvals는 버전마다 한 행(draft_version_id UNIQUE)이라, 행을 남긴 채 "취소됨"으로 표시하면 같은 버전을 다시 승인할 수 없다.
//   이미 납품 회차(폐기 제외)가 있으면 그 승인을 바탕으로 촬영·납품이 진행된 것이라 취소하지 않는다 (409).
//   광고주에게는 알림 메일로 알린다 (검토 요청 알림과 같은 대기열·워커, kind: APPROVAL_REVOKED).
//
// [의견 공개]  공개 범위를 고르지 않는다: 의견은 그 버전을 볼 수 있는 프로젝트 참여자(팀·광고주) 모두에게 보인다.
//   "팀원만 보기"를 두면 팀원이 매번 골라야 하고, 고르기를 잊으면 대화가 엇갈려 기록으로 쓰기 어렵다 (사용자 요청: 의견은 다 같이 본다).
//   광고주는 원래 검토 요청 전(INTERNAL) 버전을 볼 수 없으므로(draft.service.ts requireVersion) 그 버전의 의견도 볼 수 없다.
//   공유 링크 응답에는 의견이 없고, 의견 작성은 알림 메일을 보내지 않는다.
//   의견 작성은 활동 기록(draft_comment.created, 본문 없이)을 남기고 그 기록으로 앱 안 알림이 간다. 광고주에게는 payload.shared가
//   true인 것(남길 때 버전이 광고주에게 공개돼 있었던 의견)만 보인다 (activities/activity-visibility.ts isClientVisible).
//   보관(ARCHIVED)된 시안 묶음에는 의견을 남기거나 지울 수 없다 (409 INVALID_DRAFT_STATE, 정리된 기록을 그대로 둔다).
//
// [보관·종료된 프로젝트] 검토 요청·수정 요청·승인·승인 취소·의견 작성·삭제는 409 PROJECT_ARCHIVED·PROJECT_CLOSED,
//   의견 조회는 된다.
//
// [검토 요청 알림 메일]  (광고주에게, requestReview → 워커 domains/drafts/draft-review-notice.worker.ts → deliverNotice)
//   검토 요청을 커밋한 뒤 요청 안에서 바로 보내고 실패하면 로그만 남기면, 같은 버전에 검토 요청을 다시 보내도
//   이미 IN_REVIEW라 409로 거절되므로, 메일 서버가 한 번 잠깐 안 되면 광고주는 검토 요청을 알 길이 없다.
//   그래서 납품 알림과 같이 검토 요청 트랜잭션에서 받는 광고주마다 알림 대기열(notice_outbox)에 쓰고, 커밋된 뒤 큐에 넣는다
//   (core/infra/queue/notice-outbox.service.ts). 메일 서버가 잠깐 안 되면 워커가 다시 시도하고(약 4시간),
//   큐에 넣지 못해도(Redis 장애) 대기열 점검이 다시 넣는다. 검토 요청이 롤백되면 대기열 행도 남지 않는다.
//   워커는 보내기 직전에 그 버전이 아직 검토 중인지와 받는 사람이 아직 그 프로젝트의 광고주인지 다시 확인하고,
//   문구도 그때의 제목으로 만든다. 받는 광고주의 기준은 reviewRecipientWhere (검토 요청 시점과 보낼 때 같은 기준).
//   승인 취소 알림도 같은 방식이다 (kind: APPROVAL_REVOKED. 보내기 직전에 그 버전이 아직 "취소된 뒤의 검토 중"인지 확인).
//   수정 요청·승인은 메일을 보내지 않는다 (제작자 팀은 활동 기록으로 본다).
//   이미 검토 중인 버전에 검토 요청을 다시 보내면 200이고 알림을 다시 만들지 않는다 (두 번 누름, requestReview).
//
// 모든 상태 변경은 "지금 상태가 X일 때만" 바꾸는 조건부 update로 처리한다.
// 두 사람이 동시에 승인·수정 요청을 눌러도 한쪽만 성공한다.
//
// [묶음 상태도 트랜잭션 안에서 확인한다]
//   검토 요청·수정 요청은 묶음이 작업 중(OPEN)일 때만 의미가 있다. 묶음이 승인·보관되면 합의가 끝난 것이라
//   남아 있는 다른 버전에 검토 요청·수정 요청이 들어가면 안 된다.
//   요청 처음에 읽은 묶음 상태는 그 사이 승인·보관이 커밋되면 낡은 값이 되므로,
//   버전을 바꾼 뒤 같은 트랜잭션에서 묶음 행을 잠그고 다시 확인한다 (draft.service.ts lockOpenDraft).
//   잠그는 순서는 승인(approve)과 같은 "버전 행 → 묶음 행"이라 서로 기다리다 막히지 않는다.
//   승인·승인 취소는 같은 묶음의 다른 버전들까지 바꾸므로, 묶음 행보다 먼저 그 묶음의 버전 행을 모두 잠근다
//   (draft.service.ts lockDraftVersions). 그 뒤의 순서는 "묶음 행 → 워크스페이스 행 → 프로젝트 행"이다.
import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DraftStatus, Prisma } from '../../generated/prisma/client';
import { newPublicId } from '../../core/common/utils/crypto';
import { webUrl } from '../../core/common/utils/web-url';
import { Env } from '../../core/config/env.validation';
import { AppException } from '../../core/errors';
import { MailService } from '../../core/infra/mail/mail.service';
import { Db, PrismaService } from '../../core/infra/prisma/prisma.service';
import { NoticeOutboxService } from '../../core/infra/queue/notice-outbox.service';
import { DRAFT_REVIEW_NOTICE_QUEUE, DraftReviewNoticeJobData } from '../../core/infra/queue/queues';
import { CommentView, toCommentView, VersionDetail } from './draft.model';
import { ApproveDto, CreateCommentDto, RequestChangesDto, UnapproveDto } from './draft.schema';
import { ActivityLogService } from '../activities/activity-log.service';
import { DRAFT_VERSIONS_TX_OPTIONS, DraftService, VersionAccess } from './draft.service';
import { AccessService, assertNotArchived } from '../workspaces/access.service';
import { ProjectService } from '../projects/project.service';
import { ShareLinkCleanupService } from '../share-links/share-link-cleanup.service';
import { truncateCodePoints } from '../../core/common/utils/max-code-points';
import { PERSON_REF_SELECT, toPersonRef } from '../projects/project.model';
import { wantsEmail } from '../users/preferences';

// 검토 알림의 BullMQ 작업 이름 (Redis·로그에서 구분하기 위한 이름)
const REVIEW_NOTICE_JOB_NAME = 'draft-review-requested';
const APPROVAL_REVOKED_JOB_NAME = 'draft-approval-revoked';

/**
 * 검토가 끝난(SUPERSEDED) 버전에 승인·수정 요청을 보냈을 때의 409.
 * 묶음 상태로 이유를 고른다: 승인된 묶음이면 다른 버전이 승인된 것, 보관된 묶음이면 묶음이 보관된 것.
 */
const supersededError = (draftStatus: DraftStatus) =>
  new AppException(
    'INVALID_DRAFT_STATE',
    draftStatus === 'ARCHIVED'
      ? '보관된 시안 묶음의 버전이라 더 이상 승인·수정 요청을 받지 않아요.'
      : '같은 시안 묶음의 다른 버전이 승인돼 이 버전의 검토가 종료됐어요. 승인된 버전을 확인해 주세요.',
  );

/**
 * 검토 요청 알림을 받는 광고주 = 이 프로젝트의 광고주(CLIENT)이고, 이메일 인증을 마쳤고 탈퇴하지 않은 사용자.
 * 요청할 때 받는 사람을 고르는 쪽(requestReview)과 워커가 보내기 직전에 다시 확인하는 쪽(deliverNotice)이 같은 기준을 쓴다.
 * (요청 안에서 바로 보내던 때의 기준을 그대로 옮겼다. 큐로 바꾸면서 받는 사람이 늘거나 줄지 않게)
 */
const reviewRecipientWhere = (
  projectId: bigint,
  userPublicId?: string, // 워커가 한 사람을 다시 확인할 때
): Prisma.ProjectMemberWhereInput => ({
  projectId,
  role: 'CLIENT',
  user: {
    emailVerifiedAt: { not: null },
    deletedAt: null,
    ...(userPublicId !== undefined && { publicId: userPublicId }),
  },
});

/** 보관(ARCHIVED)된 시안 묶음이면 409 INVALID_DRAFT_STATE (의견 작성·삭제) */
function assertDraftNotArchived(status: DraftStatus): void {
  if (status === 'ARCHIVED') {
    throw new AppException(
      'INVALID_DRAFT_STATE',
      '보관한 시안 묶음에는 의견을 남기거나 지울 수 없어요.',
    );
  }
}

@Injectable()
export class DraftReviewService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly drafts: DraftService,
    private readonly projects: ProjectService,
    private readonly activity: ActivityLogService,
    private readonly mail: MailService,
    private readonly config: ConfigService<Env, true>,
    private readonly outbox: NoticeOutboxService, // 검토 요청 알림 (대기열 → 커밋 → 큐, 파일 상단 [검토 요청 알림 메일])
    private readonly access: AccessService,
    private readonly shareCleanup: ShareLinkCleanupService, // 승인 취소한 버전의 공유 링크 취소
  ) {}

  /**
   * 광고주에게 검토 요청. 최소 권한 MANAGER·담당자
   * 이미지가 준비된(READY) 내부 버전만, 묶음이 작업 중(OPEN)일 때만 가능하다.
   * 광고주에게 알림 메일을 보낸다 (요청 안에서 보내지 않고 대기열 → 큐로, 파일 상단 [검토 요청 알림 메일]).
   * 이미 검토 중(IN_REVIEW)인 버전에 다시 보내면 200 (아무것도 바꾸지 않고, 알림도 다시 만들지 않는다).
   *   버튼을 두 번 누르거나 응답을 받기 전에 다시 보낸 경우다. 바랄 결과(광고주에게 공개 + 알림)는 첫 요청이 이미 이뤘고,
   *   알림 메일은 첫 요청의 대기열이 다시 시도까지 맡으므로(파일 상단 [검토 요청 알림 메일]) 두 번째 요청이 할 일이 없다.
   *   동시에 들어온 두 요청도 같다: 조건부 update는 하나만 성공하고, 진 쪽은 IN_REVIEW를 보고 아무것도 쓰지 않고 200이다.
   * 실패: 409 INVALID_DRAFT_STATE (생성 중·실패한 버전, 수정 요청·승인·검토 종료된 버전, 승인·보관된 묶음)
   */
  async requestReview(userId: bigint, vid: string): Promise<VersionDetail> {
    const { version } = await this.drafts.requireVersion(userId, vid, 'EDIT', { write: true });
    const project = version.draft.project;
    // 이미 검토 중 → 200 (위 설명). 묶음이 작업 중일 때만: 승인·보관된 묶음의 버전은 SUPERSEDED라 여기 오지 않는다
    if (version.reviewStatus === 'IN_REVIEW' && version.draft.status === 'OPEN') {
      return this.drafts.detailById(version.id, true);
    }
    // 거절 이유를 상태별로 나눠 알린다. 묶음이 승인·보관됐으면 이미지는 준비돼 있어도 검토 요청할 수 없으므로
    // "이미지가 준비된 …"이라고만 하면 무엇이 문제인지 알 수 없다 (승인·수정 요청 쪽 안내와 같은 기준)
    if (version.draft.status === 'APPROVED') {
      throw new AppException(
        'INVALID_DRAFT_STATE',
        '같은 묶음의 다른 버전이 이미 승인돼서 검토를 요청할 수 없어요. 바꾸려면 관리자가 승인을 취소해 주세요.',
      );
    }
    if (version.draft.status !== 'OPEN') {
      throw new AppException(
        'INVALID_DRAFT_STATE',
        '보관한 시안 묶음이라 검토를 요청할 수 없어요.',
      );
    }
    if (version.status !== 'READY') {
      throw new AppException('INVALID_DRAFT_STATE', '다 만든 시안만 광고주에게 보여 줄 수 있어요.');
    }

    // 알림 받을 광고주는 트랜잭션 전에 고른다 (잠금을 쥔 동안 하는 일을 줄이기 위해. 워커가 보내기 직전에 다시 확인한다)
    const recipients = await this.prisma.projectMember.findMany({
      where: reviewRecipientWhere(version.draft.projectId),
      select: { user: { select: { publicId: true } } },
    });
    const notices: DraftReviewNoticeJobData[] = recipients.map((c) => ({
      kind: 'REVIEW_REQUESTED',
      versionId: version.publicId,
      userId: c.user.publicId,
    }));

    const queued = await this.prisma.$transaction(async (tx) => {
      const { count } = await tx.draftVersion.updateMany({
        where: { id: version.id, status: 'READY', reviewStatus: 'INTERNAL' },
        data: { reviewStatus: 'IN_REVIEW', reviewRequestedAt: new Date() },
      });
      if (count === 0) {
        // 같은 순간 들어온 다른 검토 요청이 먼저 커밋했으면 IN_REVIEW다 → 아무것도 쓰지 않고 200 (알림은 그쪽이 한 번만 만든다).
        // 위 조건부 update가 이 행의 잠금을 기다린 뒤라, 이어지는 읽기는 그 요청이 커밋한 값을 본다
        const current = await tx.draftVersion.findUniqueOrThrow({
          where: { id: version.id },
          select: { reviewStatus: true },
        });
        if (current.reviewStatus === 'IN_REVIEW') return null;
        throw new AppException('INVALID_DRAFT_STATE', '이미 답했거나 검토가 끝난 시안이에요.');
      }
      // 위의 확인 뒤 묶음이 승인·보관됐다면 여기서 거절되고, 버전 변경도 함께 취소된다
      await this.drafts.lockOpenDraft(
        tx,
        version.draftId,
        '다 만든 시안만 광고주에게 보여 줄 수 있어요.',
      );
      await this.projects.systemTransition(
        tx,
        project,
        ['DRAFT', 'BRIEFING', 'DRAFTING'],
        'REVIEW',
        userId,
        'draft.review_requested',
      );
      await this.activity.record(tx, {
        workspaceId: project.workspaceId,
        projectId: project.id,
        actorId: userId,
        action: 'draft_version.review_requested',
        targetType: 'draft_version',
        targetId: version.id,
        payload: {
          draftId: version.draft.publicId,
          title: version.draft.title,
          version: version.version,
        },
      });
      // 모든 확인을 통과한 뒤, 검토 요청과 같은 커밋으로 알림 대기열에 쓴다. 이 트랜잭션이 롤백되면 알림도 남지 않는다.
      // (notice_outbox에는 외래 키가 없어 위의 잠금 순서 "버전 행 → 묶음 행 → …"에 새 잠금이 끼어들지 않는다)
      return this.outbox.record(
        tx,
        notices.map((data) => ({
          queue: DRAFT_REVIEW_NOTICE_QUEUE,
          name: REVIEW_NOTICE_JOB_NAME,
          data,
        })),
      );
    });
    // 커밋된 뒤에만 큐에 넣는다. 실패해도(Redis 장애) 검토 요청은 이미 커밋됐고 대기열 점검이 넣으므로 오류를 돌려주지 않는다
    // (queued가 null이면 다른 요청이 먼저 검토 요청한 것이라 넣을 알림이 없다)
    if (queued) await this.outbox.relay(queued);
    return this.drafts.detailById(version.id, true);
  }

  /**
   * 검토 알림 메일 한 통 보내기 (검토 요청·승인 취소). 워커(draft-review-notice.worker.ts)가 호출한다.
   * 두 알림 모두 "이 버전을 다시 검토해 달라"는 내용이라, 보내기 직전의 확인 조건이 같다.
   * 보내지 않는 경우 (예외 없이 끝낸다 → 워커가 대기열 행을 지운다):
   *   - 버전이 더 이상 검토 중(IN_REVIEW)이 아니다: 광고주가 이미 승인·수정 요청을 했다
   *     (승인 취소 알림이면, 보내기 전에 광고주가 다시 승인해 알릴 필요가 없어진 경우도 여기에 든다)
   *   - 묶음이 작업 중(OPEN)이 아니다: 다른 버전이 승인됐거나 보관돼 이 버전에는 승인·수정 요청을 받지 않는다
   *   - 프로젝트·워크스페이스가 삭제됐다
   *   - 받는 사람이 더 이상 이 프로젝트의 광고주가 아니거나, 탈퇴했다 (reviewRecipientWhere)
   * 메일 발송에 실패하면 예외를 그대로 던져 워커가 다시 시도하게 한다.
   * 문구(프로젝트·묶음 제목)는 요청할 때가 아니라 보낼 때의 행으로 만든다 (다시 시도하는 사이 바뀐 제목도 반영된다).
   */
  async deliverNotice(job: DraftReviewNoticeJobData): Promise<void> {
    const version = await this.prisma.draftVersion.findFirst({
      where: {
        publicId: job.versionId,
        draft: { project: { deletedAt: null, workspace: { deletedAt: null } } },
      },
      include: { draft: { include: { project: true } } },
    });
    if (!version || version.reviewStatus !== 'IN_REVIEW' || version.draft.status !== 'OPEN') {
      return;
    }
    const client = await this.prisma.projectMember.findFirst({
      where: reviewRecipientWhere(version.draft.projectId, job.userId),
      include: { user: true },
    });
    if (!client) return;
    // 받는 사람이 설정에서 이 메일을 껐으면 보내지 않는다 (화면의 시안 칸에는 그대로 보인다. users/preferences.ts)
    if (!wantsEmail(client.user.preferences, 'emailReviewRequests')) return;
    const link = webUrl(
      this.config.get('APP_WEB_URL', { infer: true }),
      `/projects/${version.draft.project.publicId}`,
      {
        draft: version.draft.publicId,
        version: version.publicId,
      },
    );
    if (job.kind === 'APPROVAL_REVOKED') {
      await this.mail.send({
        to: client.user.email,
        subject: `[Scenarié] "${version.draft.project.title}" 시안 승인이 취소됐어요`,
        text: `제작팀이 ${version.draft.title} ${version.version}번째 시안의 승인을 취소했어요. 시안은 다시 검토 중이에요. 확인하고 다시 승인하거나 의견을 남겨 주세요.\n${link}`,
      });
      return;
    }
    await this.mail.send({
      to: client.user.email,
      subject: `[Scenarié] "${version.draft.project.title}" 새 시안 검토 요청`,
      text: `${version.draft.title} ${version.version}번째 시안이 올라왔어요. 확인하고 의견을 남겨 주세요.\n${link}`,
    });
  }

  /**
   * 광고주의 수정 요청. 광고주만. 요청 내용은 의견으로도 남는다.
   * 묶음이 이미 승인·보관됐으면 그 묶음에 남아 있는 검토 중 버전에도 수정 요청을 받지 않는다 (승인과 같은 규칙).
   * 실패: 403 FORBIDDEN (광고주가 아님), 409 INVALID_DRAFT_STATE (검토 중이 아님, 승인·보관된 묶음)
   */
  async requestChanges(
    userId: bigint,
    vid: string,
    dto: RequestChangesDto,
  ): Promise<VersionDetail> {
    const target = await this.requireClient(userId, vid);
    const { version } = target;
    const project = version.draft.project;
    // 검토가 끝난(다른 버전 승인·묶음 보관) 버전이면 그 이유를 알린다 (supersededError)
    if (version.reviewStatus === 'SUPERSEDED') throw supersededError(version.draft.status);

    await this.prisma.$transaction(async (tx) => {
      const { count } = await tx.draftVersion.updateMany({
        where: { id: version.id, reviewStatus: 'IN_REVIEW' },
        data: { reviewStatus: 'CHANGES_REQUESTED' },
      });
      if (count === 0) {
        // 그 사이 다른 버전의 승인·묶음 보관으로 검토가 끝났으면 그 이유를, 아니면(이미 결정됨) 기존 안내를 준다.
        // 조건부 update가 이 행의 잠금을 기다린 뒤라 이어지는 읽기는 먼저 끝난 쪽의 값을 본다
        const current = await tx.draftVersion.findUniqueOrThrow({
          where: { id: version.id },
          select: { reviewStatus: true, draft: { select: { status: true } } },
        });
        if (current.reviewStatus === 'SUPERSEDED') throw supersededError(current.draft.status);
        throw new AppException(
          'INVALID_DRAFT_STATE',
          '검토 중인 시안에만 수정을 요청할 수 있어요.',
        );
      }
      await this.drafts.lockOpenDraft(
        tx,
        version.draftId,
        '승인되었거나 보관된 시안 묶음에는 수정을 요청할 수 없어요.',
      );
      // 그 사이 광고주에서 제외됐으면 거절한다 (lockClientMembership, 승인과 같은 순서: 버전 → 묶음 → 워크스페이스 → 참여자 행)
      await this.lockClientMembership(tx, project, userId);
      await tx.draftComment.create({
        data: {
          publicId: newPublicId(),
          draftVersionId: version.id,
          authorId: userId,
          body: `[수정 요청] ${dto.note}`,
        },
      });
      await this.projects.systemTransition(
        tx,
        project,
        ['REVIEW'],
        'DRAFTING',
        userId,
        'draft.changes_requested',
      );
      await this.activity.record(tx, {
        workspaceId: project.workspaceId,
        projectId: project.id,
        actorId: userId,
        action: 'draft_version.changes_requested',
        targetType: 'draft_version',
        targetId: version.id,
        payload: {
          draftId: version.draft.publicId,
          version: version.version,
          // 코드 포인트 기준으로 자른다: 이모지(서로게이트 쌍) 중간에서 잘리면 짝 없는 반쪽이 남아 DB 저장이 실패한다 (max-code-points.ts)
          note: truncateCodePoints(dto.note, 200),
        },
      });
    });
    // 응답 모양은 버전 상세 조회(GET /draft-versions/:vid, draft.service.ts getVersion)와 같은 규칙으로 정한다.
    // 워크스페이스 멤버이면서 이 프로젝트의 광고주(CLIENT)인 사람은 조회에서 팀 화면(프롬프트·작업·전체 의견 수)을 받는데,
    // 여기서만 광고주 화면을 주면 같은 버전의 응답이 조회와 달라져 화면에 담아 둔 값이 바뀐다 (의견 수가 줄어드는 등)
    return this.drafts.detailById(version.id, !target.clientOnly);
  }

  /**
   * 광고주 승인. 광고주만. 승인 기록(approvals)은 수정할 수 없다 (되돌리기는 MANAGER의 승인 취소, unapprove).
   * 묶음은 APPROVED가 되어 더 이상 새 버전을 만들 수 없고, 프로젝트는 APPROVED로 넘어간다.
   * 같은 묶음에서 아직 검토 중이던 다른 버전은 SUPERSEDED(검토 끝남)가 된다.
   * imageIndex를 주면 그 이미지를 촬영 기준으로 남긴다 (이 버전에 실제로 있는 이미지 번호여야 한다).
   *
   * [이미 승인된 버전을 다시 승인하면]
   *   같은 imageIndex(생략·null 포함)면 200으로 지금 상세를 돌려준다. 버튼을 두 번 눌렀거나 응답 전에 다시 보낸 경우라
   *   바랄 결과가 이미 이뤄졌다. 승인 기록·활동 기록은 다시 만들지 않는다 (처음 승인한 사람·메모·시각 그대로).
   *   다른 imageIndex면 409: 이미 합의한 촬영 기준 이미지를 바꾸려는 것이라 조용히 무시하면 광고주는 바뀐 줄 알게 된다.
   *   바꾸려면 MANAGER가 승인을 취소한 뒤 다시 승인한다.
   * 실패: 400 VALIDATION_FAILED (없는 이미지 번호), 403 FORBIDDEN,
   *       409 INVALID_DRAFT_STATE (검토 중이 아님, 다른 버전이 승인됨, 다른 이미지로 이미 승인됨)
   */
  async approve(userId: bigint, vid: string, dto: ApproveDto): Promise<VersionDetail> {
    const target = await this.requireClient(userId, vid);
    const { version } = target;
    const project = version.draft.project;
    const imageIndex = dto.imageIndex ?? null;
    // 응답 모양은 버전 상세 조회와 같은 규칙 (requestChanges의 같은 줄 주석)
    const respond = () => this.drafts.detailById(version.id, !target.clientOnly);

    // 트랜잭션 전 빠른 확인: 흔한 두 번 누름·검토 끝남은 잠금 없이 바로 답한다 (동시에 온 경우는 아래 트랜잭션이 다시 본다)
    if (version.reviewStatus === 'APPROVED') {
      await this.assertSameApproval(this.prisma, version.id, imageIndex);
      return respond();
    }
    if (version.reviewStatus === 'SUPERSEDED') throw supersededError(version.draft.status);

    await this.prisma.$transaction(async (tx) => {
      // 묶음 행을 바꾸고 다른 버전들까지 SUPERSEDED로 바꾸므로, 묶음의 버전 행을 먼저 모두 잠근다
      // (draft.service.ts lockDraftVersions: 검토 요청·수정 요청과 같은 "버전 행 → 묶음 행" 순서)
      await this.drafts.lockDraftVersions(tx, version.draftId);
      const { count } = await tx.draftVersion.updateMany({
        where: { id: version.id, reviewStatus: 'IN_REVIEW' },
        data: { reviewStatus: 'APPROVED' },
      });
      if (count === 0) {
        // 위에서 잠근 뒤의 읽기라 먼저 끝난 요청(같은 버전의 승인, 다른 버전의 승인, 승인 취소 등)의 결과를 본다
        const current = await tx.draftVersion.findUniqueOrThrow({
          where: { id: version.id },
          select: { reviewStatus: true, draft: { select: { status: true } } },
        });
        if (current.reviewStatus === 'APPROVED') {
          // 같은 순간 들어온 같은 승인(두 번 누름)이 먼저 끝났다 → 같은 선택이면 아무것도 쓰지 않고 200
          await this.assertSameApproval(tx, version.id, imageIndex);
          return;
        }
        if (current.reviewStatus === 'SUPERSEDED') throw supersededError(current.draft.status);
        throw new AppException('INVALID_DRAFT_STATE', '검토 중인 시안만 승인할 수 있어요.');
      }
      const closed = await tx.draft.updateMany({
        where: { id: version.draftId, status: 'OPEN' },
        data: { status: 'APPROVED' },
      });
      if (closed.count === 0) {
        throw new AppException('INVALID_DRAFT_STATE', '이미 승인됐거나 보관한 시안 묶음이에요.');
      }
      // 그 사이 광고주에서 제외됐으면 승인을 남기지 않는다 (lockClientMembership)
      await this.lockClientMembership(tx, project, userId);
      // 같은 묶음에서 아직 검토 중인 다른 버전은 검토를 끝낸다 (SUPERSEDED). 광고주 화면에 "검토 중"으로 남아
      // 눌러 보면 409가 나는 일이 없게 한다. 승인이 취소되면 다시 IN_REVIEW로 돌아온다 (unapprove)
      await tx.draftVersion.updateMany({
        where: { draftId: version.draftId, reviewStatus: 'IN_REVIEW', id: { not: version.id } },
        data: { reviewStatus: 'SUPERSEDED' },
      });
      // 상태 확인(409)을 먼저 하고 이미지 번호(400)를 본다: 승인할 수 없는 버전이면 그 사실이 더 중요하다.
      // 범위는 imageCount가 아니라 실제로 저장된 이미지로 본다 (요청보다 적게 만들어진 버전이 있다)
      if (imageIndex !== null) {
        await this.assertImageIndex(
          tx,
          version.id,
          imageIndex,
          '이 버전에는 고를 수 있는 이미지가 없어요.',
        );
      }
      await tx.approval.create({
        data: {
          publicId: newPublicId(),
          draftVersionId: version.id,
          approvedById: userId,
          note: dto.note ?? null,
          imageIndex,
        },
      });
      await this.projects.systemTransition(
        tx,
        project,
        ['DRAFTING', 'REVIEW'],
        'APPROVED',
        userId,
        'draft.approved',
      );
      await this.activity.record(tx, {
        workspaceId: project.workspaceId,
        projectId: project.id,
        actorId: userId,
        action: 'draft_version.approved',
        targetType: 'draft_version',
        targetId: version.id,
        payload: {
          draftId: version.draft.publicId,
          title: version.draft.title,
          version: version.version,
          imageIndex, // 고른 이미지 (없으면 null)
        },
      });
    }, DRAFT_VERSIONS_TX_OPTIONS); // 묶음의 버전 행을 모두 잠그는 트랜잭션 (draft.service.ts DRAFT_VERSIONS_TX_OPTIONS)
    return respond();
  }

  /**
   * 승인 취소. 워크스페이스 MANAGER 이상 (파일 상단 [승인 취소])
   * 승인된 버전 → IN_REVIEW, 묶음 → OPEN, 승인으로 검토가 끝났던(SUPERSEDED) 같은 묶음의 버전 → IN_REVIEW,
   * 프로젝트 → REVIEW (APPROVED·PRODUCTION이었고 프로젝트에 다른 승인된 묶음이 없을 때),
   * 승인 기록 삭제(내용은 활동 기록에), 이 버전의 공유 링크 취소, 광고주에게 알림 메일.
   *
   * [납품 회차가 있으면 409]
   *   폐기하지 않은 납품 회차가 하나라도 있으면 그 승인을 바탕으로 촬영·납품이 시작된 것이라 취소하지 않는다.
   *   회차 생성(delivery.service.ts create)은 "워크스페이스 행 → 프로젝트 행"을 잠그고 프로젝트 상태(APPROVED 이후)를 본다.
   *   여기서도 같은 프로젝트 행을 잠근 뒤 회차를 읽으므로 둘은 순서대로 처리된다:
   *     회차 생성이 먼저면 여기서 그 회차를 보고 409, 승인 취소가 먼저면 프로젝트가 REVIEW가 되어 회차 생성이 409.
   *   프로젝트가 이미 DELIVERED면(회차 없이 수동으로 넘긴 경우) 납품 단계라 같은 이유로 409.
   *
   * [잠금 순서]  묶음의 버전 행들 → 묶음 행 → 워크스페이스 행 → 프로젝트 행 → 공유 링크 행 (승인과 같은 순서)
   * 실패: 403 FORBIDDEN (MANAGER 미만·광고주), 404, 409 INVALID_DRAFT_STATE (승인된 버전이 아님, 납품이 시작됨),
   *       409 PROJECT_ARCHIVED · PROJECT_CLOSED
   */
  async unapprove(userId: bigint, vid: string, dto: UnapproveDto): Promise<VersionDetail> {
    const { version, access } = await this.drafts.requireVersion(userId, vid, 'VIEW');
    if (!access.canManage) {
      throw new AppException('FORBIDDEN', '승인 취소는 작업실 관리자 이상만 할 수 있어요.');
    }
    assertNotArchived(access.project, access);
    const notApproved = () =>
      new AppException('INVALID_DRAFT_STATE', '승인된 시안만 승인을 취소할 수 있어요.');
    if (version.reviewStatus !== 'APPROVED') throw notApproved();
    const project = version.draft.project;

    // 알림 받을 광고주는 트랜잭션 전에 고른다 (requestReview와 같은 기준. 워커가 보내기 직전에 다시 확인한다)
    const recipients = await this.prisma.projectMember.findMany({
      where: reviewRecipientWhere(version.draft.projectId),
      select: { user: { select: { publicId: true } } },
    });

    const queued = await this.prisma.$transaction(async (tx) => {
      await this.drafts.lockDraftVersions(tx, version.draftId);
      // 잠근 뒤에 승인 기록을 읽는다: 승인 기록은 버전 행을 잠근 트랜잭션(승인)만 만들므로 이 읽기 뒤에 바뀌지 않는다
      const approval = await tx.approval.findUnique({
        where: { draftVersionId: version.id },
        include: { approvedBy: { select: PERSON_REF_SELECT } },
      });
      const { count } = await tx.draftVersion.updateMany({
        where: { id: version.id, reviewStatus: 'APPROVED' },
        data: { reviewStatus: 'IN_REVIEW' },
      });
      // 같은 순간 들어온 다른 승인 취소가 먼저 끝났으면 여기서 409 (두 번째 요청이 기록·메일을 다시 만들지 않게)
      if (count === 0 || !approval) throw notApproved();
      const reopened = await tx.draft.updateMany({
        where: { id: version.draftId, status: 'APPROVED' },
        data: { status: 'OPEN' },
      });
      if (reopened.count === 0) throw notApproved();
      // 이 승인 때문에 검토가 끝났던 같은 묶음의 버전들을 다시 검토 중으로 (승인할 때 SUPERSEDED로 바꾼 것을 되돌린다).
      // 승인된 묶음의 SUPERSEDED는 모두 그 승인으로 생긴 것이다 (보관된 묶음은 승인할 수 없다)
      await tx.draftVersion.updateMany({
        where: { draftId: version.draftId, reviewStatus: 'SUPERSEDED' },
        data: { reviewStatus: 'IN_REVIEW' },
      });
      // 워크스페이스 행 → 프로젝트 행을 잠그고 보관·종료 여부를 다시 본다 (트랜잭션 밖 확인 뒤 보관·종료됐으면 409)
      const locked = await this.access.lockWritableProject(tx, project, access);
      // 프로젝트 행을 잠근 뒤의 읽기라 회차 생성과 순서가 정해진 값을 본다 (위 [납품 회차가 있으면 409])
      const delivery = await tx.delivery.findFirst({
        where: { projectId: project.id, status: { not: 'DISCARDED' } },
        orderBy: { round: 'asc' },
        select: { round: true },
      });
      if (delivery) {
        throw new AppException(
          'INVALID_DRAFT_STATE',
          `납품 회차(${delivery.round}회차)가 이미 있어서 승인을 취소할 수 없어요. 이 승인으로 납품이 시작됐어요.`,
        );
      }
      if (locked.status === 'DELIVERED') {
        throw new AppException(
          'INVALID_DRAFT_STATE',
          '프로젝트가 이미 납품 단계라 승인을 취소할 수 없어요.',
        );
      }
      await tx.approval.delete({ where: { id: approval.id } });
      // 이 버전의 공유 링크도 거둔다 (합의가 취소된 결과물. share-link-cleanup.service.ts)
      await this.shareCleanup.revokeForDraftVersion(tx, {
        draftVersionId: version.id,
        workspaceId: project.workspaceId,
        projectId: project.id,
        actorId: userId,
        reason: 'DRAFT_APPROVAL_REVOKED',
      });
      // 프로젝트 상태: 다른 승인된 묶음이 남아 있으면 그 합의로 진행 중이라 그대로 둔다
      const otherApproved = await tx.draft.count({
        where: { projectId: project.id, status: 'APPROVED' },
      });
      if (otherApproved === 0) {
        await this.projects.systemTransition(
          tx,
          project,
          ['APPROVED', 'PRODUCTION'],
          'REVIEW',
          userId,
          'draft.approval_revoked',
        );
      }
      await this.activity.record(tx, {
        workspaceId: project.workspaceId,
        projectId: project.id,
        actorId: userId,
        action: 'draft_version.approval_revoked',
        targetType: 'draft_version',
        targetId: version.id,
        payload: {
          draftId: version.draft.publicId,
          title: version.draft.title,
          version: version.version,
          // 지운 승인 기록의 내용. 합의의 증거였으므로 누가·언제·무엇을 승인했는지 이 기록으로 남긴다
          approval: {
            approvedBy: { ...toPersonRef(approval.approvedBy) }, // 펼쳐야 JSON 값 타입(인덱스 시그니처)에 맞는다
            imageIndex: approval.imageIndex,
            note: approval.note,
            approvedAt: approval.createdAt.toISOString(),
          },
          // 코드 포인트 기준으로 자른다 (requestChanges의 note와 같은 이유)
          note: dto.note ? truncateCodePoints(dto.note, 200) : null,
        },
      });
      // 광고주 알림은 승인 취소와 같은 커밋으로 대기열에 쓴다 (requestReview와 같은 방식)
      return this.outbox.record(
        tx,
        recipients.map((c) => ({
          queue: DRAFT_REVIEW_NOTICE_QUEUE,
          name: APPROVAL_REVOKED_JOB_NAME,
          data: {
            kind: 'APPROVAL_REVOKED',
            versionId: version.publicId,
            userId: c.user.publicId,
          } satisfies DraftReviewNoticeJobData,
        })),
      );
    }, DRAFT_VERSIONS_TX_OPTIONS);
    await this.outbox.relay(queued);
    return this.drafts.detailById(version.id, true);
  }

  // ---------- 의견 ----------

  /** 의견 목록 (오래된 순). 최소 권한 참여자 (광고주는 공개된 버전에서만, 버전을 볼 수 있으면 의견도 다 본다) */
  async listComments(userId: bigint, vid: string): Promise<CommentView[]> {
    const { version } = await this.drafts.requireVersion(userId, vid, 'VIEW');
    const comments = await this.prisma.draftComment.findMany({
      where: { draftVersionId: version.id, deletedAt: null },
      // 쓴 사람은 이름만 쓴다 (PERSON_REF_SELECT: 의견 수만큼 프로필 사진·배너 BLOB을 읽지 않게)
      include: { author: { select: PERSON_REF_SELECT } },
      orderBy: { createdAt: 'asc' },
    });
    return comments.map(toCommentView);
  }

  /**
   * 의견 남기기. 최소 권한 참여자. imageIndex는 그 버전(READY)에 실제로 있는 이미지 번호여야 한다
   *   공개 범위는 없다: 이 버전을 볼 수 있는 참여자 모두가 본다 (파일 머리 [의견 공개])
   * 실패: 400 VALIDATION_FAILED (없는 이미지 번호), 403 FORBIDDEN, 404,
   *       409 PROJECT_ARCHIVED · PROJECT_CLOSED, 409 INVALID_DRAFT_STATE (보관된 시안 묶음)
   */
  async createComment(userId: bigint, vid: string, dto: CreateCommentDto): Promise<CommentView> {
    const { version } = await this.drafts.requireVersion(userId, vid, 'VIEW', { write: true });
    // 보관된 시안 묶음은 쓰지 않기로 정리한 방향이라 의견도 받지 않는다 (보관된 프로젝트의 의견과 같은 규칙).
    // 권한(403) 뒤에 본다 (404 → 403 → 409)
    assertDraftNotArchived(version.draft.status);
    // imageIndex는 요청한 장수(imageCount)가 아니라 이 버전에 실제로 있는 이미지 번호로 확인한다 (approve와 같은 기준).
    // 공급사가 요청보다 적게 만들어 준 버전이 있고, READY가 아닌 버전(생성 중·실패·취소)은 보여 줄 이미지가 없다.
    // 없는 이미지를 가리키는 의견이 남으면 화면에서 어느 이미지에 대한 의견인지 보여 줄 수 없다.
    // 생략과 null은 같은 뜻(버전 전체에 대한 의견)이다. 승인(approve)과 같은 규칙이고, 의견 응답도 버전 전체 의견을
    // null로 내려준다. @IsOptional은 null을 검증 없이 통과시키므로, undefined만 "생략"으로 보면 null이
    // "이미지 번호"로 검사돼 버전 전체 의견을 남기려는 요청이 400으로 거절된다. 그래서 먼저 null로 맞춘 뒤 확인한다
    const imageIndex = dto.imageIndex ?? null;
    if (imageIndex !== null) {
      const noImages =
        '이 버전에는 의견을 달 수 있는 이미지가 없어요. imageIndex 없이 남겨 주세요.';
      // READY가 아니면 이미지를 읽지 않고 바로 "이미지 없음"으로 거절한다
      if (version.status !== 'READY') throw new AppException('VALIDATION_FAILED', noImages);
      await this.assertImageIndex(this.prisma, version.id, imageIndex, noImages);
    }
    // 의견과 활동 기록을 함께 남긴다. 기록이 남으면 다른 참여자에게 앱 안 알림("의견 달림")이 간다 (notifications/notification.service.ts)
    const comment = await this.prisma.$transaction(async (tx) => {
      await this.lockDraftOpenForComment(tx, version.id, version.draftId);
      const created = await tx.draftComment.create({
        data: {
          publicId: newPublicId(),
          draftVersionId: version.id,
          authorId: userId,
          body: dto.body,
          imageIndex,
        },
        include: { author: { select: PERSON_REF_SELECT } },
      });
      await this.activity.record(tx, {
        workspaceId: version.draft.project.workspaceId,
        projectId: version.draft.projectId,
        actorId: userId,
        action: 'draft_comment.created',
        targetType: 'draft_comment',
        targetId: created.id,
        // 의견 본문은 넣지 않는다. 의견은 지울 수 있는데(소프트 삭제) 기록·알림에 본문이 남으면 지운 뒤에도 보이기 때문이다
        payload: {
          draftId: version.draft.publicId,
          title: version.draft.title,
          version: version.version,
          versionId: version.publicId,
          commentId: created.publicId,
          imageIndex,
          // 광고주에게 보이는 의견인지 (activity-visibility.ts isClientVisible). 아직 광고주에게 공개되지 않은
          // 버전(검토 요청 전)의 의견은 광고주가 볼 수 없는 버전에 달린 것이라 광고주에게 알리지 않는다
          shared: version.reviewStatus !== 'INTERNAL',
        },
      });
      return created;
    });
    return toCommentView(comment);
  }

  /** 의견 삭제 (소프트). 쓴 사람만. 실패: 404 (없음·남의 의견) */
  async deleteComment(userId: bigint, cid: string): Promise<void> {
    const comment = await this.prisma.draftComment.findFirst({
      where: { publicId: cid, deletedAt: null },
      include: { draftVersion: { select: { publicId: true } } },
    });
    // 남의 의견도 "없음"으로 응답해 존재 여부를 알려주지 않는다
    if (!comment || comment.authorId !== userId) {
      throw new AppException('NOT_FOUND', '의견을 찾을 수 없어요.');
    }
    // 그 사이 프로젝트에서 제외됐다면 지우지 못하게 권한도 다시 확인한다.
    // 보관된 프로젝트의 의견은 정리된 기록으로 두고 지우지 않는다 (파일 삭제와 같은 규칙, 409 PROJECT_ARCHIVED)
    const { version } = await this.drafts.requireVersion(
      userId,
      comment.draftVersion.publicId,
      'VIEW',
      { write: true },
    );
    // 보관된 시안 묶음의 의견도 정리된 기록으로 두고 지우지 않는다 (createComment와 같은 규칙)
    assertDraftNotArchived(version.draft.status);
    await this.prisma.$transaction(async (tx) => {
      await this.lockDraftOpenForComment(tx, version.id, version.draftId);
      await tx.draftComment.update({ where: { id: comment.id }, data: { deletedAt: new Date() } });
    });
  }

  /**
   * 의견 쓰기·지우기 트랜잭션 안에서 버전 → 묶음 순서로 공유 잠금을 걸고 묶음이 보관되지 않았는지 다시 본다.
   * 트랜잭션 밖의 확인만으로는 묶음 보관과 동시에 들어온 의견이 보관이 커밋된 뒤 이어서 들어갔다 (납품 의견의 회차 행 FOR SHARE와 같은 방식).
   * 순서를 보관(lockDraftVersions → 묶음 FOR UPDATE)과 같게 둬서 서로 기다릴 뿐 교착되지 않는다. 의견끼리는 공유 잠금이라 기다리지 않는다
   */
  private async lockDraftOpenForComment(
    tx: Prisma.TransactionClient,
    versionId: bigint,
    draftId: bigint,
  ) {
    await tx.$queryRaw`SELECT id FROM draft_versions WHERE id = ${versionId} FOR SHARE`;
    const [d] = await tx.$queryRaw<{ status: DraftStatus }[]>`
      SELECT status FROM drafts WHERE id = ${draftId} FOR SHARE`;
    assertDraftNotArchived(d.status);
  }

  // ---------- 내부 함수 ----------

  /**
   * imageIndex가 이 버전에 실제로 있는(지워지지 않은) 시안 이미지 번호인지 확인한다. 아니면 400 VALIDATION_FAILED.
   * 승인(approve, 트랜잭션 tx)과 의견 작성(createComment, prisma)이 같은 기준으로 쓴다.
   * 범위는 요청한 장수(imageCount)가 아니라 실제로 저장된 이미지로 본다 (공급사가 요청보다 적게 만들어 준 버전이 있다).
   * 버전에 묶인 파일은 시안 이미지(DRAFT_IMAGE)뿐이지만, 다른 종류가 생겨도 번호가 섞이지 않게 종류도 조건에 넣는다.
   * @param emptyMessage 이미지가 하나도 없을 때의 문구 (승인·의견마다 안내가 다르다)
   */
  private async assertImageIndex(
    db: Db,
    versionId: bigint,
    imageIndex: number,
    emptyMessage: string,
  ): Promise<void> {
    const images = await db.file.findMany({
      where: { draftVersionId: versionId, kind: 'DRAFT_IMAGE', deletedAt: null },
      select: { sortOrder: true },
      orderBy: { sortOrder: 'asc' },
    });
    if (images.some((f) => f.sortOrder === imageIndex)) return;
    throw new AppException(
      'VALIDATION_FAILED',
      images.length
        ? `imageIndex는 이 버전의 이미지 번호(0~${images.length - 1}) 중 하나여야 해요.`
        : emptyMessage,
    );
  }

  /**
   * 이미 승인된 버전에 다시 승인을 보냈을 때: 같은 선택(imageIndex)이면 통과(호출한 쪽이 200), 다르면 409.
   * 메모(note)는 비교하지 않는다: 두 번 누른 요청의 메모가 조금 달라도 승인한 사실과 고른 이미지가 같으면 같은 승인이다
   * (처음 남긴 메모가 그대로 남는다).
   */
  private async assertSameApproval(
    db: Db,
    versionId: bigint,
    imageIndex: number | null,
  ): Promise<void> {
    const approval = await db.approval.findUnique({
      where: { draftVersionId: versionId },
      select: { imageIndex: true },
    });
    if (approval && approval.imageIndex === imageIndex) return;
    throw new AppException(
      'INVALID_DRAFT_STATE',
      '이미 승인한 시안이에요. 고른 사진을 바꾸려면 제작팀에 승인 취소를 부탁해 주세요.',
    );
  }

  /**
   * 트랜잭션 안에서 요청한 사람이 아직 이 프로젝트의 광고주(CLIENT)인지 참여자 행을 공유 잠금(FOR SHARE)으로 읽어 다시 확인한다.
   * 없으면(그 사이 광고주에서 제외됨) 404 NOT_FOUND — 제외된 사람에게 이 버전은 더 이상 볼 수 없는 버전이라
   * 트랜잭션 밖의 확인(requireClient → requireVersion)이 지금 했다면 냈을 응답과 같게 한다.
   *
   * [왜 필요한가]
   *   광고주 확인(requireClient)은 트랜잭션 밖에서 읽은 값이다. 그 직후 광고주 제외(project.service.ts removeClient)가
   *   커밋되면, 승인·수정 요청은 참여자 행을 읽지도 잠그지도 않아 그대로 커밋됐다. 그러면 프로젝트에서 빠진 사람의 이름으로
   *   승인 기록(합의의 증거)이 남고, 활동 기록도 "광고주 제외" 다음에 "승인"이 오는 앞뒤가 맞지 않는 순서가 된다.
   *   광고주 제외는 참여자 행을 지우므로(배타 잠금), 여기서 같은 행을 공유 잠금으로 읽으면 둘의 순서가 정해진다:
   *     제외가 먼저 → 제외가 커밋될 때까지 기다린 뒤 행이 없음을 보고 404 (트랜잭션 전체가 취소되어 승인·수정 요청이 남지 않음)
   *     이쪽이 먼저 → 제외가 이 트랜잭션이 끝날 때까지 기다린다 (승인 → 제외 순서로 기록된다)
   *
   * [잠금 순서: (버전 행 → 묶음 행 →) 워크스페이스 행 → 참여자 행 → (프로젝트 행)]
   *   광고주 제외는 "워크스페이스 행(공유) → 참여자 행(배타)" 순서로 잠근다 (project.service.ts removeProjectMember).
   *   여기서도 워크스페이스 행을 먼저 공유 잠금으로 잡고(lockWorkspaceShared) 참여자 행을 읽어 같은 순서를 지킨다.
   *   워크스페이스 행은 원래 이어지는 자동 상태 전이(systemTransition)가 잡던 잠금이라 새로운 순서가 생기지 않는다:
   *   버전·묶음 행은 그보다 먼저 잡던 그대로이고, 프로젝트 행은 그 뒤에 잡는다. 공유 잠금끼리라 다른 승인·제외를 막지 않는다.
   */
  private async lockClientMembership(
    tx: Prisma.TransactionClient,
    project: { id: bigint; workspaceId: bigint },
    userId: bigint,
  ): Promise<void> {
    await this.access.lockWorkspaceShared(tx, project.workspaceId);
    const rows = await tx.$queryRaw<{ id: bigint }[]>`
      SELECT id FROM project_members
      WHERE project_id = ${project.id} AND user_id = ${userId} AND role = 'CLIENT'
      FOR SHARE`;
    if (rows.length === 0) throw new AppException('NOT_FOUND', '시안을 찾을 수 없어요.');
  }

  /** 광고주만 할 수 있는 동작(수정 요청·승인)의 권한 확인 */
  private async requireClient(userId: bigint, vid: string): Promise<VersionAccess> {
    const target = await this.drafts.requireVersion(userId, vid, 'VIEW');
    if (target.access.projectRole !== 'CLIENT') {
      throw new AppException('FORBIDDEN', '시안 승인·수정 요청은 광고주만 할 수 있어요.');
    }
    // 수정 요청·승인은 다음 작업(새 시안·촬영)을 시작시키는 결정이라 보관·종료된 프로젝트에서는 받지 않는다.
    // 역할 확인(403) 뒤에 본다: 광고주가 아닌 사람에게는 "할 수 없는 동작"이라는 답이 먼저다.
    // 문구는 광고주에게 맞춘다 (보관 해제를 할 수 없는 사람에게 "보관을 해제한 뒤"라고 안내하지 않게)
    assertNotArchived(target.access.project, target.access);
    return target;
  }
}
