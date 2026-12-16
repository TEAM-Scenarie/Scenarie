// 초대 발송·조회·취소·수락·거절 로직. (기능 명세 B-3, B-4, C-6)
//
// [초대 한 건의 일생]
//   PENDING ──수락──▶ ACCEPTED   (초대받은 사람, 로그인 이메일 = 초대 이메일)
//      │   ──거절──▶ DECLINED   (초대받은 사람)
//      │   ──취소──▶ REVOKED    (초대한 쪽 MANAGER 이상, 같은 이메일로 다시 보낸 초대의 메일이 나가서 교체됨,
//      │                         또는 같은 대상·같은 이메일의 다른 초대가 수락됨 — 아래 [같은 이메일로 다시 보내기(재발송)])
//      └── 7일 지남 → 조회 시 EXPIRED로 보임 (DB 값은 PENDING 그대로, domains/invitations/invitation.model.ts 참고)
//
// [같은 이메일로 다시 보내기(재발송)]
//   같은 대상(워크스페이스 또는 프로젝트)·같은 이메일로 다시 초대하면 새 초대를 만들고, 이전 대기 초대는 "새 초대의 메일이
//   실제로 나간 뒤에" 취소(교체)한다 (deliverInvitationMail → replaceOlderAfterSend). 만들 때 바로 취소하지 않는 이유:
//   새 초대의 메일 작업을 큐에 넣지 못하면(503) 새 초대는 지워지는데(discardUnqueued), 그때 이전 초대가 이미 취소돼 있으면
//   받는 사람이 앞서 받은 링크까지 쓸 수 없게 된다. 새 링크가 받는 사람에게 갈 때까지는 앞서 보낸 링크를 살려 둔다.
//   그래서 새 초대를 만든 뒤 메일이 나가기 전까지 짧은 동안은 같은 대상·같은 이메일의 대기 초대가 둘 이상일 수 있다.
//     - 그동안 어느 쪽을 수락해도 된다. 수락하면 나머지 대기 초대를 같은 트랜잭션에서 취소한다 (acceptInTx → revokeSiblings).
//       (먼저 보낸 초대를 수락했으면 새 초대가 취소되므로 워커는 새 초대의 메일을 보내지 않는다)
//     - 큐에서 기다리던 이전 초대의 메일은, 더 나중에 만든 대기 초대가 있으면 보내지 않는다 (나중 초대의 메일만 나간다).
//   거절·직접 취소는 그 초대 하나만 바꾼다 (같은 이메일의 다른 대기 초대는 그대로 둔다).
//
// [수락하는 두 가지 길]
//   1) 메일 링크:   GET /invitations/:token → (로그인) → POST /invitations/:token/accept
//   2) 로그인 후:   GET /me/invitations 목록 → POST /me/invitations/:iid/accept
//   어느 쪽이든 "로그인한 계정 이메일 = 초대받은 이메일"이고, 그 이메일이 인증된 계정이어야 한다. (B-4)
//   2)는 이메일 일치만으로 본인임이 확인되므로 토큰이 필요 없다.
//
// [토큰]
//   메일 링크에 넣는 1회용 토큰. DB에는 SHA-256 해시만 저장한다 (core/common/utils/crypto.ts 참고).
//   토큰은 메일을 보내는 워커가 보내기 직전에 만든다 (deliverInvitationMail). 초대를 만들 때는 아무도 모르는 값의 해시만
//   넣어 두므로(create), 워커가 토큰을 만들기 전에는 메일 링크로 수락할 수 있는 토큰이 없다.
//
// [메일 발송: 작업 큐]
//   초대 메일은 요청 안에서 보내지 않는다. 초대 생성 트랜잭션이 커밋된 뒤 작업 큐(INVITATION_MAIL_QUEUE)에 초대 ID만 넣고
//   바로 응답하며, 워커(invitation-mail.worker.ts)가 보낸다. 메일 서버가 느리거나 응답하지 않아도 초대 요청이 멈추지 않고,
//   실패하면 워커가 다시 시도한다. 그래서 메일은 응답보다 몇 초 늦게 도착할 수 있다.
//   큐(Redis)에 넣지 못하면 방금 만든 초대를 지우고(discardUnqueued) 단일 초대는 503 QUEUE_UNAVAILABLE,
//   일괄 초대는 그 이메일만 MAIL_FAILED로 돌려준다. 지우므로 재발송 간격·하루 발송 상한에도 세지 않아 바로 다시 보낼 수 있다.
//   재발송이었다면 앞서 보낸 대기 초대는 취소되지 않은 채 남으므로, 받는 사람이 이미 받은 링크는 계속 동작한다.
//
// [재발송 간격]
//   같은 워크스페이스에서 같은 이메일로 초대를 다시 보내려면 INVITATION_RESEND_INTERVAL_SECONDS(기본 60초)를 기다려야 한다.
//   (워크스페이스 초대·광고주 초대를 합쳐서 센다. 한 사람에게 같은 팀의 메일이 연달아 쏟아지지 않게 하는 것이 목적이라서)
//   단일 초대는 429 TOO_MANY_REQUESTS, 일괄 초대는 그 이메일만 RATE_LIMITED로 돌려준다.
//
// [잠금 순서: 워크스페이스 행 → 사용자 행 → 초대 행]
//   초대를 바꾸는 모든 트랜잭션은 워크스페이스 행을 먼저 잡는다.
//     발송        : FOR UPDATE (같은 워크스페이스의 발송을 한 번에 하나씩 → 재발송 간격 확인과 생성 사이에 끼어들 수 없다)
//     수락·거절·취소: FOR SHARE (서로는 막지 않고, 발송·멤버 변경·탈퇴처럼 FOR UPDATE를 잡는 쪽과만 순서를 맞춘다)
//     큐에 넣지 못한 초대 지우기(discardUnqueued): 발송과 같이 FOR UPDATE
//     메일을 보낸 뒤 이전 초대 교체(replaceOlderAfterSend): 발송과 같이 FOR UPDATE
//   예외: 메일 워커의 토큰 발급(deliverInvitationMail)은 초대 행 하나만 잠그고 다른 행은 잠그지 않으므로(읽기만 함)
//   이 순서와 엇갈리지 않는다.
//
//   [받는 사람의 수락·거절은 초대 행보다 받는 사람의 사용자 행을 먼저 잡는다]
//     수락은 "워크스페이스 행(공유) → 받는 사람의 사용자 행(배타) → 초대 행"으로 잡는다 (acceptInTx).
//     거절도 같은 사람의 요청이므로 같은 순서로 "워크스페이스 행(공유) → 받는 사람의 사용자 행(공유) → 초대 행"을 잡는다 (decline).
//     거절이 사용자 행을 잡지 않으면, 초대 행을 바꾼(배타 잠금) 뒤 활동 기록 INSERT의 외래 키 확인(actor_id → users)으로
//     받는 사람의 사용자 행에 공유 잠금을 기다리게 된다. 같은 초대의 수락이 그 사용자 행을 배타로 쥔 채 초대 행을 기다리고 있으면
//       수락: 사용자 행(쥠) → 초대 행(기다림)      거절: 초대 행(쥠) → 사용자 행(기다림)
//     으로 서로를 기다리고, DB가 한쪽(대개 수락)을 교착으로 취소해 500이 났다. 링크 경로와 목록 경로, 거절과 수락이 겹치는
//     모든 조합에서 같다. 거절이 사용자 행을 먼저 잡으면 같은 사람의 수락·거절은 사용자 행에서 줄을 서고(공유 잠금은 배타 잠금과
//     서로 막는다), 뒤에 온 쪽은 앞쪽이 커밋한 초대 상태를 보고(조건부 UPDATE는 가장 최근에 커밋된 값을 본다) 400·404로 끝난다.
//     거절끼리는 공유 잠금이라 서로 막지 않는다. 거절은 사용자 행을 잡은 뒤 배타로 올리지 않으므로(외래 키 확인도 공유 잠금)
//     공유 → 배타로 올리다 서로를 기다리는 일도 없다.
//   [직접 취소(MANAGER)는 받는 사람의 사용자 행을 잡지 않는다]
//     취소가 초대 행 다음에 기다리는 것은 활동 기록 외래 키 확인의 "취소한 사람"의 사용자 행(공유)과 워크스페이스·프로젝트 행(공유)뿐이다.
//     받는 사람과 취소한 사람은 다른 계정이고(받는 사람은 그 워크스페이스의 멤버가 아니다), 수락은 받는 사람의 사용자 행만
//     배타로 잡으므로 취소가 기다리는 행을 수락이 배타로 쥐는 일이 없다. 그래서 둘이 겹치면 초대 행에서 한쪽이 앞서고 끝난다.
//   [그래도 교착으로 취소되면 한 번 더 실행한다]
//     위 순서는 이 파일과 invitation-cleanup.service.ts의 경로끼리 맞춘 것이다. 잠금 규칙이 바뀌어 예상하지 못한 교착이 생겨도
//     요청이 500으로 끝나지 않도록, 수락·거절·취소 트랜잭션은 교착·쓰기 충돌로 취소되면 처음부터 다시 실행한다
//     (runInvitationTx). 교착으로 취소된 트랜잭션은 모두 롤백되므로 다시 해도 안전하고, 다시 실행하면 그 사이 먼저 끝난
//     요청의 결과를 보고 문서대로 400 INVALID_TOKEN·404 NOT_FOUND로 끝난다.
//
//   [초대 행 여러 개를 바꾸는 경로]
//     수락(revokeSiblings)은 "워크스페이스 행(공유) → 받는 사람의 사용자 행(배타) → 수락한 초대 행 → 같은 이메일의 다른 초대 행"
//     순서로 잡는다. 다른 초대 행은 먼저 일반 조회로 id를 고른 뒤 id(기본 키)로만 바꾼다. 이메일·상태 같은 일반 인덱스 조건으로
//     바꾸면 조건에 맞는 범위(틈 포함)를 잠가, 같은 이메일로 새 초대를 넣는 발송까지 막을 수 있기 때문이다.
//     초대 행 둘 이상을 잡는 경로끼리 순서가 엇갈리면 서로를 기다릴 수 있는데,
//       - 같은 이메일의 초대를 수락·거절하는 쪽은 같은 사람이라(이메일이 정확히 같은 계정만 처리, users.email unique) 사용자 행
//         잠금에서 한 번에 하나씩 줄을 서고,
//       - 이전 초대 교체·발송·사람 정리는 워크스페이스 행을 FOR UPDATE로 잡아 수락(FOR SHARE)과 겹치지 않게 앞뒤로 줄을 선다.
//     직접 취소는 초대 행 하나만 바꾸고, 워커의 토큰 발급도 초대 행 하나만 잡은 채 다른 잠금을 기다리지 않으므로 끼어들 수 없다.
//   멤버 제거·강등·탈퇴도 워크스페이스 행을 잠근 뒤 그 사람이 보낸 초대를 정리한다 (invitation-cleanup.service.ts).
//   한쪽이 "초대 행 → 워크스페이스 행", 다른 쪽이 "워크스페이스 행 → 초대 행"으로 잡으면 서로를 기다리는 교착이 생기므로
//   모두 워크스페이스 행을 먼저 잡는다. (활동 기록·멤버 추가의 외래 키 확인이 워크스페이스 행에 공유 잠금을 거는 것도 이 순서에 맞는다)
//   발송은 워크스페이스 행 다음에 보내는 사람의 사용자 행을 FOR UPDATE로 잡고 권한을 다시 확인한다 (create의 assertInviterAllowed).
//   (배타 잠금인 이유: 같은 사람이 여러 워크스페이스에서 동시에 보내도 보내는 사람 기준 하루 상한을 한 번에 하나씩 확인하려고.
//    워크스페이스 행끼리는 서로 달라 막지 않으므로, 사용자 행이 그 사람의 발송을 줄 세운다. assertDailyLimit 참고)
//   수락·거절도 워크스페이스 행 다음에 받는 사람의 사용자 행을 잡고(수락 FOR UPDATE, 거절 FOR SHARE) 탈퇴 여부를 확인한다
//   (acceptInTx·decline, 위 [받는 사람의 수락·거절은 …]).
//   회원 탈퇴도 "워크스페이스 행 → 사용자 행 → 초대 행" 순서라 서로 엇갈리지 않는다.
//   광고주 초대·활동 기록 INSERT는 외래 키 확인으로 프로젝트 행에 공유 잠금을 건다. 프로젝트 행을 바꾸는 쪽도
//   워크스페이스 행부터 잡으므로 "워크스페이스 행 → 프로젝트 행" 순서가 지켜진다 (access.service.ts lockWorkspaceShared).
//
// [워크스페이스 멤버와 광고주는 겹치지 않는다]
//   광고주(CLIENT)는 "워크스페이스 밖의 사람"이라는 전제로 권한이 나뉜다. 광고주 전용 동작(시안 승인, 브리프 확인,
//   납품 수령 확인)은 프로젝트 역할이 CLIENT인지로 판단하고, 팀 내부 자료(내부 시안·생성 기록·준비 중 납품·전체 활동 기록)는
//   "워크스페이스 멤버가 아닌 광고주"에게만 가린다. 한 사람이 두 역할을 함께 가지면
//     - 팀원이 광고주 자격으로 승인·확인을 직접 남겨 "광고주 합의" 기록이 팀 안에서 만들어지고,
//     - 담당자로 배정되지 않은 MEMBER가 광고주 초대만으로 그 프로젝트의 팀 내부 자료를 보게 된다
//       (MEMBER는 MANAGER가 담당자로 배정한 프로젝트만 본다는 규칙을 우회).
//   그래서 두 역할이 한 사람에게 함께 생기지 않게 한다. (API 문서 "광고주 초대")
//     광고주 초대: 받는 사람이 이미 이 워크스페이스의 멤버면 409 ALREADY_MEMBER (발송·수락 모두)
//     멤버 초대  : 받는 사람이 이 워크스페이스 프로젝트의 광고주면 409 ALREADY_MEMBER (발송·수락 모두)
//   광고주를 팀원으로 맞으려면 광고주에서 제외한 뒤 멤버로 초대하고, 팀원을 광고주로 두려면 워크스페이스에서 내보낸 뒤 초대한다.
//
// [이메일 비교]
//   이메일 컬럼(users.email·invitations.email)은 글자 그대로 비교하는 규칙(utf8mb4_0900_bin)이고, 초대 이메일도
//   가입과 같은 표기(canonicalEmail)로 맞춰 저장한다. 그래서 보통은 DB가 고른 행이 곧 정확히 같은 주소다.
//   그래도 초대는 "받는 사람 이메일과 정확히 같은 계정"만 수락할 수 있으므로(assertRecipient), 이메일로 고르는 조회는
//   비교 규칙과 관계없이 문자열이 정확히 같은지 한 번 더 본다. 수락 자격이 DB 컬럼 설정(마이그레이션에만 있는 비교 규칙)
//   하나에만 기대지 않게 하려는 것이다: 컬럼 규칙이 달라진 환경에서도 목록·멤버 확인·수락이 모두 같은 기준을 따른다.
import { InjectQueue } from '@nestjs/bullmq';
import { isRetryableTxError } from '../../core/common/utils/retryable-tx';
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma, WorkspaceRole } from '../../generated/prisma/client';
import { Queue } from 'bullmq';
import { Paginated } from '../../core/common/response.interceptor';
import { toSkipTake } from '../../core/common/pagination.schema';
import { AuthUser } from '../../core/common/types/auth-user';
import { newPublicId, randomToken, sha256 } from '../../core/common/utils/crypto';
import { webUrl } from '../../core/common/utils/web-url';
import { Env } from '../../core/config/env.validation';
import { AppException } from '../../core/errors';
import { MailService } from '../../core/infra/mail/mail.service';
import { Db, PrismaService } from '../../core/infra/prisma/prisma.service';
import {
  INVITATION_MAIL_JOB_OPTIONS,
  INVITATION_MAIL_QUEUE,
  InvitationMailJobData,
  invitationMailJobId,
} from '../../core/infra/queue/queues';
import {
  BulkInviteItem,
  BulkInviteOutcome,
  BulkInviteResult,
  InvitationView,
  InvitationWithRelations,
  inviteePayload,
  toInvitationView,
} from './invitation.model';
import {
  dailyLimitWaitSeconds,
  INVITATION_DAILY_LIMITS,
  INVITATION_DAILY_WINDOW_MS,
  InvitationGoneReason,
  invitationGoneMessage,
  invitationGoneReason,
  InvitationRevokeReason,
  invitationStatusWhere,
  isInvitationRecipient,
  normalizeBulkEmails,
  resendWaitSeconds,
} from './invitation-rules';
import { InviteeDto, ListInvitationsQuery } from './invitation.schema';
import { displayName } from '../users/profile';
import { findableUserWhere } from '../users/uid';
import { assertNotBanned } from '../workspaces/ban';
import {
  BulkWorkspaceInvitationDto,
  CreateWorkspaceInvitationDto,
} from '../workspaces/workspace.schema';
import {
  AccessService,
  hasRole,
  projectWriteBlock,
  writeBlockedError,
} from '../workspaces/access.service';
import { ActivityLogService } from '../activities/activity-log.service';
import { NotificationService } from '../notifications/notification.service';

