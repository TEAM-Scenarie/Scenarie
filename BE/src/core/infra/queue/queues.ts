// 작업 큐(BullMQ) 이름과 공통 설정.
//
// [왜 큐를 쓰나?]
//   AI 이미지 생성은 수 초~수십 초가 걸린다. API 요청 안에서 기다리면 프론트가 오래 멈추고,
//   서버가 재시작되면 진행 중이던 생성이 사라진다.
//   그래서 API는 "생성 작업"만 큐(Redis)에 넣고 바로 응답하고, 워커(domains/drafts/generation.worker.ts)가 꺼내서 처리한다.
//   프론트는 버전 상태(QUEUED → GENERATING → READY/FAILED)를 다시 조회해서 진행 상황을 본다.
import { ConnectionOptions, isRedisInstance, Queue, RedisOptions, Worker } from 'bullmq';

/** AI 시안 이미지 생성 큐 */
export const GENERATION_QUEUE = 'generation';

/** 생성 큐 작업에 담는 값. 나머지 정보는 DB(generation_jobs)에 있다 */
export interface GenerationJobData {
  jobId: string; // generation_jobs.public_id
}

/**
 * 생성 작업 기본 옵션
 *   attempts 3 + 지수 백오프: 공급사 일시 장애면 5초 → 10초 뒤에 다시 시도
 *   removeOn*: 완료·실패한 작업 기록은 DB(generation_jobs)에 남으므로 Redis에서는 정리한다
 */
export const GENERATION_JOB_OPTIONS = {
  attempts: 3,
  backoff: { type: 'exponential', delay: 5_000 },
  removeOnComplete: 1000,
  removeOnFail: 1000,
} as const;

/**
 * 계정 메일(이메일 인증·비밀번호 재설정·이메일 변경 링크, 보안 알림) 발송 큐
 *
 * [요청 안에서 바로 보내지 않고 큐로 넘기는 이유]
 *   - 메일 서버가 잠깐 응답하지 않아도 API 응답(가입·재발송·비밀번호 찾기)은 실패하지 않고, 워커가 다시 시도한다.
 *   - 재발송·비밀번호 찾기는 "가입된 이메일인지"와 관계없이 큐에 넣기만 하고 바로 응답한다.
 *     가입 여부 확인·토큰 발급·발송은 워커가 하므로, 응답 내용과 걸리는 시간이 가입 여부에 따라 달라지지 않는다.
 *   - 보안 알림(비밀번호 변경, 구글 연결, 새 기기 로그인 등)은 원래 요청이 끝난 뒤에 넣기만 하고 결과를 기다리지 않는다.
 *     알림 메일 때문에 비밀번호 변경 같은 원래 요청이 실패하거나 느려지면 안 되기 때문이다.
 *   워커: domains/auth/auth-mail.worker.ts
 */
export const AUTH_MAIL_QUEUE = 'auth-mail';

/** 보안 알림 종류. 문구는 domains/auth/security-notice.ts */
export type SecurityNoticeKind =
  | 'PASSWORD_CHANGED' // 비밀번호 변경 (PATCH /me/password)
  | 'PASSWORD_RESET' // 메일 링크로 비밀번호 재설정
  | 'PASSWORD_SET' // 비밀번호가 없던 소셜 전용 계정에 비밀번호 설정
  | 'PROVIDER_LINKED' // 구글 계정 연결 (로그인 중 직접 연결, 또는 같은 인증 이메일로 자동 연결)
  | 'PROVIDER_UNLINKED' // 구글 계정 연결 해제
  | 'NEW_DEVICE_LOGIN' // 최근에 쓰지 않던 기기(브라우저·OS)에서 로그인
  | 'EMAIL_CHANGED'; // 이메일 주소 변경 (이전 주소로 보낸다)

/**
 * 계정 메일 작업에 담는 값. 토큰은 담지 않는다 (워커가 보내기 직전에 발급한다).
 * 그래서 Redis에는 1회용 링크가 남지 않는다.
 *   VERIFY_EMAIL·RESET_PASSWORD : 받는 사람 이메일만. 가입·상태 확인은 워커가 한다
 *   CHANGE_EMAIL                : 이메일 변경 확인 링크를 새 주소로 보낸다
 *   SECURITY_NOTICE             : 계정 주인에게 보내는 보안 알림. 받는 주소는 워커가 사용자 기준으로 정한다
 *                                 (EMAIL_CHANGED만 바뀌기 전 주소를 previousEmail로 담는다)
 */
export type AuthMailJobData =
  | {
      kind: 'VERIFY_EMAIL' | 'RESET_PASSWORD';
      email: string; // 소문자로 정규화된 값 (auth.schema.ts)
      locked?: true; // RESET_PASSWORD만: 로그인 5번 실패로 잠겨 서버가 스스로 보내는 재설정 메일 (문구가 다르다)
    }
  | {
      kind: 'CHANGE_EMAIL';
      userId: string; // users.public_id
      newEmail: string; // 소문자로 정규화된 새 주소
      // 요청할 때의 tokenVersion과 요청한 세션(refresh family). 발송할 때 그 사이 비밀번호 변경·재설정이나
      // 그 세션 로그아웃이 있었으면 보내지 않는다 (auth.service.ts의 deliverChangeEmail).
      ver: number;
      sid: string;
      // 요청할 때 올린 이메일 변경 세대 번호(users.email_change_seq). 발송할 때 값이 달라졌으면(새 요청, 또는 어느 기기의
      // 로그아웃 같은 취소) 보내지 않는다 (deliverChangeEmail)
      seq: number;
    }
  | {
      kind: 'SECURITY_NOTICE';
      notice: SecurityNoticeKind;
      userId: string; // users.public_id
      occurredAt: string; // ISO 8601. 메일이 재시도로 늦게 가도 실제 일어난 시각을 적는다
      device?: string; // "Chrome · Windows" 같은 기기 요약 (domains/auth/user-agent.ts)
      ip?: string;
      previousEmail?: string; // EMAIL_CHANGED: 알림을 받을 이전 주소
    };

/**
 * 계정 메일 작업 기본 옵션
 *   attempts 5 + 지수 백오프: 메일 서버 일시 장애면 3초 → 6초 → 12초 → 24초 뒤에 다시 시도
 *   removeOn*: true → 끝난 작업은 바로 지운다. 작업에 이메일 주소가 들어 있어 Redis에 남겨 두지 않는다.
 *              (최종 실패는 워커가 로그로 남긴다)
 */
export const AUTH_MAIL_JOB_OPTIONS = {
  attempts: 5,
  backoff: { type: 'exponential', delay: 3_000 },
  removeOnComplete: true,
  removeOnFail: true,
} as const;

/**
 * 초대 메일(워크스페이스 멤버 초대·광고주 초대·일괄 초대·같은 이메일 재발송) 발송 큐
 *
 * [요청 안에서 바로 보내지 않고 큐로 넘기는 이유]  계정 메일과 같다.
 *   요청 안에서 보내면 메일 서버가 느리거나 응답하지 않을 때 초대 요청이 그만큼 멈추고(일괄 초대는 몇 분까지),
 *   한 번 실패한 메일은 다시 보내지 않았다. 지금은 초대 생성 트랜잭션이 커밋된 뒤 작업을 넣기만 하고 바로 응답하며,
 *   메일 서버가 잠깐 안 돼도 워커가 다시 시도한다.
 * [초대 하나에 작업 하나]
 *   작업 ID를 "invitation-<초대 public_id>"로 정해, 같은 초대의 작업이 두 번 들어가지 않게 한다.
 *   (BullMQ는 작업 ID에 ':'을 쓸 수 없어 '-'로 잇는다)
 *   워커: domains/invitations/invitation-mail.worker.ts (처리는 invitation.service.ts의 deliverInvitationMail)
 */
export const INVITATION_MAIL_QUEUE = 'invitation-mail';

/**
 * 초대 메일 작업에 담는 값. 초대의 공개 ID만 담는다.
 *   - 링크 토큰은 담지 않는다. 워커가 보내기 직전에 새로 만들고 해시만 DB에 저장한다 (계정 메일과 같은 이유:
 *     Redis에 수락 링크가 남지 않게). 그래서 다시 시도할 때마다 토큰이 새로 만들어지고 앞 시도의 링크는 무효가 된다.
 *   - 받는 사람 이메일·워크스페이스 이름 같은 값도 담지 않는다. 워커가 보낼 때 초대 행에서 읽으므로,
 *     그 사이 초대가 취소·교체·수락되었으면 보내지 않고, 문구도 그때의 이름으로 만든다.
 */