// 초대 유효 기간: 7일 (기능 명세 B-3)
const INVITATION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

// 수락·거절·취소 트랜잭션이 교착·쓰기 충돌로 취소됐을 때 처음 실행을 포함해 최대 몇 번 실행하는지 (runInvitationTx)
const TX_CONFLICT_MAX_ATTEMPTS = 3;

// 직접 취소의 활동 기록 reason (invitation-rules.ts InvitationRevokeReason)
const MANUAL_REVOKE_REASON: InvitationRevokeReason = 'revoked';

// 초대를 응답 모양으로 바꾸려면 항상 이 관계들이 필요하다
const WITH_RELATIONS = {
  workspace: true,
  project: true,
  invitedBy: true,
  invitee: { omit: { avatar: false } },
} as const; // invitee는 초대 카드에 사진을 보여 주므로 다시 읽는다 (사진 칸 검사, workspace-icon.ts)

/**
 * 수락 결과. 프론트는 이 ID로 해당 워크스페이스(또는 프로젝트) 화면으로 이동한다
 *   워크스페이스 초대: { workspaceId, projectId: null }
 *   광고주 초대     : { workspaceId: null, projectId } — 광고주에게는 워크스페이스 id를 주지 않는다 (invitation.model.ts toInvitationView)
 * 이미 수락한 초대를 다시 수락해 200으로 끝날 때도 같은 모양이다 (accept의 [이미 수락한 초대를 다시 수락하면])
 */
export interface AcceptResult {
  workspaceId: string | null;
  projectId: string | null;
}

/**
 * 메일 링크(:token)로 왔는지, 로그인 후 목록(/me/invitations/:iid)에서 왔는지.
 * 쓸 수 없는 초대의 오류 코드가 경로마다 다르다 (link: 400 INVALID_TOKEN, list: 404 NOT_FOUND. goneError 참고)
 */
type InvitationVia = 'link' | 'list';

/** 초대를 새로 만들 대상 (워크스페이스 초대·광고주 초대 공통) */
type IssueTarget = Pick<
  Prisma.InvitationUncheckedCreateInput,
  'workspaceId' | 'projectId' | 'type' | 'role' | 'email' | 'inviteeUserId'
> & { workspaceId: bigint; projectId: bigint | null; email: string; inviteeUserId: bigint | null };

@Injectable()
export class InvitationService {
  private readonly logger = new Logger(InvitationService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly access: AccessService,
    private readonly activity: ActivityLogService,
    private readonly mail: MailService,
    private readonly config: ConfigService<Env, true>,
    private readonly notifications: NotificationService,
    @InjectQueue(INVITATION_MAIL_QUEUE)
    private readonly mailQueue: Queue<InvitationMailJobData>,
  ) {}

  // ---------- 초대하는 쪽 (워크스페이스 MANAGER 이상, 광고주 초대는 프로젝트 담당자도) ----------

  /**
   * 워크스페이스 멤버 초대 (B-3). 최소 권한 MANAGER
   * 같은 이메일로 대기 중인 초대가 있으면 새로 보내고, 새 메일이 나간 뒤 이전 초대를 취소한다 (= 재발송.
   * 파일 상단 [같은 이메일로 다시 보내기(재발송)]).
   * 실패: 409 ALREADY_MEMBER (이미 멤버, 또는 이 워크스페이스 프로젝트의 광고주),
   *       429 TOO_MANY_REQUESTS (재발송 간격 전·하루 발송 상한. details[0].retryAfterSeconds),
   *       503 QUEUE_UNAVAILABLE (메일 작업을 큐에 넣지 못함. 초대는 남지 않으므로 바로 다시 보낼 수 있다 — issue 참고)
   * 이미 멤버인지는 초대 생성 트랜잭션이 워크스페이스 행을 잠근 뒤 확인한다 (create의 assertNotParticipant).
   */
  async inviteToWorkspace(
    userId: bigint,
    wid: string,
    dto: CreateWorkspaceInvitationDto,
  ): Promise<InvitationView> {
    const me = await this.access.requireWorkspaceRole(userId, wid, 'MANAGER');
    // 받는 사람은 권한 확인 뒤에 찾는다: 초대할 수 없는 사람이 UID가 있는지 떠보는 데 쓰지 못하게
    return this.issue(userId, {
      workspaceId: me.workspaceId,
      projectId: null,
      type: 'WORKSPACE',
      role: dto.role,
      ...(await this.resolveInvitee(dto)),
    });
  }

  /**
   * 여러 이메일 일괄 초대. 최소 권한 MANAGER
   * 이메일마다 단일 초대와 같은 규칙(이미 멤버, 재발송 간격, 같은 이메일의 이전 초대 교체)을 적용하고,
   * 한 건이 실패해도 나머지는 계속 처리해 건별 결과를 요청 순서대로 돌려준다.
   * 실패(요청 전체): 400 VALIDATION_FAILED (배열이 아님·0개·21개 이상), 403, 404
   *   403·404는 처리 도중에도 날 수 있다. 이메일마다 초대 생성 트랜잭션이 보내는 사람의 권한을 다시 확인하므로(create),
   *   도중에 내보내지거나·강등되거나·탈퇴했거나 워크스페이스가 삭제되면 남은 이메일은 처리하지 않고 그 오류로 끝난다.
   *
   * [초대는 한 건씩 따로 만드는 이유]
   *   전체를 한 트랜잭션으로 묶으면 한 건이 실패했을 때 앞서 만든 초대까지 모두 취소되거나 DB 잠금을 오래 잡게 된다.
   *   단일 초대와 똑같이 이메일마다 초대 생성 트랜잭션을 차례로 실행하므로,
   *   이미 멤버인지·재발송 간격·하루 상한·이전 초대 교체 결과도 단일 초대를 여러 번 부른 것과 같다.
   *
   * [메일 작업은 초대를 다 만든 뒤 넣는다]
   *   메일은 요청 안에서 보내지 않고 작업 큐에 넣기만 한다 (파일 상단 [메일 발송: 작업 큐]). 큐에 넣는 것은 빠르므로
   *   응답 시간이 메일 서버 상태와 받는 사람 수에 묶이지 않는다.
   *   처리 도중 403·404로 멈춘 경우에도 그 전에 만든 초대 중 아직 대기 중인 것에는 메일 작업을 넣은 뒤 오류로 끝난다
   *   (권한을 잃어 함께 취소된 초대는 넣지 않는다. 넣더라도 워커가 보내기 직전에 상태를 다시 보고 건너뛴다).
   *
   * [MAIL_FAILED = 메일 작업을 큐에 넣지 못함]
   *   큐(Redis)에 넣지 못한 이메일은 단일 초대와 같이 방금 만든 초대를 지우고(discardUnqueued) MAIL_FAILED로 표시한다.
   *   나머지 이메일은 계속 처리한다. 초대가 남지 않으므로 invitation은 null이고, 재발송 간격을 기다리지 않고 바로 다시 보낼 수 있다.
   *   (넣은 뒤 메일 서버에서 실패하는 경우는 워커가 다시 시도하므로 응답에는 INVITED로 나간다)
   */
  async inviteToWorkspaceBulk(
    userId: bigint,
    wid: string,
    dto: BulkWorkspaceInvitationDto,
  ): Promise<BulkInviteResult> {
    const me = await this.access.requireWorkspaceRole(userId, wid, 'MANAGER');
    const entries = normalizeBulkEmails(dto.emails);

    // 요청 순서대로 결과를 채운다. 만든 초대는 메일 작업을 넣은 뒤 INVITED·MAIL_FAILED로 채운다
    const results: (BulkInviteItem | null)[] = entries.map(() => null);
    const created: { index: number; invitation: InvitationWithRelations }[] = [];
    let stoppedBy: Error | null = null; // 남은 이메일을 처리하지 않고 요청 전체를 끝낸 오류 (403·404·DB 오류 등)

    // 1) 초대 생성: 이메일마다 차례로 (각각 워크스페이스 행을 잠근 짧은 트랜잭션)
    for (const [index, entry] of entries.entries()) {
      const base = { input: entry.input, email: entry.email, invitation: null };
      if (entry.problem) {
        results[index] = { ...base, result: entry.problem };
        continue;
      }
      try {
        const invitation = await this.create(userId, {
          workspaceId: me.workspaceId,
          projectId: null,
          type: 'WORKSPACE',
          role: dto.role,
          email: entry.email,
          inviteeUserId: null, // 일괄 초대는 이메일만 받는다
        });
        created.push({ index, invitation });
      } catch (e) {
        if (errorCodeOf(e) === 'ALREADY_MEMBER') {
          results[index] = { ...base, result: 'ALREADY_MEMBER' };
          continue;
        }
        const wait = retryAfterOf(e);
        if (wait !== null) {
          results[index] = { ...base, result: 'RATE_LIMITED', retryAfterSeconds: wait };
          continue;
        }
        // 그 밖의 오류(권한을 잃음·DB 등)는 숨기지 않는다. 앞서 만든 초대는 이미 반영됐으므로 메일 작업만 마저 넣는다
        stoppedBy = e instanceof Error ? e : new Error(String(e));
        break;
      }
    }

    // 2) 메일 작업 넣기: 만든 초대마다 (멈춘 경우에는 아직 대기 중인 초대에만).
    //    큐에 넣는 것은 Redis 명령 한 번이라 차례로 넣어도 빠르다. Redis가 내려가 있으면 기다리지 않고 바로 실패한다
    //    (core/infra/queue/queues.ts queueConnection)
    const toQueue = stoppedBy === null ? created : await this.stillPending(created);
    for (const c of toQueue) {
      const entry = entries[c.index];
      const base = { input: entry.input, email: entry.email };
      results[c.index] = (await this.queueMail(c.invitation))
        ? { ...base, invitation: toInvitationView(c.invitation, 'inviter'), result: 'INVITED' }
        : // 초대는 지워졌으므로 invitation은 null (위 [MAIL_FAILED] 설명)
          { ...base, invitation: null, result: 'MAIL_FAILED' };
    }
    if (stoppedBy !== null) throw stoppedBy;

    // 멈추지 않았으면 모든 칸이 채워져 있다 (형식 오류·중복·이미 멤버·간격 전은 1)에서, 나머지는 2)에서)
    const items = results.filter((r): r is BulkInviteItem => r !== null);
    const counts = Object.fromEntries(
      BULK_OUTCOMES.map((o) => [o, items.filter((r) => r.result === o).length]),
    ) as Record<BulkInviteOutcome, number>;
    return { results: items, counts };
  }

  /** 일괄 초대가 도중에 멈췄을 때, 앞서 만든 초대 중 아직 대기 중인 것만 고른다 (함께 취소된 초대에는 메일 작업을 넣지 않도록) */
  private async stillPending<T extends { invitation: { id: bigint } }>(made: T[]): Promise<T[]> {
    if (made.length === 0) return [];
    const pending = await this.prisma.invitation.findMany({
      where: { id: { in: made.map((m) => m.invitation.id) }, status: 'PENDING' },
      select: { id: true },
    });
    const ids = new Set(pending.map((p) => p.id));
    return made.filter((m) => ids.has(m.invitation.id));
  }

  /**
   * 광고주 초대 (C-6). 최소 권한 MANAGER·담당자
   * 수락하면 이 프로젝트의 CLIENT가 된다. 워크스페이스 멤버가 되지는 않는다.
   * 실패: 409 ALREADY_MEMBER (이미 이 프로젝트의 담당자·광고주, 또는 이 워크스페이스의 멤버 — 파일 상단 [워크스페이스 멤버와 광고주]),
   *       429 TOO_MANY_REQUESTS (재발송 간격 전·하루 발송 상한),
   *       409 PROJECT_ARCHIVED (보관된 프로젝트에는 새 참여자를 부르지 않는다. 초대 목록·취소는 보관 중에도 된다),
   *       503 QUEUE_UNAVAILABLE (메일 작업을 큐에 넣지 못함. 워크스페이스 초대와 같다 — issue 참고)
   * 이미 참여자인지는 초대 생성 트랜잭션이 워크스페이스 행을 잠근 뒤 확인한다 (create의 assertNotParticipant).
   */
  async inviteClient(userId: bigint, pid: string, dto: InviteeDto): Promise<InvitationView> {
    const { project } = await this.access.requireProject(userId, pid, 'EDIT', { write: true });
    // 받는 사람은 권한 확인 뒤에 찾는다 (inviteToWorkspace와 같은 이유)
    return this.issue(userId, {
      workspaceId: project.workspaceId,
      projectId: project.id,
      type: 'PROJECT_CLIENT',
      role: 'CLIENT',
      ...(await this.resolveInvitee(dto)),
    });
  }

  /**
   * 워크스페이스 초대 목록 (최신부터, 페이지). 최소 권한 MANAGER
   * ?status= 로 이력을 본다. 생략하면 대기 중(만료 전)만 = 기존 목록과 같은 결과.
   */
  async listForWorkspace(
    userId: bigint,
    wid: string,
    query: ListInvitationsQuery,
  ): Promise<Paginated<InvitationView>> {
    const me = await this.access.requireWorkspaceRole(userId, wid, 'MANAGER');
    // (workspace_id, status) 인덱스로 고른다
    return this.page({ workspaceId: me.workspaceId, type: 'WORKSPACE' }, query);
  }