export interface InvitationMailJobData {
  invitationId: string; // invitations.public_id
}

/**
 * 초대 메일 작업 기본 옵션 (시스템 알림과 같이 오래 다시 시도한다: 아래 SYSTEM_NOTICE_JOB_OPTIONS)
 *   attempts 10 + 지수 백오프: 30초 → 1분 → 2분 → … → 약 2시간, 합쳐서 약 4시간 동안 다시 시도한다.
 *   [계정 메일보다 오래 시도하는 이유]
 *     계정 메일은 요청한 본인이 메일이 안 오면 바로 다시 요청한다. 초대는 보낸 사람이 응답(201)을 받고 끝나서
 *     메일이 가지 않았다는 것을 알 수 없고, 받는 사람은 초대가 있는지조차 모른다. 그래서 메일 서버가 1~2분 멈춘 동안
 *     마지막 시도까지 실패하면 그 초대는 아무도 모르게 쓸모없어진다.
 *   [오래 시도해도 되는 이유]
 *     워커가 보내기 직전마다 초대를 잠그고 아직 쓸 수 있는지(대기 중·만료 전·취소 안 됨) 다시 보고, 그때 새 링크를 만든다.
 *     그 사이 취소·재초대·수락된 초대는 보내지 않고, 늦게 가더라도 그 메일의 링크만 동작한다 (invitation.service.ts deliverInvitationMail).
 *   removeOn*: true → 끝난 작업은 바로 지운다. 작업에 비밀 값은 없지만(공개 ID뿐) Redis에 끝난 작업을 쌓아 두지 않는다
 *              (최종 실패는 워커가 로그로 남긴다)
 */
export const INVITATION_MAIL_JOB_OPTIONS = {
  attempts: 10,
  backoff: { type: 'exponential', delay: 30_000 },
  removeOnComplete: true,
  removeOnFail: true,
} as const;

/** 초대 메일 작업 ID (위 INVITATION_MAIL_QUEUE의 [초대 하나에 작업 하나]) */
export const invitationMailJobId = (invitationPublicId: string): string =>
  `invitation-${invitationPublicId}`;

/**
 * 시스템이 보내는 알림(납품 알림·시안 검토 요청 알림) 작업 기본 옵션
 *
 * [계정 메일보다 오래 다시 시도하는 이유]
 *   계정 메일(인증·재설정)은 받지 못하면 사용자가 다시 요청할 수 있어 짧게(약 45초) 다시 시도해도 된다.
 *   이 알림들은 다시 만들어지지 않는다. 보낼지 정하는 표시(deliveries.reminder_count,
 *   자동 수령 확정, 검토 요청 IN_REVIEW)가 작업을 넣을 때 이미 커밋되어, 주기 점검이나 다음 요청이 같은 알림을 다시 넣지 않는다.
 *   그래서 메일 서버가 1~2분만 멈춰도 마지막 시도까지 실패하면 그 알림은 영영 가지 않는다.
 *   30초부터 두 배씩 10번 시도한다: 30초 → 1분 → 2분 → … → 약 2시간, 합쳐서 약 4시간 동안 다시 시도한다.
 *   (메일 1통의 대기 시간은 core/infra/mail/mail.service.ts의 SMTP_TIMEOUTS로 짧게 묶여 있어 워커를 오래 붙잡지 않는다)
 *   보내기 직전에 워커가 지금 상태를 다시 확인하고 문구도 그때 만들므로, 늦게 가더라도 지난 상태를 알리지는 않는다.
 * removeOn*: true → 계정 메일과 같은 이유로 끝난 작업은 바로 지운다 (최종 실패는 워커가 로그로 남긴다)
 */
const SYSTEM_NOTICE_JOB_OPTIONS = {
  attempts: 10,
  backoff: { type: 'exponential', delay: 30_000 },
  removeOnComplete: true,
  removeOnFail: true,
} as const;