  /**
   * 초대 취소. 최소 권한 MANAGER
   * 실패: 404 NOT_FOUND (없음·이미 처리됨·만료됨, 광고주 초대)
   * 워크스페이스 초대만 취소한다. 같은 경로의 목록(listForWorkspace)이 워크스페이스 초대만 보여주므로,
   * 목록에 없는 광고주 초대 ID로는 취소되지 않게 한다 (광고주 초대는 프로젝트 경로 revokeForProject로 취소).
   */
  async revoke(userId: bigint, wid: string, iid: string): Promise<void> {
    const me = await this.access.requireWorkspaceRole(userId, wid, 'MANAGER');
    await this.revokeWhere(userId, me.workspaceId, {
      publicId: iid,
      workspaceId: me.workspaceId,
      type: 'WORKSPACE',
    });
  }

  /**
   * 광고주 초대 목록 (최신부터, 페이지). 최소 권한 MANAGER·담당자
   * ?status= 는 워크스페이스 초대 목록과 같다. 생략하면 대기 중(만료 전)만.
   */
  async listForProject(
    userId: bigint,
    pid: string,
    query: ListInvitationsQuery,
  ): Promise<Paginated<InvitationView>> {
    const { project } = await this.access.requireProject(userId, pid, 'EDIT');
    // project_id 외래 키 인덱스로 고른다
    return this.page({ projectId: project.id }, query);
  }

  /** 광고주 초대 취소. 최소 권한 MANAGER·담당자. 실패: 404 NOT_FOUND (없음·이미 처리됨·만료됨) */
  async revokeForProject(userId: bigint, pid: string, iid: string): Promise<void> {
    const { project } = await this.access.requireProject(userId, pid, 'EDIT');
    await this.revokeWhere(userId, project.workspaceId, { publicId: iid, projectId: project.id });
  }

  // ---------- 초대받는 쪽 ----------

  /**
   * 메일 링크로 초대 정보 조회. 로그인 없이 호출할 수 있다.
   * 프론트는 이 정보로 "OO님이 △△ 워크스페이스에 초대했습니다" 화면을 보여주고,
   * 로그인(또는 가입) 후 수락 API를 호출한다.
   * 실패: 400 INVALID_TOKEN, details[0].reason으로 이유를 구분한다 (invitation-rules.ts InvitationGoneReason:
   *       not_found·expired·accepted·declined·revoked·replaced). 문구도 이유마다 다르다.
   *
   * [쓸 수 없는 초대도 이유만은 알려 주는 이유]
   *   예전에는 모든 경우가 "만료되었거나 이미 처리된 초대입니다." 하나였다. 받는 사람은 링크를 잘못 눌렀는지, 새 메일이 왔는지,
   *   이미 수락했는지 알 수 없어 초대한 사람에게 다시 묻게 된다. 특히 같은 곳으로 다시 초대받으면(재발송) 앞 메일의 링크가 막히는데,
   *   그때 "새 메일의 링크를 쓰라"는 안내가 없으면 같은 링크를 계속 누른다.
   * [알려 주는 것은 이유 하나뿐]
   *   로그인 없이 부르는 API라, 쓸 수 없는 초대에는 워크스페이스 이름·보낸 사람·이메일 같은 초대 내용을 넣지 않는다.
   *   이유는 이 초대 자체의 상태라 메일 링크(추측할 수 없는 토큰)를 가진 사람만 알 수 있다. 누가 수락했는지도 알려 주지 않는다
   *   ('accepted'는 "이 초대가 수락됐다"는 뜻일 뿐이다).
   */
  async getByToken(token: string): Promise<InvitationView> {
    const inv = await this.findByToken(token);
    if (!this.isUsable(inv)) throw await this.goneErrorFor(inv, 'link');
    return toInvitationView(inv, 'recipient');
  }

  /** 나에게 온 대기 중 초대 목록 (로그인 이메일 기준, 만료 제외) */
  async listMine(user: AuthUser): Promise<InvitationView[]> {
    // 이메일 주인임이 확인되지 않은 계정에는 그 이메일로 온 초대를 보여주지 않는다 (assertRecipient 참고)
    if (!user.emailVerified) return [];
    const invitations = await this.prisma.invitation.findMany({
      where: {
        email: user.email,
        status: 'PENDING',
        expiresAt: { gt: new Date() },
        workspace: { deletedAt: null },
      },
      include: WITH_RELATIONS,
      orderBy: { createdAt: 'desc' },
    });
    // 프로젝트 초대인데 프로젝트가 삭제된 경우는 목록에서 뺀다.
    // 이메일은 문자열이 정확히 같은 초대만 남긴다. 다른 주소 앞 초대는 이 계정이 수락할 수 없고(assertRecipient)
    // 워크스페이스 이름·보낸 사람 같은 정보만 보이게 되기 때문이다 (파일 상단 [이메일 비교])
    return (
      invitations
        // UID 초대는 그 계정에게만 보인다 (isInvitationRecipient. 옛 주소로 새로 가입한 사람에게는 보이지 않게)
        .filter((inv) => isInvitationRecipient(user, inv) && !inv.project?.deletedAt)
        .map((inv) => toInvitationView(inv, 'recipient'))
    );
  }

  /** 메일 링크로 수락. 쓸 수 없는 초대는 400 INVALID_TOKEN + details[0].reason (이미 수락해 참여 중이면 200, accept 참고) */
  async acceptByToken(user: AuthUser, token: string): Promise<AcceptResult> {
    return this.accept(user, await this.findByToken(token), 'link');
  }

  /** 메일 링크로 거절. 쓸 수 없는 초대는 400 INVALID_TOKEN + details[0].reason */
  async declineByToken(user: AuthUser, token: string): Promise<void> {
    return this.decline(user, await this.findByToken(token), 'link');
  }

  /**
   * /me/invitations 목록에서 수락
   * 확인한 뒤 그 사이 취소·만료·다른 탭에서 처리된 경우에도 이 경로의 실패(404 NOT_FOUND)로 응답한다.
   * (400 INVALID_TOKEN은 메일 링크 토큰 경로의 오류라, 토큰을 쓰지 않는 이 경로에서 받으면 프론트가 "잘못된 링크"로 안내하게 된다)
   * 내 초대면 404에도 details[0].reason과 이유별 문구가 붙는다. 남의 초대·없는 초대는 이유 없이 404다 (findMineById).
   * 이미 수락해 참여 중인 초대를 다시 수락하면 200이다 (accept의 [이미 수락한 초대를 다시 수락하면]).
   */
  async acceptById(user: AuthUser, iid: string): Promise<AcceptResult> {
    return this.accept(user, await this.findMineById(user, iid), 'list');
  }

  /** /me/invitations 목록에서 거절. 그 사이 처리된 경우도 404 (acceptById와 같은 이유) */
  async declineById(user: AuthUser, iid: string): Promise<void> {
    return this.decline(user, await this.findMineById(user, iid), 'list');
  }

  // ---------- 메일 발송 (워커) ----------

  /**
   * 초대 메일 작업 처리. 워커(invitation-mail.worker.ts)가 호출한다.
   * 초대가 지금도 쓸 수 있으면(대기 중·만료 전·워크스페이스와 프로젝트가 남아 있음, isUsable) 링크 토큰을 새로 만들어
   * 해시만 저장하고 커밋한 뒤 메일을 보낸다. 쓸 수 없으면(취소·교체·수락·거절·만료됨, 지워짐) 아무것도 하지 않고 끝낸다.
   * 메일 발송에 실패하면 예외를 그대로 던져 워커가 다시 시도하게 한다.
   *
   * [토큰을 보내기 직전에 만드는 이유]
   *   큐 작업(Redis)에 토큰 원문을 담지 않기 위해서다 (core/infra/queue/queues.ts InvitationMailJobData).
   *   초대를 만들 때 넣어 둔 해시는 아무도 모르는 토큰의 것이라(create), 이 함수가 해시를 바꾸기 전에는 링크로 수락할 수 없다.
   * [다시 시도하면 토큰이 바뀐다]
   *   앞 시도가 토큰을 저장한 뒤 발송에 실패했다면, 다시 시도할 때 토큰을 새로 만들어 해시를 덮어쓰므로 앞 시도의 링크는
   *   더 이상 동작하지 않는다. 그 링크는 보내지지 않았으므로 잃는 것이 없고, 살아 있는 링크는 늘 마지막으로 보낸 메일의 것 하나다.
   *   (메일 서버가 실제로는 받아 놓고 오류를 돌려준 경우 메일이 두 통 갈 수 있는데, 그때는 나중 메일의 링크만 동작한다.
   *    계정 메일의 다시 보내기와 같은 동작이다)
   *
   * [초대 행만 FOR UPDATE로 잠그는 이유]
   *   확인과 토큰 저장 사이에 취소·교체·수락이 끼어들면, 이미 끝난 초대에 새 토큰을 저장하고 메일을 보내게 된다
   *   (링크는 동작하지 않지만 받을 이유가 없는 메일이 나간다). 초대 행을 잠그면 그런 변경은 이 짧은 트랜잭션이 끝날 때까지
   *   기다리거나, 먼저 끝났으면 여기서 그 결과를 본다. 잠금 뒤 첫 일반 조회가 이 트랜잭션의 스냅샷 시점이 되므로,
   *   그 조회(워크스페이스·프로젝트·보낸 사람 포함)는 잠그기 전에 커밋된 변경을 모두 본다.
   *   워크스페이스·프로젝트 행은 잠그지 않고 읽기만 한다. 다른 트랜잭션은 "워크스페이스 행 → 초대 행" 순서로 잡는데,
   *   여기서는 초대 행 하나만 잠그므로 서로 엇갈려 기다리는 일이 없다 (파일 상단 [잠금 순서]).
   *   (토큰을 저장한 직후, 메일을 보내기 전에 초대가 취소되면 동작하지 않는 링크가 한 통 나갈 수 있다.
   *    메일 발송과 DB 기록을 한 번에 묶을 수 없어 생기는 틈이고, 그 링크로 수락되지는 않는다)
   *
   * [더 나중에 만든 같은 이메일의 대기 초대가 있으면 보내지 않는다]
   *   재발송은 이전 초대를 바로 취소하지 않으므로(파일 상단 [같은 이메일로 다시 보내기(재발송)]), 큐가 밀려 있으면 이전 초대의
   *   작업과 새 초대의 작업이 함께 남아 있을 수 있다. 이전 초대의 메일까지 보내면 받는 사람에게 같은 초대가 두 통 가고,
   *   곧 새 메일이 나가면서 앞 메일의 링크는 취소된다. 그래서 나중 초대가 아직 대기 중이면 이전 초대의 메일은 건너뛴다.
   *   (나중 초대의 작업을 큐에 넣지 못했으면 그 초대는 곧 지워지고, 이전 초대는 대기 중으로 남아 /me/invitations에서 수락할 수 있다)
   *   같은 대상·같은 이메일을 고르는 기준은 교체(replaceOlderAfterSend)와 같다. 일반 조회라 잠금을 더 잡지 않는다.
   *
   * [메일을 보낸 뒤 이전 초대를 교체한다]
   *   발송에 성공하면 같은 대상·같은 이메일로 먼저 만든 대기 초대를 취소한다 (replaceOlderAfterSend). 새 링크가 받는 사람에게
   *   간 뒤에야 앞 링크를 막으므로, 새 초대의 작업이 큐에 들어가지 못했거나 메일이 끝내 나가지 못하면 앞 링크는 그대로 동작한다.
   */
  async deliverInvitationMail(job: InvitationMailJobData): Promise<void> {
    const issued = await this.prisma.$transaction(async (tx) => {
      const [row] = await tx.$queryRaw<{ id: bigint }[]>`
        SELECT id FROM invitations WHERE public_id = ${job.invitationId} FOR UPDATE`;
      // 지워진 초대 (큐에 넣지 못해 정리됨, 또는 워크스페이스·프로젝트와 함께 삭제됨)
      if (!row) return null;
      const inv = await tx.invitation.findUniqueOrThrow({
        where: { id: row.id },
        include: WITH_RELATIONS,
      });
      if (!this.isUsable(inv)) return null;
      // 나중에 만든 같은 대상·같은 이메일의 대기 초대가 있으면 그 초대의 메일만 보낸다 (위 설명)
      const newer = await tx.invitation.findMany({
        where: { ...sameRecipientWhere(inv, new Date()), id: { gt: inv.id } },
        select: { email: true },
      });
      if (newer.some((n) => n.email === inv.email)) return null;
      const token = randomToken();
      await tx.invitation.update({ where: { id: inv.id }, data: { tokenHash: sha256(token) } });
      return { inv, token };
    });
    if (!issued) return;
    // 메일은 토큰이 커밋된 뒤에, 트랜잭션 밖에서 보낸다 (메일 서버가 느려도 초대 행 잠금을 오래 잡지 않도록)
    await this.sendInvitationMail(issued.inv, issued.token);
    await this.replaceOlderAfterSend(issued.inv);
  }