/**
 * 납품 알림 메일 큐: 납품 알림(광고주), 광고주의 수령 확인·수정 요청 알림(회차를 만든 제작자),
 * 수령 확인 리마인더(광고주), 자동 수령 확정 안내(광고주·회차를 만든 제작자)
 *
 * [큐로 보내는 이유]  사용량 알림과 같다.
 *   메일 서버가 느리거나 잠깐 안 돼도 API 응답은 상태가 저장되는 대로 나가고, 워커가 다시 시도한다.
 *   (요청 안에서 받는 사람마다 메일을 보내면 메일 서버가 응답하지 않을 때 응답이 몇 분씩 늦어지고, 그 사이 다시 보낸 요청은
 *    이미 처리된 상태를 보고 409로 실패한다. 한 번 실패한 메일은 다시 보내지도 않는다)
 * [작업은 알림 대기열(notice_outbox)을 거쳐 커밋 뒤에 들어간다]  (notice-outbox.service.ts)
 *   상태를 바꾸는 쪽(납품·광고주의 결정 요청, 주기 점검 domains/deliveries/delivery-reminder-sweeper.ts)이
 *   DB에 상태(SENT·ACCEPTED·REVISION_REQUESTED, reminder_count, 자동 확정)를 조건부로 기록하는 트랜잭션 안에서
 *   받는 사람마다 알림 대기열 행을 함께 쓰고, 커밋된 뒤에 그 행을 큐에 넣는다.
 * [한 번만 보내기]
 *   어느 단계를 보낼지는 DB의 조건부 갱신이 정하고(서버가 여러 대이거나 점검이 겹쳐도 한 곳만 성공), 그 트랜잭션만 대기열 행을 남긴다.
 *   작업 ID는 대기열 행의 ID라 같은 행이 큐에 두 번 들어가지 않는다 (점검이 다시 넣어도 BullMQ가 합친다).
 *   보내기 직전에 회차가 아직 그 상태인지(리마인더면 아직 SENT이고 그 단계가 최신인지) 다시 확인하고,
 *   메일 문구(제목·광고주가 쓴 내용)도 그때의 회차 행으로 만든다.
 *   워커: domains/deliveries/delivery-notice.worker.ts
 */
export const DELIVERY_NOTICE_QUEUE = 'delivery-notice';

/**
 * 알림 대기열(notice_outbox)을 거쳐 들어간 작업에 붙는 값 (notice-outbox.service.ts).
 * 워커는 이 행이 아직 남아 있을 때만 보내고, 끝나면 지운다. 같은 알림이 다시 들어와도(점검이 다시 넣음) 한 번만 보낸다.
 */
export interface OutboxJobRef {
  outboxId: string; // notice_outbox.public_id. 대기열을 거쳐 넣는 모든 작업에 붙는다 (notice-outbox.service.ts add)
}

/**
 * 납품 알림 작업에 담는 값. 이메일 주소는 담지 않는다 (워커가 보내기 직전에 사용자로 찾는다).
 * 광고주가 쓴 내용(수정 요청 사유 등)도 담지 않는다: 워커가 보낼 때 회차 행(decision_note)에서 읽는다.
 */
export type DeliveryNoticeJobData =
  | {
      kind: 'SENT'; // 납품 알림 (광고주). 자동 수령 확정 기한도 함께 알린다
      deliveryId: string; // deliveries.public_id
      userId: string; // 받는 광고주 users.public_id
    }
  | {
      kind: 'DECIDED'; // 광고주가 수령 확인·수정 요청을 함 (회차를 만든 제작자). 어느 쪽인지는 워커가 회차 상태로 정한다
      deliveryId: string;
      userId: string; // 받는 제작자 users.public_id
    }
  | {
      kind: 'REMINDER'; // 수령 확인 리마인더 (광고주)
      deliveryId: string; // deliveries.public_id
      userId: string; // 받는 광고주 users.public_id
      stage: number; // 몇 번째 리마인더인지 (1부터, deliveries.reminder_count와 같은 값)
    }
  | {
      kind: 'AUTO_ACCEPTED'; // 응답이 없어 기한이 지나 자동으로 수령 확정됨
      deliveryId: string;
      userId: string;
      audience: 'CLIENT' | 'TEAM'; // 광고주 / 회차를 만든 제작자 (문구가 다르다)
    };

/** 납품 알림 작업 기본 옵션 (SYSTEM_NOTICE_JOB_OPTIONS 참고) */
export const DELIVERY_NOTICE_JOB_OPTIONS = SYSTEM_NOTICE_JOB_OPTIONS;