  /**
   * 새 초대의 메일이 나간 뒤, 같은 대상·같은 이메일로 "먼저" 만든 대기(만료 전) 초대를 취소(교체)한다.
   * (파일 상단 [같은 이메일로 다시 보내기(재발송)])
   *
   * [새 초대가 아직 대기 중일 때만]
   *   메일을 보내는 사이 새 초대가 수락됐으면 수락이 이미 나머지를 정리했고(revokeSiblings), 취소·거절됐으면
   *   앞 초대는 따로 남아 있는 유효한 초대이므로 건드리지 않는다.
   * [먼저 만든 것만 (id가 더 작은 것)]
   *   늦게 처리된 앞 초대의 작업이 나중에 만든 초대를 취소하지 않도록 한다. 나중 초대는 자기 메일이 나갈 때 앞 초대들을 정리한다.
   * [만료된 초대는 그대로 둔다]
   *   이력에서 EXPIRED로 보여야 한다. 직접 취소(revokeWhere)·사람 정리(invitation-cleanup.service.ts)와 같은 기준이다.
   * [이메일이 정확히 같은 초대만]
   *   DB 비교만으로 바꾸면 'jose@'를 다시 초대할 때 'josé@' 앞의 유효한 초대까지 취소된다 (파일 상단 [이메일 비교]).
   *
   * [잠금: 워크스페이스 행 FOR UPDATE → 초대 행]
   *   발송(create)·큐에 넣지 못한 초대 지우기와 같은 순서다 (파일 상단 [잠금 순서]). FOR UPDATE라 수락(FOR SHARE)과는
   *   앞뒤로 줄을 서므로, 수락이 초대 행 여러 개를 잡는 동안 이 트랜잭션이 다른 순서로 초대 행을 잡는 일이 없다.
   *   잠금 뒤 첫 일반 조회가 스냅샷 시점이라, 그 전에 커밋된 수락·취소·사람 정리를 모두 본다.
   *   메일을 보내는 동안에는 아무 잠금도 쥐지 않는다 (토큰 발급 트랜잭션은 이미 끝났다).
   *
   * [실패해도 예외를 던지지 않는 이유]
   *   메일은 이미 나갔다. 여기서 던지면 워커가 작업을 다시 시도하면서 토큰을 새로 만들어, 방금 보낸 메일의 링크가 동작하지 않게 된다.
   *   로그만 남긴다. 그러면 앞 초대가 대기 중으로 남는데, 받는 사람은 같은 곳에 초대된 것이고, 어느 쪽을 수락해도
   *   나머지는 수락이 정리한다(revokeSiblings). 만료되면 EXPIRED로 끝난다.
   */
  private async replaceOlderAfterSend(inv: InvitationWithRelations): Promise<void> {
    try {
      await this.prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM workspaces WHERE id = ${inv.workspaceId} FOR UPDATE`;
        const now = new Date();
        const self = await tx.invitation.findUnique({
          where: { id: inv.id },
          select: { status: true, expiresAt: true },
        });
        if (!self || self.status !== 'PENDING' || self.expiresAt <= now) return;
        const older = await tx.invitation.findMany({
          where: { ...sameRecipientWhere(inv, now), id: { lt: inv.id } },
          select: { id: true, email: true },
        });
        const ids = older.filter((o) => o.email === inv.email).map((o) => o.id);
        if (ids.length === 0) return;
        // 교체는 활동 기록을 따로 남기지 않는다 (새 초대의 invitation.created가 재발송을 나타낸다)
        await tx.invitation.updateMany({
          where: { id: { in: ids }, status: 'PENDING' },
          data: { status: 'REVOKED' },
        });
      });
    } catch (e) {
      this.logger.error(`재발송한 초대의 이전 초대 교체 실패 (초대 ${inv.publicId}): ${String(e)}`);
    }
  }

  // ---------- 내부 함수 ----------

  /**
   * 단일 초대의 받는 사람(email 또는 uid, invitation.schema.ts InviteeDto)을 초대 대상의 email·inviteeUserId로 바꾼다.
   *   email : 그대로 (inviteeUserId null) — 지금까지의 이메일 초대
   *   uid   : 그 사람(활성·이메일 인증 계정, users/uid.ts findableUserWhere)의 계정 이메일 + 그 사람의 id
   * 실패: 400 VALIDATION_FAILED (둘 다 보냄. 둘 다 없음은 DTO 검증이 먼저 막는다), 404 USER_NOT_FOUND
   *
   * [UID 초대도 이메일로 만드는 이유]
   *   수락(로그인 이메일 = 초대 이메일), /me/invitations 목록, 재발송 간격·하루 상한, 같은 이메일의 이전 초대 교체, 이미 멤버인지 확인이
   *   모두 이메일 기준이다. 계정 이메일을 그대로 넣으면 이 규칙들이 따로 손대지 않아도 이메일 초대와 똑같이 돈다.
   *   다만 재발송 간격과 이전 초대 교체는 받는 사람의 종류(이메일 초대·UID 초대)를 나눠 본다 (create의 재발송 간격, sameRecipientWhere).
   *   합쳐 보면 UID 초대 직후 짐작한 주소로 이메일 초대를 보내 429가 나는지, 교체로 UID 초대가 취소되는지를 보고
   *   초대한 쪽이 그 사람의 이메일을 알아낼 수 있기 때문이다. 수락 때 정리(revokeSiblings)만은 종류와 관계없이 함께 정리한다
   *   (받는 사람 본인이 한 일이고, 수락하면 멤버에게 이메일이 어차피 보인다).
   *   초대한 쪽에 이메일이 보이지 않게 하는 것은 응답·활동 기록에서 한다 (invitation.model.ts toInvitationView·inviteePayload).
   * [트랜잭션 밖에서 찾는 이유]
   *   찾은 뒤 그 사람이 이메일을 바꾸면 초대는 옛 주소로 간다. 이메일 변경은 새 주소 확인 메일을 거치는 드문 일이다.
   *   UID 초대는 inviteeUserId의 계정만 수락할 수 있다 (invitation-rules.ts isInvitationRecipient). 그래서 옛 주소로 새로 가입한 사람은 가져갈 수 없다.
   *   이메일 변경(auth.service.ts confirmEmailChange)·탈퇴(user.service.ts withdrawInTx)는 그 사람 앞 대기 중 UID 초대를 취소한다.
   *   수락할 수 없는 초대가 남지 않게 하려는 것이고, 초대한 쪽은 다시 UID로 초대하면 새 주소로 보낼 수 있다.
   */
  private async resolveInvitee(
    dto: InviteeDto,
  ): Promise<{ email: string; inviteeUserId: bigint | null }> {
    const { email, uid } = dto;
    if ((email === undefined) === (uid === undefined)) {
      throw new AppException('VALIDATION_FAILED', '이메일과 UID 중 하나만 적어 주세요.');
    }
    if (uid === undefined) return { email: email!, inviteeUserId: null };
    const user = await this.prisma.user.findFirst({
      where: findableUserWhere(uid),
      select: { id: true, email: true },
    });
    if (!user) throw new AppException('USER_NOT_FOUND', '해당 UID의 사용자를 찾을 수 없어요.');
    return { email: user.email, inviteeUserId: user.id };
  }

  /** 목록 조회 공통: 상태 필터 + 페이지 (최신부터) */
  private async page(
    base: Prisma.InvitationWhereInput,
    query: ListInvitationsQuery,
  ): Promise<Paginated<InvitationView>> {
    const where: Prisma.InvitationWhereInput = {
      AND: [base, invitationStatusWhere(query.status, new Date())],
    };
    const [total, invitations] = await this.prisma.$transaction([
      this.prisma.invitation.count({ where }),
      this.prisma.invitation.findMany({
        where,
        include: WITH_RELATIONS,
        // 같은 시각에 만든 초대(일괄 초대)도 페이지가 바뀔 때 순서가 섞이지 않게 id로 한 번 더 정렬한다
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        ...toSkipTake(query),
      }),
    ]);
    return {
      items: invitations.map((inv) => toInvitationView(inv, 'inviter')),
      page: query.page,
      size: query.size,
      total,
    };
  }

  /**
   * 초대 생성 + 메일 작업 넣기 (워크스페이스·광고주 단일 초대 공통. 같은 이메일로 다시 보내는 재발송도 이 길이다)
   * 메일은 워커가 보낸다 (파일 상단 [메일 발송: 작업 큐]).
   * 실패: 503 QUEUE_UNAVAILABLE — 작업을 큐에 넣지 못했다. 방금 만든 초대는 지워져 남지 않는다 (queueMail).
   *       같은 요청을 바로 다시 보내면 된다 (지운 초대는 재발송 간격·하루 상한에 세지 않는다).
   */
  private async issue(actorId: bigint, target: IssueTarget): Promise<InvitationView> {
    const invitation = await this.create(actorId, target);
    if (!(await this.queueMail(invitation))) {
      throw new AppException(
        'QUEUE_UNAVAILABLE',
        '초대 메일을 보내지 못했어요. 잠시 뒤 다시 초대해 주세요.',
      );
    }
    return toInvitationView(invitation, 'inviter');
  }

  /**
   * 초대 메일 작업을 큐에 넣는다. 초대 생성 트랜잭션이 커밋된 "뒤에" 부른다.
   * 넣었으면 true. 넣지 못했으면 방금 만든 초대를 지우고(discardUnqueued) false를 돌려준다.
   *
   * [커밋 뒤에 넣는 이유]
   *   트랜잭션 안에서 넣으면 워커가 커밋 전에 작업을 꺼내 초대 행을 찾지 못하고(없는 초대 → 보내지 않음) 끝날 수 있다.
   *   커밋 뒤에 넣으면 워커는 항상 초대 행을 본다.
   * [작업 ID를 초대마다 정해 두는 이유]
   *   같은 초대의 작업이 두 번 들어가 메일이 두 통 나가지 않게 한다 (core/infra/queue/queues.ts invitationMailJobId).
   * Redis가 내려가 있으면 queue.add는 기다리지 않고 바로 오류를 낸다 (queueConnection). 그래서 요청이 멈추지 않고
   * 바로 이 실패 처리로 온다.
   */
  private async queueMail(inv: InvitationWithRelations): Promise<boolean> {
    try {
      await this.mailQueue.add(
        'invite',
        { invitationId: inv.publicId },
        { ...INVITATION_MAIL_JOB_OPTIONS, jobId: invitationMailJobId(inv.publicId) },
      );
      return true;
    } catch (e) {
      // 받는 사람 주소는 남기지 않는다 (초대 ID로 충분히 찾을 수 있다)
      this.logger.error(`초대 메일 작업 추가 실패 (초대 ${inv.publicId}): ${String(e)}`);
      await this.discardUnqueued(inv);
      return false;
    }
  }

  /**
   * 메일 작업을 넣지 못한 초대를 지운다. 활동 기록(invitation.created)도 함께 지운다.
   *
   * [취소(REVOKED)가 아니라 지우는 이유]
   *   재발송 간격은 상태와 관계없이 "이 이메일로 가장 최근에 만든 초대"를, 하루 발송 상한은 "최근 24시간에 만든 초대"를
   *   센다 (create, assertDailyLimit). 취소로 남기면 메일이 한 통도 나가지 않았는데도
   *     - 같은 이메일로 바로 다시 보내면 재발송 간격 때문에 429가 되고,
   *     - 하루 발송 상한도 그만큼 줄어든다.
   *   이 초대는 메일 링크가 나간 적이 없어 받는 사람이 알 수 없는 초대이므로, 처음부터 없었던 것으로 지우는 것이 맞다.
   *   그러면 재발송 간격·상한 계산도 따로 예외를 두지 않고 그대로 맞는다. 생성 기록도 같은 이유로 지운다
   *   (남기면 이력에 없는 초대를 가리키는 "초대함" 기록이 된다).
   * [같은 이메일로 앞서 보낸 초대는 건드리지 않는다]
   *   재발송이어도 이전 초대는 만들 때 취소하지 않았으므로(create) 되돌릴 것이 없다. 받는 사람이 이미 받은 링크는 그대로 동작한다.
   *
   * [대기 중일 때만 지운다]
   *   커밋과 이 처리 사이에 받는 사람이 /me/invitations에서 수락·거절했거나(목록 경로는 토큰이 필요 없다),
   *   보낸 사람이 권한을 잃어 함께 취소됐으면 그 결과를 그대로 둔다 (그 결과의 활동 기록도 남아야 하므로).
   * [작업이 실제로는 들어갔을 수도 있다]
   *   명령을 보낸 직후 연결이 끊기면 Redis에는 작업이 들어갔는데 오류를 받을 수 있다. 그래도 초대 행을 지우면 워커는
   *   초대를 찾지 못해 보내지 않는다. 워커가 먼저 보냈다면 그 링크는 지워진 초대를 가리켜 동작하지 않는다 (잘못 수락되지 않음).
   *
   * 잠금 순서는 초대 생성과 같이 워크스페이스 행(FOR UPDATE)부터 잡는다 (파일 상단 [잠금 순서]).
   * 지우기 자체가 실패하면(DB 오류) 로그만 남긴다. 호출한 쪽은 그래도 503·MAIL_FAILED로 응답하고,
   * 남은 초대는 메일이 가지 않은 대기 초대일 뿐이라 재발송 간격이 지난 뒤 다시 보내면 교체된다.
   */
  private async discardUnqueued(inv: InvitationWithRelations): Promise<void> {
    try {
      await this.prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM workspaces WHERE id = ${inv.workspaceId} FOR UPDATE`;
        const { count } = await tx.invitation.deleteMany({
          where: { id: inv.id, status: 'PENDING' },
        });
        if (count === 0) return;
        const where = {
          workspaceId: inv.workspaceId,
          action: 'invitation.created',
          targetType: 'invitation',
          targetId: inv.id,
        };
        // 그 기록으로 만든 앱 안 알림(받는 사람·팀)도 함께 지운다. 메일이 가지 않은 초대라 알림만 남으면 없는 초대를 가리킨다
        const logs = await tx.activityLog.findMany({ where, select: { id: true } });
        await this.notifications.removeForActivity(
          tx,
          logs.map((l) => l.id),
        );
        await tx.activityLog.deleteMany({ where });
      });
    } catch (e) {
      this.logger.error(`큐에 넣지 못한 초대 정리 실패 (초대 ${inv.publicId}): ${String(e)}`);
    }
  }

  /**
   * 초대 생성 (메일 작업은 넣지 않는다). 단일·일괄 초대 공통
   * 같은 대상(워크스페이스 또는 프로젝트)에 같은 이메일로 보낸 대기 중 초대는 여기서 취소하지 않고, 새 초대의 메일이 나간 뒤
   * 워커가 취소한다 (deliverInvitationMail → replaceOlderAfterSend).
   * → 재발송을 여러 번 해도 메일이 나간 뒤에는 마지막 메일의 링크만 동작한다 (큐에 남은 이전 초대의 작업은 워커가
   *   나중 초대가 있는 것을 보고 건너뛴다)
   * 실패: 429 TOO_MANY_REQUESTS (재발송 간격 전. details[0].retryAfterSeconds)
   *
   * [워크스페이스 행을 FOR UPDATE로 먼저 잠그는 이유]
   *   같은 이메일로 초대 두 건이 동시에 들어오면 둘 다 "최근 초대 없음"을 보고 메일을 두 통 보낼 수 있다.
   *   워크스페이스 행을 잠그면 같은 워크스페이스의 발송이 한 번에 하나씩 처리되고, 잠금 뒤 처음 읽는 값은
   *   앞선 발송이 커밋한 초대를 반영한다 (트랜잭션의 첫 일반 조회 시점에 스냅샷이 생기므로 잠금이 맨 앞이어야 한다).
   *   초대 발송은 드문 작업이라 워크스페이스 단위로 줄 세워도 기다릴 일이 거의 없다.
   *   잠금 순서는 파일 상단 [잠금 순서] 참고.
   *
   * [잠근 뒤 보내는 사람의 권한을 다시 확인하는 이유]  (assertInviterAllowed)
   *   호출한 쪽의 권한 확인(requireWorkspaceRole·requireProject)은 트랜잭션 밖에서 읽은 값이다.
   *   일괄 초대는 이메일마다 초대 생성 트랜잭션을 차례로 실행하므로(최대 20번), 그 사이 보내는 사람이
   *   내보내지거나·강등되거나·담당자에서 해제되거나·탈퇴하거나, 워크스페이스가 삭제될 수 있다.
   *   그 변경들은 같은 워크스페이스 행을 잠근 상태에서 "그 사람이 보낸 대기 중 초대"를 정리하는데(invitation-cleanup.service.ts),
   *   정리가 끝난 뒤 이 트랜잭션이 확인 없이 초대를 만들면 지금은 초대할 수 없는 사람 이름의 대기 초대가 새로 남는다.
   *   그래서 같은 잠금을 잡은 뒤 최신 상태로 다시 확인하고, 맞지 않으면 아무것도 만들지 않는다.
   */
  private async create(actorId: bigint, target: IssueTarget): Promise<InvitationWithRelations> {
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM workspaces WHERE id = ${target.workspaceId} FOR UPDATE`;
      // 이 트랜잭션의 첫 일반 조회보다 먼저 해야 최신 값을 본다 (위 [잠금] 설명과 같은 이유)
      await this.assertInviterAllowed(tx, actorId, target);
      // 받는 사람이 이미 멤버·참여자인지도 잠근 뒤 다시 본다 (아래 assertNotParticipant 설명)
      await this.assertNotParticipant(tx, target);

      // 재발송 간격: 워크스페이스 초대·광고주 초대, 상태(취소·거절 포함)와 관계없이 이 이메일로 가장 최근에 만든 초대 기준.
      // 이메일이 정확히 같은 초대만 센다 (파일 상단 [이메일 비교]. 최신순으로 읽어 처음 일치하는 것이 가장 최근 초대)
      // 간격 밖(오래전)의 초대는 결과에 영향이 없으므로 간격 안에서 만든 것만 읽는다.
      // 쌓인 초대가 많은 이메일이어도 전부 읽지 않게 하려는 것 (간격이 0이면 제한이 없으니 조회도 하지 않는다)
      const interval = this.resendIntervalSeconds();
      const now = new Date();
      const sameEmail =
        interval > 0
          ? await tx.invitation.findMany({
              where: {
                workspaceId: target.workspaceId,
                email: target.email,
                // 이메일 초대와 UID 초대는 따로 센다. 합쳐 세면 UID 초대 직후 짐작한 주소로 보낸 이메일 초대의 429로 그 사람의 이메일이 드러난다
                // (null이면 Prisma가 IS NULL로 비교해 이메일 초대끼리만 센다)
                inviteeUserId: target.inviteeUserId,
                createdAt: { gt: new Date(now.getTime() - interval * 1000) },
              },
              orderBy: { createdAt: 'desc' },
              select: { createdAt: true, email: true },
            })
          : [];
      const last = sameEmail.find((i) => i.email === target.email);
      const wait = resendWaitSeconds(last?.createdAt ?? null, interval, now);
      if (wait > 0) {
        throw new AppException(
          'TOO_MANY_REQUESTS',
          // UID 초대에는 '이메일'이라 쓰지 않는다 (초대한 쪽은 그 사람의 이메일을 모른다)
          `${target.inviteeUserId ? '이 사람에게' : '이 이메일로'} 방금 초대를 보냈습니다. ${wait}초 뒤에 다시 보낼 수 있어요.`,
          [{ retryAfterSeconds: wait }],
        );
      }

      // 하루 발송 상한 (보내는 사람 기준·워크스페이스 기준). 재발송 간격과 같은 429로 응답한다
      await this.assertDailyLimit(tx, actorId, target.workspaceId);

      // [같은 대상·같은 이메일의 대기 초대는 여기서 취소하지 않는다]
      //   새 초대의 메일이 실제로 나간 뒤에 워커가 교체한다(replaceOlderAfterSend). 여기서 바로 취소하면, 커밋 뒤 메일 작업을
      //   큐에 넣지 못해 새 초대를 지울 때(discardUnqueued) 받는 사람이 앞서 받은 링크까지 쓸 수 없게 된다.
      //   그 사이 두 초대가 함께 대기 중이어도 어느 쪽을 수락하든 나머지는 수락이 정리한다 (파일 상단 [같은 이메일로 다시 보내기(재발송)]).
      const inv = await tx.invitation.create({
        data: {
          ...target,
          publicId: newPublicId(),
          // [아무도 모르는 토큰의 해시를 넣는 이유]
          //   token_hash는 NOT NULL·UNIQUE 컬럼이라 값이 있어야 한다. 메일 링크의 실제 토큰은 워커가 보내기 직전에 만들어
          //   이 값을 바꾼다 (deliverInvitationMail). 여기서 만든 토큰 원문은 변수에도 남기지 않고 바로 버린다:
          //   응답·로그·큐 작업 어디에도 나가지 않고, DB에는 해시만 있어 원문을 되돌릴 수 없으며, 256비트 난수라 맞힐 수도 없다.
          //   그래서 워커가 토큰을 만들기 전에는 메일 링크 경로(/invitations/:token)로 이 초대를 열거나 수락할 방법이 없다.
          //   (로그인한 받는 사람의 /me/invitations 경로는 원래 토큰 없이 이메일 일치로 수락하므로 영향이 없다)
          tokenHash: sha256(randomToken()),
          invitedById: actorId,
          expiresAt: new Date(Date.now() + INVITATION_TTL_MS),
        },
        include: WITH_RELATIONS,
      });
      await this.activity.record(tx, {
        workspaceId: target.workspaceId,
        projectId: target.projectId ?? undefined,
        actorId,
        action: 'invitation.created',
        targetType: 'invitation',
        targetId: inv.id,
        payload: { ...inviteePayload(inv), role: inv.role },
      });
      return inv;
    });
  }

  /**
   * 초대 생성 트랜잭션 안에서, 워크스페이스 행을 FOR UPDATE로 잠근 직후에 부른다.
   * 보내는 사람이 "지금도" 이 초대를 보낼 수 있는지 최신 상태로 다시 확인한다. 규칙은 호출 전 확인과 같다.
   *   워크스페이스 초대 : 워크스페이스 MANAGER 이상
   *   광고주 초대       : 워크스페이스 MANAGER 이상, 또는 워크스페이스 멤버이면서 이 프로젝트의 담당자 (access.service.ts의 EDIT)
   * 실패: 404 NOT_FOUND (워크스페이스·프로젝트가 삭제됨, 보내는 사람이 탈퇴했거나 더 이상 멤버·참여자가 아님),
   *       403 FORBIDDEN (아직 볼 수는 있지만 초대할 역할이 아님). 404·403 기준은 access.service.ts와 같다.
   * 일괄 초대는 이 오류를 건별 결과로 바꾸지 않고 그대로 올려 남은 이메일을 처리하지 않는다 (inviteToWorkspaceBulk의 retryAfterOf).
   *
   * [사용자 행을 잠그는 이유 1: 탈퇴와 순서 맞추기]
   *   회원 탈퇴는 "내가 보낸 초대가 있는 워크스페이스"만 미리 잠그므로, 그 목록을 읽은 뒤 시작된 초대와는 워크스페이스 잠금으로
   *   순서가 정해지지 않는다. 탈퇴는 대신 사용자 행을 FOR UPDATE로 잡고 진행하므로, 여기서도 사용자 행을 잠가 순서를 맞춘다.
   *     - 탈퇴가 먼저 사용자 행을 잡았으면 끝날 때까지 기다린 뒤 탈퇴한 상태(멤버 아님)를 보고 404로 끝난다.
   *     - 이쪽이 먼저 잡았으면 탈퇴가 이 트랜잭션이 끝날 때까지 기다린 뒤, 방금 만든 초대까지 보고 정리한다.
   *
   * [사용자 행을 잠그는 이유 2: 보내는 사람 기준 하루 상한 — 그래서 공유가 아니라 배타 잠금(FOR UPDATE)]
   *   하루 상한(assertDailyLimit)은 "보내는 사람 한 명당 모든 워크스페이스 합계"도 센다. 같은 사람이 서로 다른 워크스페이스에서
   *   동시에 보내면 워크스페이스 행 잠금이 서로 달라 막지 않는다. 사용자 행을 공유 잠금으로 읽으면 공유 잠금끼리도 막지 않아,
   *   두 요청이 모두 "상한까지 1건 남음"을 보고 각자 만들어 상한을 넘는다 (99건에서 동시에 2건 → 101건).
   *   배타 잠금이면 같은 사람의 발송이 이 지점에서 한 번에 하나씩 지나가고, 뒤의 요청은 앞의 요청이 커밋한 뒤에야 잠금을 얻는다.
   *   잠금 읽기 다음의 첫 일반 조회가 스냅샷 시점이므로(아래 [나머지는 일반 조회로 충분한 이유]) 뒤의 요청은 앞의 초대까지 세어 429로 멈춘다.
   *   같은 사람의 발송끼리만 줄을 서고, 초대 발송은 드문 작업이라 기다릴 일이 거의 없다.
   *
   * [잠금 순서: 워크스페이스 행 → 사용자 행 (token.service.ts lockUser 주석)]
   *   사용자 행을 배타 잠금으로 기다리는 동안 워크스페이스 행(FOR UPDATE)을 쥐고 있으므로, 사용자 행을 먼저 잡은 채
   *   워크스페이스 행을 기다리는 경로가 있으면 서로를 기다리게 된다. 그런 경로가 없음을 확인했다:
   *     - 회원 탈퇴(user.service.ts withdrawInTx): 워크스페이스 행들 → 사용자 행. 같은 순서.
   *       같은 워크스페이스면 워크스페이스 행에서 먼저 줄을 서고, 다른 워크스페이스면 사용자 행에서 줄을 선다.
   *       (공유 잠금이던 때도 탈퇴의 배타 잠금과는 똑같이 서로 막았으므로 탈퇴와의 관계는 바뀌지 않는다)
   *     - 초대 수락(acceptInTx): 워크스페이스 행(공유) → 받는 사람의 사용자 행(배타). 같은 순서.
   *       받는 사람이 다른 워크스페이스에서 초대를 보내는 중이어도, 수락은 그 워크스페이스 행을, 발송은 수락 중인 워크스페이스 행을
   *       기다리지 않으므로 한쪽이 끝나면 다른 쪽이 이어 간다.
   *     - 멤버 내보내기·역할 변경·OWNER 넘기기(workspace.service.ts): 워크스페이스 행 → 멤버 행 → (활동 기록의 작성자 외래 키 확인으로)
   *       사용자 행. 같은 순서.
   *     - 워크스페이스 생성·담당자 지정의 사용자 행 공유 잠금(access.service.ts assertActiveUser·lockActiveUserIds)도 워크스페이스 행
   *       다음에 잡는다. 워크스페이스 생성은 새 행을 넣을 뿐 기존 워크스페이스 행을 기다리지 않는다.
   *     - 로그인·토큰 회전·비밀번호 변경처럼 사용자 행만 잠그는 경로(token.service.ts lockUser)는 워크스페이스 행을 잡지 않는다.
   *     - 다른 쓰기 트랜잭션은 워크스페이스 행(공유)부터 잡고 나서 활동 기록 등의 외래 키 확인으로 사용자 행에 공유 잠금을 건다
   *       (access.service.ts lockWorkspaceShared). 이 발송이 쥔 워크스페이스 행에서 먼저 기다리므로 순서가 엇갈리지 않는다.
   *   예외: 메일 워커의 토큰 발급(deliverInvitationMail)은 초대 행 하나만 잠그므로 이 잠금과 겹치지 않는다.
   *
   * [나머지는 일반 조회로 충분한 이유]
   *   잠금 읽기(위 두 잠금) 뒤의 첫 일반 조회가 이 트랜잭션의 스냅샷 시점이 되므로, 그 전에 커밋된 변경은 모두 보인다.
   *   멤버 내보내기·역할 변경·OWNER 넘기기·워크스페이스 삭제는 워크스페이스 행을 FOR UPDATE로, 담당자 해제는 FOR SHARE로 잡으므로
   *   이 트랜잭션과 겹치지 않고 앞이나 뒤로 순서가 정해진다. 뒤에 오는 변경은 이 트랜잭션이 만든 초대까지 보고 정리한다.
   */
  private async assertInviterAllowed(tx: Db, actorId: bigint, target: IssueTarget): Promise<void> {
    const isClientInvite = target.type === 'PROJECT_CLIENT';
    const notFound = () =>
      isClientInvite
        ? new AppException('NOT_FOUND', '프로젝트를 찾을 수 없어요.')
        : new AppException('NOT_FOUND', '작업실을 찾을 수 없어요.');
    const forbidden = () => new AppException('FORBIDDEN', '이 일을 할 권한이 없어요.');

    // 1) 보내는 사람의 사용자 행 배타 잠금 (잠금 읽기는 가장 최근에 커밋된 값을 본다).
    //    같은 사람의 다른 워크스페이스 발송과 하루 상한 확인을 한 번에 하나씩 하기 위해 배타 잠금이다 (위 [사용자 행을 잠그는 이유 2])
    const [actor] = await tx.$queryRaw<{ deleted_at: Date | null }[]>`
      SELECT deleted_at FROM users WHERE id = ${actorId} FOR UPDATE`;
    if (!actor || actor.deleted_at) throw notFound();

    // 2) 워크스페이스·내 멤버십 (잠금 뒤 첫 일반 조회)
    const workspace = await tx.workspace.findUnique({
      where: { id: target.workspaceId },
      select: { deletedAt: true },
    });
    if (!workspace || workspace.deletedAt) throw notFound();
    const member = await tx.workspaceMember.findUnique({
      where: { workspaceId_userId: { workspaceId: target.workspaceId, userId: actorId } },
      select: { role: true },
    });

    if (!isClientInvite) {
      if (!member) throw notFound();
      if (!hasRole(member.role, 'MANAGER')) throw forbidden();
      return;
    }

    // 3) 광고주 초대: 프로젝트가 남아 있고, MANAGER 이상이거나 이 프로젝트의 담당자여야 한다
    const project = target.projectId
      ? await tx.project.findFirst({
          where: { id: target.projectId, workspaceId: target.workspaceId, deletedAt: null },
          select: {
            archivedAt: true,
            status: true,
            members: { where: { userId: actorId }, select: { role: true } },
          },
        })
      : null;
    if (!project) throw notFound();
    const projectRole = project.members[0]?.role ?? null;
    const isManager = member !== null && hasRole(member.role, 'MANAGER');
    // 담당자는 워크스페이스 멤버여야 한다 (access.service.ts requireProject와 같은 판단)
    const isAssignee = projectRole === 'ASSIGNEE' && member !== null;
    if (isManager || isAssignee) {
      // 보관·종료도 잠근 뒤 다시 본다. 호출 전 확인(requireProject write) 뒤 보관이 먼저 커밋됐으면 여기서 같은 409로 끝낸다.
      // 보관은 워크스페이스 행을 공유 잠금으로 잡고 바꾸므로(project.service.ts archive), 이 FOR UPDATE 뒤에 읽은 값이 최신이다.
      // 권한(404·403)을 먼저 보고 그다음 409를 보는 순서도 requireProject와 같다
      const blocked = projectWriteBlock(project);
      if (blocked)
        throw writeBlockedError(blocked, { workspaceRole: member.role, canManage: isManager });
      return;
    }
    // 광고주로 참여 중이면 프로젝트를 볼 수는 있으므로 403, 그 밖에는 프로젝트가 없는 것처럼 404
    throw projectRole === 'CLIENT' ? forbidden() : notFound();
  }

  /**
   * 초대 생성 트랜잭션 안에서, 보내는 사람 확인(assertInviterAllowed) 뒤에 부른다.
   * 받는 사람이 이미 이 초대로 얻을 자리에 있거나, 겹치면 안 되는 다른 역할을 가지고 있으면 409 ALREADY_MEMBER.
   *   워크스페이스 초대: 이미 이 워크스페이스의 멤버 / 이 워크스페이스 프로젝트의 광고주(CLIENT)
   *   광고주 초대     : 이미 이 프로젝트의 참여자(담당자·광고주) / 이 워크스페이스의 멤버
   *   (멤버와 광고주를 겹치지 않게 하는 이유는 파일 상단 [워크스페이스 멤버와 광고주는 겹치지 않는다])
   * 일괄 초대는 이 오류를 그 이메일의 ALREADY_MEMBER 결과로 바꾼다.
   *
   * [트랜잭션 밖이 아니라 여기서 확인하는 이유]
   *   밖에서 확인한 직후 그 사람이 다른 초대를 수락해 멤버가 되면(수락도 워크스페이스 행을 잡는다), 이미 멤버인 사람에게
   *   새 초대가 만들어져 메일이 나가고, 그 초대를 수락하면 실제로는 주어지지 않은 역할로 "수락됨" 기록이 남는다.
   *   워크스페이스 행을 FOR UPDATE로 잡은 뒤에는 수락·멤버 추가가 끝났거나 아직 시작하지 않은 상태라, 여기서 본 값이 최신이다.
   *   (멤버를 새로 만드는 경로: 초대 수락은 워크스페이스 행 FOR SHARE, 담당자 배정은 워크스페이스 멤버만 대상)
   *
   * 이메일로 사용자를 고르므로 DB가 고른 후보 중 문자열이 정확히 같은 것만 본다 (파일 상단 [이메일 비교]).
   * users.email은 unique라 후보는 한 사람뿐이다.
   */
  private async assertNotParticipant(tx: Db, target: IssueTarget): Promise<void> {
    const byEmail = { email: target.email };
    const exact = (row: { user: { email: string } } | null) => row?.user.email === target.email;
    const selectEmail = { user: { select: { email: true } } } as const;

    const isWorkspaceMember = exact(
      await tx.workspaceMember.findFirst({
        where: { workspaceId: target.workspaceId, user: byEmail },
        select: selectEmail,
      }),
    );

    if (target.type === 'WORKSPACE') {
      if (isWorkspaceMember) throw alreadyMember('이미 이 워크스페이스의 멤버예요.');
      // 차단된 사람에게는 초대를 보내지 않는다 (보내도 수락에서 막히니, 보내는 쪽에 먼저 알린다)
      if (
        exact(
          await tx.workspaceBan.findFirst({
            where: { workspaceId: target.workspaceId, user: byEmail },
            select: selectEmail,
          }),
        )
      )
        throw new AppException(
          'BANNED_FROM_WORKSPACE',
          '이 작업실에서 차단된 사람이에요. 차단을 풀고 초대해 주세요.',
        );
      const isClient = exact(
        await tx.projectMember.findFirst({
          where: { role: 'CLIENT', project: { workspaceId: target.workspaceId }, user: byEmail },
          select: selectEmail,
        }),
      );
      if (isClient) {
        throw alreadyMember(
          '이 작업실 프로젝트의 광고주는 멤버로 초대할 수 없어요. 광고주에서 제외한 뒤 초대해 주세요.',
        );
      }
      return;
    }

    const isParticipant =
      target.projectId !== null &&
      exact(
        await tx.projectMember.findFirst({
          where: { projectId: target.projectId, user: byEmail },
          select: selectEmail,
        }),
      );
    if (isParticipant) throw alreadyMember('이미 이 프로젝트에 참여하고 있어요.');
    if (isWorkspaceMember) {
      throw alreadyMember('작업실 멤버는 광고주로 초대할 수 없어요. 담당자로 지정해 주세요.');
    }
  }

  /**
   * 하루 발송 상한을 확인한다 (invitation-rules.ts INVITATION_DAILY_LIMITS). 넘으면 429 TOO_MANY_REQUESTS.
   * 초대 생성 트랜잭션 안, 워크스페이스 행을 FOR UPDATE로 잡은 뒤에 부른다.
   *
   * [세는 방법]
   *   "최근 24시간 안에 만든 초대 중 limit번째로 최근 것"이 있으면 이미 상한을 채운 것이다.
   *   건수를 모두 세지 않고 그 한 건만 읽으므로, 그 초대가 기간 밖으로 나가는 시각(= 다시 보낼 수 있는 시각)도 바로 구한다.
   *   취소·거절된 초대도 메일은 이미 나갔으므로 상태와 관계없이 센다.
   * [잠금과의 관계]
   *   워크스페이스 기준 상한은 같은 워크스페이스의 발송이 워크스페이스 행 잠금으로 한 번에 하나씩 처리되므로 정확하다.
   *   보내는 사람 기준 상한은 여러 워크스페이스에 걸치므로 워크스페이스 행 잠금만으로는 줄이 서지 않는다. 그래서
   *   assertInviterAllowed가 보내는 사람의 사용자 행을 배타 잠금(FOR UPDATE)으로 잡아, 같은 사람의 발송이 이 확인과
   *   초대 INSERT를 한 번에 하나씩 지나가게 한다 (그 잠금 뒤의 첫 일반 조회라 앞선 발송이 커밋한 초대까지 센다).
   *   두 잠금 모두 이 트랜잭션이 끝날 때까지 유지되므로, 확인과 INSERT 사이에 같은 사람·같은 워크스페이스의 다른 발송이 끼어들 수 없다.
   */
  private async assertDailyLimit(tx: Db, actorId: bigint, workspaceId: bigint): Promise<void> {
    const now = new Date();
    const since = new Date(now.getTime() - INVITATION_DAILY_WINDOW_MS);
    const limitthRecent = async (where: Prisma.InvitationWhereInput, limit: number) =>
      (
        await tx.invitation.findFirst({
          where: { ...where, createdAt: { gt: since } },
          orderBy: { createdAt: 'desc' },
          skip: limit - 1,
          select: { createdAt: true },
        })
      )?.createdAt ?? null;

    const byInviter = await limitthRecent(
      { invitedById: actorId },
      INVITATION_DAILY_LIMITS.perInviter,
    );
    const byWorkspace = await limitthRecent({ workspaceId }, INVITATION_DAILY_LIMITS.perWorkspace);
    const wait = Math.max(
      dailyLimitWaitSeconds(byInviter, INVITATION_DAILY_WINDOW_MS, now),
      dailyLimitWaitSeconds(byWorkspace, INVITATION_DAILY_WINDOW_MS, now),
    );
    if (wait > 0) {
      throw new AppException(
        'TOO_MANY_REQUESTS',
        `오늘 보낼 수 있는 초대를 다 썼어요. 약 ${Math.ceil(wait / 60)}분 뒤에 다시 보낼 수 있어요.`,
        [{ retryAfterSeconds: wait }],
      );
    }
  }

  /** INVITATION_RESEND_INTERVAL_SECONDS (0이면 제한 없음) */
  private resendIntervalSeconds(): number {
    return this.config.get('INVITATION_RESEND_INTERVAL_SECONDS', { infer: true });
  }

  /**
   * where에 맞는 대기 중(만료 전) 초대를 취소한다. 없으면 404
   *
   * [상태 조건을 update의 where에도 넣는 이유]
   *   findFirst로 PENDING을 확인한 뒤 수락(markHandled)이 먼저 커밋될 수 있다.
   *   id만으로 update하면 이미 ACCEPTED가 된 초대를 REVOKED로 덮어써서
   *   "멤버로 추가됐는데 초대는 취소됨" 상태가 되고, 취소한 쪽도 성공(204)으로 안다.
   *   markHandled처럼 "PENDING일 때만" 바꾸고, 바뀐 행이 없으면 이미 처리된 것이므로 404로 응답한다.
   *   (이 경우 트랜잭션이 취소되어 취소 활동 기록도 남지 않는다)
   *
   * [잠금] 워크스페이스 행(공유) → 초대 행 → (활동 기록 외래 키 확인으로) 취소한 사람의 사용자 행(공유).
   *   받는 사람의 사용자 행은 잡지 않는다. 같은 초대의 수락·거절과 겹쳐도 교착이 생기지 않는 이유는 파일 상단
   *   [직접 취소(MANAGER)는 받는 사람의 사용자 행을 잡지 않는다]. 그래도 교착으로 취소되면 runInvitationTx가 다시 실행해
   *   먼저 끝난 수락·거절을 보고 404로 끝난다.
   * [활동 기록의 reason: 'revoked']
   *   보낸 사람이 권한을 잃어 자동 정리된 취소(invitation-cleanup.service.ts)와 구분하려고 직접 취소에도 이유를 넣는다
   *   (invitation-rules.ts InvitationRevokeReason).
   */
  private async revokeWhere(
    actorId: bigint,
    workspaceId: bigint,
    where: Prisma.InvitationWhereInput,
  ): Promise<void> {
    await this.runInvitationTx(async (tx) => {
      // 초대를 바꾸는 트랜잭션(수락·거절·취소)은 맨 앞에서 워크스페이스 행에 공유 잠금(FOR SHARE)을 건다.
      // 공유 잠금끼리는 서로 막지 않으므로 수락·거절·취소가 여러 건 동시에 와도 기다리지 않고,
      // 워크스페이스 행을 FOR UPDATE로 잡는 발송·멤버 변경·탈퇴와만 순서가 맞춰진다. (파일 상단 [잠금 순서])
      await this.access.lockWorkspaceShared(tx, workspaceId);
      // "대기 중" = PENDING이면서 만료 전이다 (목록의 PENDING 필터, markHandled와 같은 기준).
      // 만료된 초대는 DB 값이 PENDING이어도 이미 EXPIRED로 보이는 이력이라 바꾸지 않고 404로 응답한다
      // (invitation-cleanup.service.ts도 같은 이유로 만료된 초대는 건드리지 않는다)
      const now = new Date();
      const inv = await tx.invitation.findFirst({
        where: { ...where, status: 'PENDING', expiresAt: { gt: now } },
        include: { invitee: { select: { uid: true } } }, // 활동 기록의 받는 사람 칸 (inviteePayload)
      });
      if (!inv) throw this.pendingNotFound();

      const { count } = await tx.invitation.updateMany({
        where: { id: inv.id, status: 'PENDING', expiresAt: { gt: now } },
        data: { status: 'REVOKED' },
      });
      if (count === 0) throw this.pendingNotFound();
      await this.activity.record(tx, {
        workspaceId: inv.workspaceId,
        projectId: inv.projectId ?? undefined,
        actorId,
        action: 'invitation.revoked',
        targetType: 'invitation',
        targetId: inv.id,
        payload: { ...inviteePayload(inv), reason: MANUAL_REVOKE_REASON },
      });
    });
  }

  /**
   * 초대 수락 (B-4, C-6)
   *   WORKSPACE      → workspace_members에 초대받은 역할로 추가
   *   PROJECT_CLIENT → project_members에 CLIENT로 추가
   * 이미 멤버라면 새로 추가하지 않고 초대만 수락 처리한다. (같은 링크를 두 번 눌러도 오류 없이 이동)
   * 실패: 403 FORBIDDEN (이메일 불일치), 400 INVALID_TOKEN (쓸 수 없는 초대·그 사이 취소·만료됨. 목록 경로는 404 NOT_FOUND.
   *       둘 다 details[0].reason — goneError 참고),
   *       401 UNAUTHORIZED (그 사이 탈퇴한 계정. 초대는 PENDING 그대로 남는다),
   *       409 ALREADY_MEMBER (멤버 초대인데 이 워크스페이스 프로젝트의 광고주이거나, 광고주 초대인데 이 워크스페이스의 멤버.
   *                           초대는 PENDING 그대로 남아 거절할 수 있다. 파일 상단 [워크스페이스 멤버와 광고주])
   *
   * [이미 수락한 초대를 다시 수락하면 — 참여 중이면 200]
   *   같은 메일 링크를 다시 누르거나, 두 탭에서 동시에 수락하거나, 재발송으로 받은 두 메일의 링크를 차례로 누르는 일은 흔하다.
   *   그때 "이미 처리된 초대" 오류를 보이면 받는 사람은 수락이 실패한 줄 안다. 그래서 초대가 이미 수락됐고(acceptIfAlreadyJoined),
   *   요청한 사람이 그 초대의 받는 사람이며 지금 그 자리(멤버·광고주)에 있으면, 아무것도 바꾸지 않고 새로 수락했을 때와 같은 응답을 준다.
   *   처음 수락과 같은 모양이라 프론트는 그대로 그 화면으로 이동하면 된다. 활동 기록은 다시 남기지 않는다 (아무것도 바뀌지 않았으므로).
   *   받는 사람이 아니거나, 수락한 뒤 내보내져 지금은 참여하지 않으면 'accepted' 이유의 오류다. 받는 사람이 아닌 사람에게는
   *   초대 이메일이 담긴 403 대신 이유만 알려 준다 (쓸 수 없는 초대의 내용은 알려 주지 않는다, getByToken 참고).
   *
   * @param via 메일 링크(link) 또는 목록(list). 쓸 수 없는 초대의 오류 코드를 정한다 (goneError)
   */
  private async accept(
    user: AuthUser,
    inv: InvitationWithRelations,
    via: InvitationVia,
  ): Promise<AcceptResult> {
    // 이미 처리된 초대는 받는 사람 확인(이메일이 담긴 403)보다 먼저 판단한다 (위 [이미 수락한 초대를 다시 수락하면])
    if (!this.isUsable(inv)) return this.acceptIfAlreadyJoined(user, inv, via);
    this.assertRecipient(user, inv, 'accept');

    // (교착·쓰기 충돌로 취소된 경우의 재실행은 acceptInTx 안의 runInvitationTx가 맡는다. 파일 상단 [잠금 순서])
    // [unique 제약 위반(P2002)이면 한 번 더 실행하는 이유]
    //   아래의 "이미 멤버인지" 조회와 INSERT 사이에, 같은 사람을 같은 자리에 넣는 다른 트랜잭션이 먼저 커밋될 수 있다.
    //   같은 사람의 수락끼리는 사용자 행 배타 잠금으로 줄을 서고, 담당자 배정은 워크스페이스 멤버만 대상이라
    //   광고주 초대 수락(워크스페이스 멤버는 거절됨)과 같은 행을 두고 겹치지 않지만, 잠금 규칙이 바뀌어도 수락이 500으로
    //   끝나지 않도록 남겨 둔 안전장치다. 뒤에 INSERT한 쪽은 앞선 커밋을 기다린 뒤 unique 제약에 걸려 P2002를 받는다.
    //   P2002가 나면 트랜잭션 전체가 롤백되어 초대는 PENDING 그대로이므로, 같은 트랜잭션을 처음부터 다시 실행한다.
    //   다시 실행할 때는 새 트랜잭션이라 이미 커밋된 멤버 행을 보고 INSERT를 건너뛴 채 초대만 ACCEPTED로 바꾼다.
    //   (다른 unique 제약은 이 트랜잭션에서 걸릴 일이 없다. 두 번째에도 P2002면 그대로 던진다)
    for (let attempt = 1; ; attempt++) {
      try {
        await this.acceptInTx(user, inv);
        break;
      } catch (e) {
        // 확인한 뒤 수락 직전에 다른 요청(같은 사람의 다른 탭 수락, 거절, 취소, 만료)이 먼저 초대를 바꿨다.
        // 트랜잭션은 롤백됐으므로 커밋된 최신 상태를 다시 읽어 판단한다: 다른 탭의 수락이었으면 200, 아니면 그 이유의 오류
        if (e instanceof InvitationNoLongerPending) {
          return this.acceptIfAlreadyJoined(user, await this.reload(inv.id), via);
        }
        const duplicate = e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002';
        if (duplicate && attempt < 2) continue;
        throw e;
      }
    }

    return acceptResultOf(inv);
  }

  /**
   * 쓸 수 없는(대기 중이 아닌) 초대의 수락 요청. 이미 수락된 초대이고 요청한 사람이 받는 사람으로서 지금 그 자리에 있으면
   * 아무것도 바꾸지 않고 수락 결과를 돌려준다(200). 아니면 이유(InvitationGoneReason)에 맞는 오류를 던진다.
   * (accept의 [이미 수락한 초대를 다시 수락하면])
   *
   * [받는 사람인지는 오류 없이 조용히 본다]
   *   수락 경로의 받는 사람 확인(assertRecipient)은 초대 이메일을 문구에 넣은 403을 던진다. 쓸 수 없는 초대에서 그대로 쓰면
   *   메일 링크를 가진 다른 사람에게 초대 이메일을 알려 주게 되므로, 여기서는 같은 기준(인증된 계정·이메일 문자열이 정확히 같음)을
   *   참·거짓으로만 보고, 아니면 이유만 담긴 오류로 끝낸다.
   * [잠그지 않고 읽는 이유]
   *   아무것도 바꾸지 않는 확인이다. 읽은 직후 내보내져도, 그 순간 이전에 참여 중이었던 것은 사실이고 이동한 화면에서 권한 확인이 다시 된다.
   * @param inv 다시 읽은 초대. null이면 그 사이 지워진 것 (메일 작업을 큐에 넣지 못해 지운 초대 등)
   */
  private async acceptIfAlreadyJoined(
    user: AuthUser,
    inv: InvitationWithRelations | null,
    via: InvitationVia,
  ): Promise<AcceptResult> {
    if (!inv) throw this.goneError('not_found', via);
    const reason = await this.goneReason(inv);
    if (reason === 'accepted' && this.isRecipient(user, inv) && (await this.hasJoined(user, inv))) {
      return acceptResultOf(inv);
    }
    throw this.goneError(reason, via);
  }

  /**
   * 받는 사람이 지금 이 초대로 얻는 자리에 있는지 (워크스페이스 초대: 이 워크스페이스의 멤버, 광고주 초대: 이 프로젝트의 광고주).
   * 워크스페이스 초대는 수락할 때 이미 멤버였으면 역할을 바꾸지 않으므로(acceptInTx), 여기서도 역할과 관계없이 멤버이면 참여 중으로 본다.
   */
  private async hasJoined(user: AuthUser, inv: InvitationWithRelations): Promise<boolean> {
    if (inv.type === 'WORKSPACE') {
      const member = await this.prisma.workspaceMember.findUnique({
        where: { workspaceId_userId: { workspaceId: inv.workspaceId, userId: user.id } },
        select: { id: true },
      });
      return member !== null;
    }
    if (!inv.projectId) return false;
    const client = await this.prisma.projectMember.findFirst({
      where: { projectId: inv.projectId, userId: user.id, role: 'CLIENT' },
      select: { id: true },
    });
    return client !== null;
  }

  /**
   * accept()의 트랜잭션 한 번. 멤버 추가와 초대 수락 처리를 함께 커밋한다
   * 잠금 순서: 워크스페이스 행(공유) → 받는 사람의 사용자 행(배타) → 수락한 초대 행 → 같은 이메일의 다른 초대 행 (파일 상단 [잠금 순서]).
   * 같은 초대의 거절도 사용자 행을 초대 행보다 먼저 잡으므로(decline), 둘이 겹치면 사용자 행에서 줄을 서고
   * 뒤에 온 쪽은 앞쪽이 커밋한 초대 상태를 보고 InvitationNoLongerPending으로 끝난다 (부르는 쪽이 이유를 판단한다).
   */
  private async acceptInTx(user: AuthUser, inv: InvitationWithRelations): Promise<void> {
    await this.runInvitationTx(async (tx) => {
      // 취소(revokeWhere)·거절과 같이 워크스페이스 행 공유 잠금부터 잡는다 (파일 상단 [잠금 순서])
      await this.access.lockWorkspaceShared(tx, inv.workspaceId);
      // 받는 사람의 사용자 행을 잠가 탈퇴하지 않았는지 확인한다 (access.service.ts assertActiveUser).
      // 같은 계정의 탈퇴가 이 요청과 겹치면, 탈퇴가 멤버십을 정리한 뒤에 여기서 멤버십을 새로 만들 수 있기 때문이다.
      // 공유 잠금이 아니라 배타 잠금(forUpdate)으로 잡는 이유: 같은 사람이 이 워크스페이스의 멤버 초대와 광고주 초대를
      // 동시에 수락하면, 두 트랜잭션 모두 워크스페이스 행을 공유 잠금으로만 잡아 서로 기다리지 않고 각자 "상대 역할 없음"을 본다.
      // 사용자 행 배타 잠금으로 같은 사람의 수락을 한 번에 하나씩 처리하면, 뒤의 수락이 앞의 결과를 보고 409로 멈춘다.
      // 잠금 순서는 "워크스페이스 행 → 사용자 행"으로 발송(assertInviterAllowed)·탈퇴와 같다
      await this.access.assertActiveUser(tx, user.id, { forUpdate: true });
      await this.markHandled(tx, inv.id, { status: 'ACCEPTED', acceptedAt: new Date() });
      // 재발송 중이라 같은 대상·같은 이메일의 대기 초대가 더 있으면 함께 정리한다 (revokeSiblings)
      await this.revokeSiblings(tx, inv);

      // 실제로 갖게 된 역할. 이미 멤버여서 새로 추가하지 않았으면 기존 역할이 그대로 남으므로 그 값을 기록한다
      let grantedRole: string = inv.role;
      if (inv.type === 'WORKSPACE') {
        const exists = await tx.workspaceMember.findUnique({
          where: { workspaceId_userId: { workspaceId: inv.workspaceId, userId: user.id } },
        });
        if (exists) {
          grantedRole = exists.role;
        } else {
          const asClient = await tx.projectMember.findFirst({
            where: { userId: user.id, role: 'CLIENT', project: { workspaceId: inv.workspaceId } },
            select: { id: true },
          });
          if (asClient) {
            throw alreadyMember(
              '이 작업실 프로젝트에 광고주로 참여 중이라 멤버 초대를 수락할 수 없어요. 초대를 거절하거나, 광고주에서 제외된 뒤 다시 초대받아 주세요.',
            );
          }
          // 차단된 사람은 초대를 받아도 들어올 수 없다 (작업실 행을 공유 잠금한 뒤라 차단과 순서가 정해진다)
          await assertNotBanned(tx, inv.workspaceId, user.id);
          await tx.workspaceMember.create({
            // invitation.role은 MANAGER | MEMBER | CLIENT. WORKSPACE 초대는 MANAGER·MEMBER만 만들어진다
            data: {
              workspaceId: inv.workspaceId,
              userId: user.id,
              role: inv.role as WorkspaceRole,
            },
          });
        }
      } else if (inv.projectId) {
        const asMember = await tx.workspaceMember.findUnique({
          where: { workspaceId_userId: { workspaceId: inv.workspaceId, userId: user.id } },
          select: { id: true },
        });
        if (asMember) {
          throw alreadyMember(
            '이 작업실의 멤버라 광고주 초대를 수락할 수 없어요. 초대를 거절해 주세요.',
          );
        }
        // 보관·종료된 프로젝트에는 새 참여자를 받지 않는다 (파일 상단 규칙). 초대를 보낸 뒤 보관·종료됐어도 대기 중 초대는 남아 있어
        // 수락만으로 종료된 프로젝트의 보기 권한을 얻을 수 있었다. 작업실 행을 공유 잠금한 뒤 읽어 보관과 순서가 정해진다
        const project = await tx.project.findUniqueOrThrow({
          where: { id: inv.projectId },
          select: { archivedAt: true, status: true },
        });
        const blocked = projectWriteBlock(project);
        if (blocked) throw writeBlockedError(blocked, { workspaceRole: null, canManage: false });
        const exists = await tx.projectMember.findUnique({
          where: { projectId_userId: { projectId: inv.projectId, userId: user.id } },
        });
        if (exists) {
          grantedRole = exists.role;
        } else {
          await tx.projectMember.create({
            data: { projectId: inv.projectId, userId: user.id, role: 'CLIENT' },
          });
        }
      }

      await this.activity.record(tx, {
        workspaceId: inv.workspaceId,
        projectId: inv.projectId ?? undefined,
        actorId: user.id,
        action: 'invitation.accepted',
        targetType: 'invitation',
        targetId: inv.id,
        // role은 수락 뒤 실제 역할이다. 이미 다른 역할의 멤버였으면 초대에 적힌 역할을 invitedRole로 따로 남긴다
        // (초대 역할을 그대로 적으면 실제로는 주어지지 않은 역할이 "수락됨"으로 기록된다)
        payload: {
          ...inviteePayload(inv),
          role: grantedRole,
          ...(grantedRole !== inv.role ? { invitedRole: inv.role } : {}),
        },
      });
    });
  }

  /**
   * 초대 거절. 실패: 403 FORBIDDEN (이메일 불일치), 400 INVALID_TOKEN (쓸 수 없는 초대·그 사이 처리됨. 목록 경로는 404 NOT_FOUND.
   *       둘 다 details[0].reason), 401 UNAUTHORIZED (그 사이 탈퇴한 계정. 초대는 PENDING 그대로)
   * 이미 거절한 초대를 다시 거절해도 'declined' 이유의 오류다 (수락과 달리 200으로 바꾸지 않는다: 거절 뒤 화면은 "거절됨" 안내뿐이라
   * 이유만 알면 충분하고, 수락처럼 이동할 화면이 있는 것이 아니다).
   * @param via accept()와 같다
   */
  private async decline(
    user: AuthUser,
    inv: InvitationWithRelations,
    via: InvitationVia,
  ): Promise<void> {
    // 쓸 수 없는 초대는 받는 사람 확인보다 먼저 이유로 끝낸다 (accept와 같은 이유: 이메일이 담긴 403을 내보내지 않는다)
    if (!this.isUsable(inv)) throw await this.goneErrorFor(inv, via);
    this.assertRecipient(user, inv, 'decline');
    try {
      await this.declineInTx(user, inv);
    } catch (e) {
      // 확인한 뒤 그 사이 다른 요청이 먼저 처리했다. 커밋된 상태를 다시 읽어 그 이유로 응답한다
      if (e instanceof InvitationNoLongerPending) {
        throw await this.goneErrorFor(await this.reload(inv.id), via);
      }
      throw e;
    }
  }

  /** decline()의 트랜잭션 (교착이면 runInvitationTx가 다시 실행). 잠금 순서는 아래 주석 */
  private async declineInTx(user: AuthUser, inv: InvitationWithRelations): Promise<void> {
    await this.runInvitationTx(async (tx) => {
      // 취소(revokeWhere)·수락과 같이 워크스페이스 행 공유 잠금부터 잡는다 (파일 상단 [잠금 순서])
      await this.access.lockWorkspaceShared(tx, inv.workspaceId);
      // [초대 행을 바꾸기 전에 받는 사람(나)의 사용자 행을 공유 잠금으로 잡는 이유]
      //   아래 활동 기록 INSERT의 외래 키 확인(actor_id → users)이 내 사용자 행에 공유 잠금을 건다. 초대 행을 먼저 바꾸고
      //   그 잠금을 나중에 기다리면, 같은 초대를 수락하는 요청(사용자 행 배타 → 초대 행)과 순서가 엇갈려 서로를 기다린다
      //   (파일 상단 [받는 사람의 수락·거절은 초대 행보다 받는 사람의 사용자 행을 먼저 잡는다]).
      //   수락과 같은 "워크스페이스 행 → 사용자 행 → 초대 행" 순서로 맞추면, 수락과 겹쳐도 사용자 행에서 줄을 서고
      //   뒤에 온 쪽은 앞쪽이 커밋한 초대 상태를 보고 InvitationNoLongerPending(→ 이유별 400·404)으로 끝난다.
      //   공유 잠금이면 충분하다: 막아야 할 상대(수락·탈퇴)는 모두 이 행을 배타로 잡고, 거절끼리는 서로 막을 이유가 없다.
      //   탈퇴한 계정이면 수락과 같이 401이다 (JwtAuthGuard를 지난 직후 탈퇴가 커밋된 경우. 초대는 대기 중 그대로)
      await this.access.assertActiveUser(tx, user.id);
      await this.markHandled(tx, inv.id, { status: 'DECLINED' });
      await this.activity.record(tx, {
        workspaceId: inv.workspaceId,
        projectId: inv.projectId ?? undefined,
        actorId: user.id,
        action: 'invitation.declined',
        targetType: 'invitation',
        targetId: inv.id,
        payload: inviteePayload(inv),
      });
    });
  }

  /**
   * PENDING이고 만료 전일 때만 상태를 바꾼다.
   * 조건을 update의 where에 넣어 "확인과 변경"을 한 쿼리로 처리하므로,
   * 같은 초대를 동시에 수락·취소해도 한쪽만 성공한다. (count=0이면 다른 요청이 먼저 처리한 것)
   * count=0이면 InvitationNoLongerPending을 던진다. 트랜잭션이 롤백된 뒤 부르는 쪽(accept·decline)이 커밋된 상태를 다시 읽어
   * 이유를 정한다 (트랜잭션 안의 스냅샷이 아니라 최신 상태로 판단하려고, 그리고 다른 탭의 수락이면 200으로 끝내려고).
   */
  private async markHandled(
    tx: Prisma.TransactionClient,
    id: bigint,
    data: Prisma.InvitationUpdateManyMutationInput,
  ): Promise<void> {
    const { count } = await tx.invitation.updateMany({
      where: { id, status: 'PENDING', expiresAt: { gt: new Date() } },
      data,
    });
    if (count === 0) throw new InvitationNoLongerPending();
  }

  /**
   * 수락한 초대와 같은 대상·같은 이메일의 다른 대기(만료 전) 초대를 취소한다. 수락 트랜잭션 안, markHandled 뒤에 부른다.
   *
   * [왜 필요한가]
   *   재발송은 새 초대의 메일이 나간 뒤에 이전 초대를 교체하므로(파일 상단 [같은 이메일로 다시 보내기(재발송)]),
   *   그 전까지는 같은 곳으로 가는 대기 초대가 둘 이상일 수 있다. 하나를 수락했는데 나머지가 대기 중으로 남으면
   *   목록에 이미 수락한 곳의 초대가 계속 보이고, 워커가 그 초대의 메일을 보내게 된다. 수락과 함께 정리하면
   *   워커는 취소된 초대를 보고 메일을 보내지 않는다 (deliverInvitationMail의 isUsable).
   * [취소(REVOKED)로 남기고 활동 기록은 따로 남기지 않는다]
   *   이전 초대의 교체(replaceOlderAfterSend)와 같은 처리다. 수락한 초대의 invitation.accepted 기록이 남는다.
   * [잠금 순서]
   *   워크스페이스 행(공유) → 받는 사람의 사용자 행(배타) → 수락한 초대 행 → 여기서 바꾸는 초대 행.
   *   같은 이메일의 초대를 동시에 수락·거절하는 쪽은 같은 사람이라 사용자 행 잠금(수락 배타·거절 공유)에서 줄을 서고, 초대 행 여러 개를 바꾸는
   *   다른 경로(이전 초대 교체·사람 정리)는 워크스페이스 행 FOR UPDATE로 이 트랜잭션과 앞뒤로 줄을 선다 (파일 상단 [잠금 순서]).
   *   PENDING 조건을 update의 where에 넣어, 그 사이 거절·취소된 초대는 덮어쓰지 않는다 (markHandled와 같은 방식).
   *   바꿀 행은 일반 조회로 먼저 고르고 id(기본 키)로만 바꾼다. 이메일·상태 조건(일반 인덱스)으로 바로 UPDATE하면
   *   조건에 맞는 인덱스 범위와 그 틈까지 잠가, 같은 이메일로 새 초대를 넣는 발송 등 관계없는 쓰기까지 막을 수 있다.
   */
  private async revokeSiblings(tx: Prisma.TransactionClient, inv: InvitationWithRelations) {
    const now = new Date();
    const siblings = await tx.invitation.findMany({
      // 수락 때는 이메일 초대·UID 초대를 가리지 않고 함께 정리한다 (받는 사람 본인이 한 일이라 이메일이 드러날 걱정이 없다)
      where: { ...sameRecipientWhere(inv, now), inviteeUserId: undefined, id: { not: inv.id } },
      select: { id: true, email: true },
    });
    // 이메일이 정확히 같은 초대만 (파일 상단 [이메일 비교])
    const ids = siblings.filter((s) => s.email === inv.email).map((s) => s.id);
    if (ids.length === 0) return;
    await tx.invitation.updateMany({
      where: { id: { in: ids }, status: 'PENDING', expiresAt: { gt: now } },
      data: { status: 'REVOKED' },
    });
  }

  /** assertRecipient와 같은 기준(인증된 계정 + 이메일 문자열이 정확히 같음)을 오류 없이 참·거짓으로 본다 (acceptIfAlreadyJoined) */
  private isRecipient(user: AuthUser, inv: InvitationWithRelations): boolean {
    return isInvitationRecipient(user, inv);
  }

  /**
   * 로그인한 계정 이메일과 초대 이메일이 같아야 한다 (B-4). 둘 다 같은 표기(canonicalEmail)로 저장되어 있다.
   * 수락·거절 모두 이 확인을 거친다. 오류 문구는 요청한 동작(action)에 맞춘다 — 거절하려는 사람에게
   * "수락할 수 있습니다"라고 안내하면 무엇이 막혔는지 헷갈리기 때문이다. (오류 코드는 동작과 관계없이 같다)
   */
  private assertRecipient(
    user: AuthUser,
    inv: InvitationWithRelations,
    action: 'accept' | 'decline',
  ): void {
    const verb = action === 'accept' ? '수락할' : '거절할';
    // 이메일 문자열이 같아도, 그 이메일의 소유가 확인된(인증된) 계정이어야 한다.
    // (이메일이 미인증인 구글 계정으로 만든 계정은 인증 메일로 인증을 마친 뒤 수락할 수 있다)
    if (!user.emailVerified) {
      throw new AppException(
        'EMAIL_NOT_VERIFIED',
        `이메일 인증을 마친 계정만 초대를 ${verb} 수 있어요.`,
      );
    }
    // 이메일이 같아도 UID 초대는 그 계정만 쓸 수 있다 (isInvitationRecipient)
    if (!isInvitationRecipient(user, inv)) {
      throw new AppException(
        'FORBIDDEN',
        `초대받은 이메일(${inv.email})로 로그인해야 이 초대를 ${verb} 수 있어요.`,
      );
    }
  }

  /**
   * 수락·거절·취소 트랜잭션을 실행한다. DB가 교착(deadlock)·쓰기 충돌로 트랜잭션을 취소하면 처음부터 다시 실행한다
   * (최대 TX_CONFLICT_MAX_ATTEMPTS번).
   *
   * [다시 실행해도 되는 이유]
   *   취소된 트랜잭션의 변경(초대 상태·멤버 추가·활동 기록)은 모두 롤백되어 아무것도 남지 않는다.
   *   다시 실행하면 새 트랜잭션이라, 그 사이 먼저 커밋된 수락·거절·취소를 보고 조건부 UPDATE(markHandled 등)가 0건이 되어
   *   문서대로 400 INVALID_TOKEN(메일 링크)·404 NOT_FOUND(목록·취소)로 끝나거나, 먼저 끝난 쪽이 없었으면 그대로 성공한다.
   * [그래도 필요한 이유]
   *   잠금 순서는 파일 상단 [잠금 순서]대로 맞췄지만, 여러 테이블의 외래 키 확인이 거는 잠금까지 모든 경로에서 영원히 맞는다고
   *   장담할 수 없다. 교착 하나가 사용자에게 500으로 보이지 않게 하는 안전장치다. 교착은 드물고 한 번 다시 하면 대개 풀리므로
   *   횟수를 작게 둔다. 끝내 실패하면 마지막 오류를 그대로 던진다.
   * (트랜잭션 함수 안에서 던진 AppException(400·404 등)은 다시 실행하지 않고 그대로 올린다)
   */
  private async runInvitationTx<T>(fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.prisma.$transaction(fn);
      } catch (e) {
        if (!isRetryableTxError(e) || attempt >= TX_CONFLICT_MAX_ATTEMPTS) throw e;
        this.logger.warn(`초대 처리 트랜잭션이 교착으로 취소되어 다시 실행합니다 (${attempt}번째)`);
      }
    }
  }

  /**
   * 토큰으로 초대를 찾는다 (상태와 관계없이). 토큰에 맞는 초대가 없으면 400 INVALID_TOKEN (reason: not_found).
   * 대기 중인지는 부르는 쪽이 본다 (쓸 수 없는 초대도 이유를 알려 주려고. getByToken 참고)
   */
  private async findByToken(token: string): Promise<InvitationWithRelations> {
    const inv = await this.prisma.invitation.findUnique({
      where: { tokenHash: sha256(token) },
      include: WITH_RELATIONS,
    });
    if (!inv) throw this.goneError('not_found', 'link');
    return inv;
  }

  /**
   * 나에게 온 초대를 ID로 찾는다 (상태와 관계없이). 없거나 남의 초대면 이유 없이 404 (존재 여부를 알려주지 않음).
   * 내 초대면 대기 중이 아니어도 돌려준다: 부르는 쪽이 이미 수락한 초대면 200, 아니면 이유와 함께 404로 응답한다
   */
  private async findMineById(user: AuthUser, iid: string): Promise<InvitationWithRelations> {
    const inv = await this.prisma.invitation.findFirst({
      where: { publicId: iid, email: user.email },
      include: WITH_RELATIONS,
    });
    // 비교 규칙과 관계없이 이메일이 정확히 같은지 한 번 더 본다 (파일 상단 [이메일 비교]. 남의 초대는 404)
    if (!inv || !isInvitationRecipient(user, inv)) throw this.pendingNotFound();
    return inv;
  }

  /** 수락·거절 트랜잭션이 InvitationNoLongerPending으로 끝난 뒤, 커밋된 최신 상태로 초대를 다시 읽는다 (지워졌으면 null) */
  private reload(id: bigint): Promise<InvitationWithRelations | null> {
    return this.prisma.invitation.findUnique({ where: { id }, include: WITH_RELATIONS });
  }

  /**
   * 쓸 수 없는 초대의 이유를 정한다 (invitation-rules.ts invitationGoneReason).
   * 같은 대상·같은 종류·같은 이메일의 다른 초대를 함께 본다: 그 초대가 이 초대 뒤에 수락됐으면 'accepted'(이 초대는 그 수락으로 정리됨),
   * 더 나중에 만든 대기 중 초대가 있으면 'replaced'(새 초대 메일의 링크를 써야 함).
   * 이메일은 문자열이 정확히 같은 초대만 본다 (파일 상단 [이메일 비교]). (email, status) 인덱스로 고르는 몇 건뿐이다.
   */
  private async goneReason(inv: InvitationWithRelations): Promise<InvitationGoneReason> {
    const others = await this.prisma.invitation.findMany({
      where: {
        workspaceId: inv.workspaceId,
        projectId: inv.projectId,
        type: inv.type,
        email: inv.email,
        id: { not: inv.id },
      },
      select: { id: true, email: true, status: true, expiresAt: true, acceptedAt: true },
    });
    return invitationGoneReason(
      { ...inv, targetDeleted: !!inv.workspace.deletedAt || !!inv.project?.deletedAt },
      others.filter((o) => o.email === inv.email),
      new Date(),
    );
  }

  /** goneReason으로 이유를 정해 오류를 만든다. inv가 null(그 사이 지워짐)이면 없는 초대와 같다 */
  private async goneErrorFor(
    inv: InvitationWithRelations | null,
    via: InvitationVia,
  ): Promise<AppException> {
    if (!inv) return this.goneError('not_found', via);
    return this.goneError(await this.goneReason(inv), via);
  }

  /**
   * 쓸 수 없는 초대의 오류. 코드는 경로가 정하고(메일 링크 400 INVALID_TOKEN, 목록 404 NOT_FOUND — acceptById 주석),
   * 문구와 details[0].reason은 이유가 정한다 (invitation-rules.ts invitationGoneMessage).
   * 목록 경로의 not_found는 남의 초대·없는 초대와 같은 응답(이유 없는 404)으로 둔다. 그 사이 지워진 내 초대도 같다.
   */
  private goneError(reason: InvitationGoneReason, via: InvitationVia): AppException {
    if (via === 'list') {
      if (reason === 'not_found') return this.pendingNotFound();
      return new AppException('NOT_FOUND', invitationGoneMessage(reason, via), [{ reason }]);
    }
    return new AppException('INVALID_TOKEN', invitationGoneMessage(reason, via), [{ reason }]);
  }

  /** 대기 중 + 만료 전 + 워크스페이스(와 프로젝트)가 삭제되지 않음 */
  private isUsable(inv: InvitationWithRelations): boolean {
    return (
      inv.status === 'PENDING' &&
      inv.expiresAt > new Date() &&
      !inv.workspace.deletedAt &&
      !inv.project?.deletedAt
    );
  }

  /** 초대 메일 문구를 만들어 보낸다. token은 deliverInvitationMail이 방금 발급한 링크 토큰 원문 */
  private async sendInvitationMail(inv: InvitationWithRelations, token: string): Promise<void> {
    const target = inv.project
      ? `${inv.workspace.name}의 "${inv.project.title}" 프로젝트`
      : `${inv.workspace.name} 워크스페이스`;
    const link = webUrl(this.config.get('APP_WEB_URL', { infer: true }), `/invitations/${token}`);
    await this.mail.send({
      to: inv.email,
      // 보낸 사람은 초대 화면과 같은 보이는 이름으로 적는다 (별명이 있는 사람의 실명이 바깥 주소로 나가지 않게, users/profile.ts displayName)
      subject: `[Scenarié] ${displayName(inv.invitedBy)}님이 ${target}에 초대했어요`,
      text: `아래 링크에서 7일 안에 초대를 수락해 주세요.\n${link}`,
    });
  }

  private pendingNotFound(): AppException {
    return new AppException('NOT_FOUND', '답을 기다리는 초대를 찾을 수 없어요.');
  }
}

/**
 * markHandled가 "이미 대기 중이 아님"을 알리는 내부 신호. 응답 오류가 아니다.
 * 트랜잭션 안에서 던져 롤백시키고, 바깥(accept·decline)에서 받아 최신 상태로 이유를 정한다.
 * 교착 재실행(runInvitationTx의 isRetryableTxError)에 걸리지 않는 일반 오류라 다시 실행되지 않는다.
 */
class InvitationNoLongerPending extends Error {
  constructor() {
    super('초대가 이미 대기 중이 아닙니다');
  }
}

/** 수락 결과 (처음 수락·다시 수락 공통). 광고주 초대는 워크스페이스 id를 넣지 않는다 (AcceptResult 주석) */
function acceptResultOf(inv: InvitationWithRelations): AcceptResult {
  return {
    workspaceId: inv.type === 'PROJECT_CLIENT' ? null : inv.workspace.publicId,
    projectId: inv.project?.publicId ?? null,
  };
}

/** 일괄 초대 결과 종류 (counts의 키 순서) */
const BULK_OUTCOMES: BulkInviteOutcome[] = [
  'INVITED',
  'MAIL_FAILED',
  'ALREADY_MEMBER',
  'INVALID_EMAIL',
  'DUPLICATE',
  'RATE_LIMITED',
  'EMPTY',
];

/**
 * inv와 같은 대상(워크스페이스 초대면 그 워크스페이스, 광고주 초대면 그 프로젝트)·같은 종류·같은 이메일의 대기(만료 전) 초대 조건.
 * 재발송 교체(replaceOlderAfterSend), 큐에 남은 이전 초대 건너뛰기(deliverInvitationMail), 수락 때 정리(revokeSiblings)가 같이 쓴다.
 * DB 비교 규칙과 관계없이 이메일이 정확히 같은지는 부르는 쪽이 결과에서 한 번 더 본다 (파일 상단 [이메일 비교]).
 * projectId가 null이면 Prisma가 IS NULL로 비교하므로 워크스페이스 초대끼리만 고른다. inviteeUserId도 같은 방식이다.
 */
function sameRecipientWhere(
  inv: Pick<
    InvitationWithRelations,
    'workspaceId' | 'projectId' | 'type' | 'email' | 'inviteeUserId'
  >,
  now: Date,
): Prisma.InvitationWhereInput {
  return {
    workspaceId: inv.workspaceId,
    projectId: inv.projectId,
    type: inv.type,
    email: inv.email,
    // 받는 사람의 종류(이메일 초대·UID 초대)도 같아야 한다. 교체·건너뛰기가 종류를 넘으면 UID 초대가 취소되는 것으로 이메일이 드러난다
    // (resolveInvitee 주석). 교체와 건너뛰기가 같은 범위를 써야 메일을 건너뛴 이전 초대가 취소되지 않고 남는 일이 없다
    inviteeUserId: inv.inviteeUserId,
    status: 'PENDING',
    expiresAt: { gt: now },
  };
}

/** 409 ALREADY_MEMBER (이미 멤버·참여자, 또는 겹치면 안 되는 역할을 가짐). 일괄 초대는 이 코드를 건별 결과로 바꾼다 */
function alreadyMember(message: string): AppException {
  return new AppException('ALREADY_MEMBER', message);
}

/** AppException이면 오류 코드를, 아니면 null을 돌려준다 */
function errorCodeOf(e: unknown): string | null {
  if (!(e instanceof AppException)) return null;
  return (e.getResponse() as { code?: string }).code ?? null;
}

/** 재발송 간격·하루 발송 상한 때문에 거절된 오류면 기다릴 초를, 다른 오류면 null을 돌려준다 (create()가 던지는 429 참고) */
function retryAfterOf(e: unknown): number | null {
  if (errorCodeOf(e) !== 'TOO_MANY_REQUESTS') return null;
  const body = (e as AppException).getResponse() as {
    details?: { retryAfterSeconds?: number }[];
  };
  return body.details?.[0]?.retryAfterSeconds ?? null;
}