/**
 * 시안 검토 요청 알림 메일 큐 (제작자가 검토를 요청하면 그 프로젝트의 광고주에게)
 *
 * [큐로 보내는 이유]
 *   검토 요청을 커밋한 뒤 요청 안에서 바로 보내고 실패하면 로그만 남기면, 같은 버전에 검토 요청을 다시 보내도
 *   이미 IN_REVIEW라 409로 거절되므로, 메일 서버가 한 번 잠깐 안 되면 광고주는 검토 요청을 영영 알지 못한다.
 *   그래서 납품 알림과 같이 검토 요청 트랜잭션에서 알림 대기열(notice_outbox) 행을 함께 쓰고, 커밋 뒤에 큐로 넘겨 워커가 다시 시도한다.
 *   보내기 직전에 그 버전이 아직 검토 중인지·받는 사람이 아직 그 프로젝트의 광고주인지 다시 확인하고, 문구도 그때의 제목으로 만든다.
 *   워커: domains/drafts/draft-review-notice.worker.ts (처리는 draft-review.service.ts deliverNotice)
 */
export const DRAFT_REVIEW_NOTICE_QUEUE = 'draft-review-notice';

/**
 * 시안 검토 알림 작업에 담는 값. 이메일 주소·제목은 담지 않는다 (워커가 보내기 직전에 DB에서 읽는다)
 *   REVIEW_REQUESTED : 제작자 팀이 검토를 요청함
 *   APPROVAL_REVOKED : MANAGER가 광고주의 승인을 취소해 그 버전이 다시 검토 중이 됨 (draft-review.service.ts unapprove)
 */
export interface DraftReviewNoticeJobData {
  kind: 'REVIEW_REQUESTED' | 'APPROVAL_REVOKED';
  versionId: string; // draft_versions.public_id
  userId: string; // 받는 광고주 users.public_id
}

/**
 * 검토 요청 알림 작업 기본 옵션 (SYSTEM_NOTICE_JOB_OPTIONS 참고)
 * 납품 알림과 같은 이유로 오래 다시 시도한다: 검토 요청은 다시 보낼 수 없어(409) 이 알림이 다시 만들어지지 않는다.
 */
export const DRAFT_REVIEW_NOTICE_JOB_OPTIONS = SYSTEM_NOTICE_JOB_OPTIONS;

/**
 * 요금제·결제 안내 메일 큐 (작업실 대표에게): 라이선스가 끝나 감·끝남, 정기결제 사전 고지(7일 전), 결제됨(영수증)·결제 실패·
 * 구독 만료·해지 예약·해지됨. 규칙과 문구는 domains/billing/billing-notice.rules.ts, 처리는 billing-notice.service.ts.
 * [큐로 보내는 이유]  납품 알림과 같다. 안내를 보낼지는 billing_notices UNIQUE가 한 번만 정하고, 그 트랜잭션에서
 *   알림 대기열(notice_outbox) 행을 함께 써서 커밋 뒤에 큐로 넘긴다. 메일 서버가 잠깐 안 돼도 워커가 다시 시도한다.
 *   워커: domains/billing/billing-notice.worker.ts
 */
export const BILLING_NOTICE_QUEUE = 'billing-notice';

/**
 * 요금제·결제 안내 작업에 담는 값 (알림 대기열 행에 JSON으로 남으므로 문자열·숫자만). 이메일 주소는 담지 않는다:
 * 워커가 보내기 직전에 받는 사람(요금제를 가진 계정)이 정상 계정인지 보고 주소를 읽는다. 금액·날짜는 안내를 정한 순간의 값이다.
 */
export interface BillingNoticeJobData {
  kind: string; // billing-notice.rules.ts NoticeKind
  userId: string; // 받는 계정 users.public_id (요금제를 가진 사람)
  edition?: string; // 라이선스 안내: 판 (PRO·MAX·ENTERPRISE)
  endsAt?: string; // 라이선스가 끝나는(끝난) 시각, 해지 예약이면 구독이 끝나는 시각
  amountKrw?: number; // 결제 안내: 금액
  chargeAt?: string; // 정기결제 사전 고지: 결제할 시각
  periodStart?: string; // 결제됨: 이 결제로 쓰는 기간
  periodEnd?: string;
  nextRetryAt?: string; // 결제 실패: 다음에 다시 결제하는 시각 (없으면 다시 시도 없음)
  reason?: string; // 결제 실패: 카드사가 알려 준 이유
  receiptUrl?: string; // 결제됨: 결제사 영수증 주소
  card?: string; // 정기결제 사전 고지: '신한 ····1234'
}

/** 요금제·결제 안내 작업 기본 옵션 (SYSTEM_NOTICE_JOB_OPTIONS 참고: 다시 만들어지지 않는 안내라 오래 다시 시도한다) */
export const BILLING_NOTICE_JOB_OPTIONS = SYSTEM_NOTICE_JOB_OPTIONS;

/**
 * 새 오류 알림 메일 큐: 처음 보는 오류(새 fingerprint)가 기록되면 운영자 주소(ERROR_ALERT_EMAIL)로 한 통 보낸다.
 * [큐로 보내는 이유]  오류를 기록하는 곳은 서버 오류 응답(전역 오류 필터)과 화면 오류 수집 API다.
 *   메일 서버가 느려도 오류 응답·수집 응답이 늦어지면 안 되고, 잠깐 안 되면 워커가 다시 시도한다.
 * [작업 ID = "error-<fingerprint>"]  같은 오류가 동시에 여러 번 처음으로 보여도(서버 여러 대) 메일은 한 통만 간다.
 *   워커: domains/error-reports/error-alert.worker.ts
 */
export const ERROR_ALERT_QUEUE = 'error-alert';

/** 새 오류 알림 작업에 담는 값. 이미 가린(error-scrub.ts) 값만 담는다 */
export interface ErrorAlertJobData {
  fingerprint: string;
  source: string; // 'web' | 'server'
  message: string;
  url: string | null;
}

/** 새 오류 알림 작업 옵션: 계정 메일과 같다 (운영자 알림이라 길게 다시 시도할 만큼 급하지 않다) */
export const ERROR_ALERT_JOB_OPTIONS = AUTH_MAIL_JOB_OPTIONS;

/** "redis://:비밀번호@호스트:포트/DB번호" → Redis 접속 주소 (재시도·대기 방식은 아래 queueConnection·QueueWorker가 정한다) */
function redisConnection(url: string): RedisOptions {
  const u = new URL(url);
  return {
    host: u.hostname,
    port: Number(u.port || 6379),
    password: u.password ? decodeURIComponent(u.password) : undefined,
    username: u.username ? decodeURIComponent(u.username) : undefined,
    db: u.pathname.length > 1 ? Number(u.pathname.slice(1)) : 0,
  };
}

/**
 * 큐(작업을 넣는 쪽: queue.add·getJob)의 Redis 연결 옵션. infra.module.ts가 모든 큐에 쓴다.
 *
 * [Redis가 내려가 있으면 기다리지 않고 바로 실패한다]
 *   ioredis는 기본으로 연결이 끊긴 동안 받은 명령을 모아 두었다가(offline queue) 다시 연결되면 보낸다.
 *   maxRetriesPerRequest가 null이면 그 명령은 오류 없이 다시 연결될 때까지 기다린다.
 *   API 요청 안에서 작업을 넣는 곳은 실패를 받아 처리하도록 되어 있는데(예: draft.service.ts enqueue →
 *   버전 FAILED·QUEUE_UNAVAILABLE·예약 반환), 오류가 오지 않으면 그 처리에 닿지 못하고 요청이 응답 없이 멈춘다.
 *   그래서 큐 연결은
 *     enableOfflineQueue: false  연결이 없을 때 받은 명령은 모아 두지 않고 바로 오류로 돌려준다
 *     maxRetriesPerRequest: 1    보낸 직후 연결이 끊긴 명령도 재연결을 한 번 실패하면 오류로 돌려준다
 *   로 둔다. 연결 자체는 ioredis가 계속 다시 시도하므로 Redis가 돌아오면 그다음 요청부터 다시 넣을 수 있다.
 *   단, 서버가 시작할 때부터 Redis에 한 번도 연결하지 못했다면 BullMQ가 첫 연결을 기다린 뒤에 명령을 보내므로
 *   이 설정만으로는 요청이 멈춘다. 그 경우는 아래 FailFastQueue가 막는다.
 * 워커는 이 설정을 그대로 쓰면 안 된다 (QueueWorker).
 */
export function queueConnection(url: string): RedisOptions {
  return { ...redisConnection(url), enableOfflineQueue: false, maxRetriesPerRequest: 1 };
}

/** 서버 시작 직후 첫 연결을 기다려 주는 최대 시간. Redis가 정상이면 이 안에 연결되어 시작 직후의 요청도 실패하지 않는다 */
const FIRST_CONNECT_WAIT_MS = 1_000;

/**
 * 첫 연결 전에도 오래 기다리지 않는 큐 (infra.module.ts에서 BullModule.queueClass로 지정).
 *
 * [왜 따로 두나?]
 *   Redis가 내려간 채 서버가 시작되면 BullMQ는 add·getJob을 첫 연결이 될 때까지 붙들어 둔다 (queueConnection 주석).
 *   그러면 API 요청이 QUEUE_UNAVAILABLE 등의 실패 처리에 닿지 못하고 응답 없이 멈춘다. 사용자가 기다리다 다시 보내면
 *   Redis가 돌아올 때 멈춰 있던 요청까지 함께 처리될 수도 있다. 그래서 잠시만 기다리고 실패시킨다.
 *   BullMQ의 skipWaitingForReady는 쓰지 않는다: 초기화 중 버전 확인이 실패한 채로 굳어 Redis가 돌아와도 큐가 살아나지 않는다.
 *   큐 생성 때 BullMQ가 하는 내부 초기화는 그대로 두고, 이 프로젝트가 직접 부르는 메서드만 감싼다.
 */
export class FailFastQueue extends Queue {
  override async add(...args: Parameters<Queue['add']>): ReturnType<Queue['add']> {
    await this.firstConnection();
    return super.add(...args);
  }

  override async addBulk(...args: Parameters<Queue['addBulk']>): ReturnType<Queue['addBulk']> {
    await this.firstConnection();
    return super.addBulk(...args);
  }

  override async getJob(...args: Parameters<Queue['getJob']>): ReturnType<Queue['getJob']> {
    await this.firstConnection();
    return super.getJob(...args);
  }

  private async firstConnection(): Promise<void> {
    if (this.connection.status !== 'initializing') return;
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        this.waitUntilReady(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error('Redis에 아직 연결하지 못했습니다.')),
            FIRST_CONNECT_WAIT_MS,
          );
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
}

/**
 * 워커(작업을 꺼내 처리하는 쪽)의 연결 옵션으로 바꾼다.
 *   enableOfflineQueue: true    Redis가 잠깐 끊겨도 작업 완료·실패 기록 같은 명령을 모아 두었다가 다시 연결되면 보낸다
 *   maxRetriesPerRequest: null  그 명령이 재시도 횟수 때문에 중간에 실패하지 않게 한다 (BullMQ 권장 설정)
 * 큐 연결처럼 바로 실패하게 두면, BullMQ 워커는 그 오류("enableOfflineQueue options is false")를 연결 오류로 보지 않아
 * 잠시 뒤 다시 시도하지 않고 오류로 끝낸다. 예를 들어 처리를 마친 작업의 완료 기록이 실패해, 멈춘 작업으로 판정된 뒤
 * 같은 작업이 다시 실행된다.
 * (작업을 기다리는 대기 연결에는 BullMQ가 스스로 maxRetriesPerRequest: null을 넣지만, 완료 기록 등에 쓰는 연결에는 넣지 않는다)
 */
function workerConnection(connection: ConnectionOptions): ConnectionOptions {
  // 이미 만든 Redis 객체를 넘긴 경우는 옵션을 바꿀 수 없다 (이 프로젝트는 쓰지 않는다)
  if (isRedisInstance(connection)) return connection;
  return { ...connection, enableOfflineQueue: true, maxRetriesPerRequest: null };
}

/**
 * @nestjs/bullmq가 @Processor 워커를 만들 때 쓰는 Worker 클래스 (infra.module.ts에서 BullModule.workerClass로 지정).
 *
 * [왜 따로 두나?]
 *   @nestjs/bullmq는 워커를 만들 때 같은 이름 큐의 연결 옵션을 그대로 넘긴다. 큐 연결은 바로 실패하도록 두었으므로
 *   (queueConnection) 워커에 넘어오는 옵션만 워커용(workerConnection)으로 바꿔 BullMQ Worker를 만든다.
 */
export class QueueWorker extends Worker {
  constructor(...[name, processor, opts, connectionClass]: ConstructorParameters<typeof Worker>) {
    super(
      name,
      processor,
      opts && { ...opts, connection: workerConnection(opts.connection) },
      connectionClass,
    );
  }
}
