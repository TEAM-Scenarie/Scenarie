// 초대 목록 필터·일괄 초대·재발송 간격·보낸 초대 정리 범위처럼 DB 없이 판단할 수 있는 규칙 모음.
// 서비스(invitation.service.ts, invitation-cleanup.service.ts)는 이 함수들의 결과로 쿼리를 만든다.
// 순수 함수라서 단위 테스트(invitation-rules.spec.ts)로 규칙만 따로 확인할 수 있다.
import { InvitationStatus, Prisma } from '../../generated/prisma/client';
import { canonicalEmail, isAccountEmail } from '../../core/common/utils/account-email';
import { isReservedEmailDomain } from '../../core/common/utils/reserved-email';

// ---------- 목록 상태 필터 (GET .../invitations?status=) ----------

/** 목록에서 고를 수 있는 상태. 생략하면 PENDING (기존 "대기 중 목록"과 같은 결과) */
export const INVITATION_STATUS_FILTERS = [
  'PENDING',
  'ACCEPTED',
  'DECLINED',
  'EXPIRED',
  'REVOKED',
] as const satisfies readonly InvitationStatus[];
export type InvitationStatusFilter = (typeof INVITATION_STATUS_FILTERS)[number];

/**
 * 상태 필터를 DB 조건으로 바꾼다.
 *
 * [PENDING과 EXPIRED를 만료 시각으로 나누는 이유]
 *   만료를 처리하는 배치 작업이 없어서, 7일이 지난 초대도 DB에는 PENDING으로 남아 있다.
 *   응답은 조회 시점에 EXPIRED로 바꿔 보여준다 (invitation.model.ts의 effectiveStatus).
 *   그래서 목록 필터도 같은 기준을 쓴다.
 *     PENDING = DB PENDING + 만료 전           (응답 status: PENDING)
 *     EXPIRED = DB PENDING + 만료 시각이 지남  (응답 status: EXPIRED)
 *              또는 DB EXPIRED (스키마에 예약된 값. 지금은 저장하는 곳이 없지만 나중에 배치가 생겨도 그대로 맞게)
 *   이렇게 해야 "필터로 고른 상태"와 "응답에 찍힌 상태"가 항상 같다.
 */
export function invitationStatusWhere(
  status: InvitationStatusFilter,
  now: Date,
): Prisma.InvitationWhereInput {
  switch (status) {
    case 'PENDING':
      return { status: 'PENDING', expiresAt: { gt: now } };
    case 'EXPIRED':
      return { OR: [{ status: 'PENDING', expiresAt: { lte: now } }, { status: 'EXPIRED' }] };
    default:
      return { status };
  }
}

// ---------- 쓸 수 없는 초대의 이유 (메일 링크 조회·수락·거절의 오류) ----------

/**
 * 초대를 더 이상 수락·거절할 수 없는 이유. 오류 응답의 details[0].reason에 그대로 나간다 (invitation.service.ts goneError).
 *   not_found : 링크의 토큰에 맞는 초대가 없음 (주소를 잘못 옮김, 메일 작업을 큐에 넣지 못해 지워진 초대 등)
 *   expired   : 7일이 지남 (대기 중이던 초대)
 *   accepted  : 이미 수락됨. 같은 곳·같은 이메일로 보낸 다른 초대가 이 초대보다 나중에 수락돼 이 초대가 함께 정리된 경우도 포함
 *               (그 사람에게는 같은 결과 — 이미 참여함 — 이기 때문)
 *   declined  : 거절됨
 *   revoked   : 취소됨 (직접 취소, 보낸 사람이 권한을 잃어 정리됨, 워크스페이스·프로젝트 삭제)
 *   replaced  : 같은 곳·같은 이메일로 더 나중에 보낸 대기 중 초대가 있음 → 새 초대 메일의 링크를 써야 한다
 *               (재발송으로 이 초대가 교체됐거나, 만료·취소 뒤 다시 초대받은 경우)
 */
export type InvitationGoneReason =
  'not_found' | 'expired' | 'accepted' | 'declined' | 'revoked' | 'replaced';

/** invitationGoneReason이 보는 초대 한 건 (판단에 필요한 칸만) */
export interface GoneCheckInvitation {
  id: bigint;
  status: InvitationStatus;
  expiresAt: Date;
  createdAt: Date;
  targetDeleted: boolean; // 워크스페이스(또는 광고주 초대의 프로젝트)가 삭제됨
}

/** 같은 대상·같은 종류·같은 이메일(문자열이 정확히 같음)의 다른 초대 */
export interface GoneCheckSibling {
  id: bigint;
  status: InvitationStatus;
  expiresAt: Date;
  acceptedAt: Date | null;
}

/**
 * 쓸 수 없는 초대(대기 중이 아니거나, 만료됐거나, 대상이 삭제됨)의 이유를 정한다. 쓸 수 있는 초대에는 부르지 않는다.
 *
 * [판단 순서와 이유]
 *   1) 대상 삭제 → revoked. 워크스페이스 삭제는 대기 중 초대를 취소로 바꾸고, 삭제된 곳에는 참여할 수 없으므로 상태와 관계없이 같다.
 *   2) 이 초대가 ACCEPTED·DECLINED → 그대로. 받는 사람이 직접 한 결정이 가장 정확한 이유다.
 *   3) 같은 곳의 다른 초대가 "이 초대를 만든 뒤에" 수락됨 → accepted.
 *      재발송 중에 둘 중 하나를 수락하면 나머지는 취소로 정리된다(invitation.service.ts revokeSiblings). 그 사람이 앞 메일의 링크를
 *      다시 누르면 "취소됨"이 아니라 "이미 수락함"이 맞는 안내이고, 참여 중이면 수락 API는 200으로 끝낸다.
 *      이 초대보다 먼저 끝난 수락(예전에 수락했다가 나간 뒤 다시 초대받음)은 이 초대와 관계없으므로 세지 않는다.
 *   4) 더 나중에 만든 같은 곳의 대기 중 초대가 있음 → replaced. 재발송으로 교체된 앞 링크, 만료·취소 뒤 다시 보낸 초대가 있는 경우다.
 *      어느 쪽이든 받는 사람이 할 일은 "새 메일의 링크를 쓰는 것"이라 같은 이유로 묶는다. 새 초대도 이미 끝났으면(만료·거절 등)
 *      새 링크를 안내할 수 없으므로 이 초대의 상태로 판단한다.
 *   5) 나머지: REVOKED → revoked, 대기 중이었는데 만료 시각이 지남(또는 예약된 EXPIRED) → expired.
 * id 순서는 만든 순서다 (자동 증가 기본 키. 재발송 교체 replaceOlderAfterSend와 같은 기준).
 */
export function invitationGoneReason(
  inv: GoneCheckInvitation,
  siblings: readonly GoneCheckSibling[],
  now: Date,
): InvitationGoneReason {
  if (inv.targetDeleted) return 'revoked';
  if (inv.status === 'ACCEPTED') return 'accepted';
  if (inv.status === 'DECLINED') return 'declined';
  const acceptedLater = siblings.some(
    (s) => s.status === 'ACCEPTED' && s.acceptedAt !== null && s.acceptedAt >= inv.createdAt,
  );
  if (acceptedLater) return 'accepted';
  const newerPending = siblings.some(
    (s) => s.id > inv.id && s.status === 'PENDING' && s.expiresAt > now,
  );
  if (newerPending) return 'replaced';
  return inv.status === 'REVOKED' ? 'revoked' : 'expired';
}

/**
 * 이유별 안내 문구. 프론트가 그대로 보여 줄 수 있게 "무엇을 하면 되는지"까지 적는다.
 * 메일 링크(link)와 목록(list) 경로는 replaced·not_found만 안내가 다르다 (목록에는 메일 링크가 없으므로).
 * 누가 수락·거절했는지, 초대 내용(워크스페이스 이름·이메일)은 넣지 않는다 (로그인 없이도 볼 수 있는 오류라서).
 */
export function invitationGoneMessage(reason: InvitationGoneReason, via: 'link' | 'list'): string {
  switch (reason) {
    case 'not_found':
      return via === 'link'
        ? '초대 링크가 올바르지 않아요. 받은 메일의 링크를 다시 확인해 주세요.'
        : '답을 기다리는 초대를 찾을 수 없어요.';
    case 'expired':
      return '초대 기간(7일)이 지났습니다. 초대한 분께 다시 초대를 요청해 주세요.';
    case 'accepted':
      return '이미 수락된 초대예요.';
    case 'declined':
      return '거절한 초대예요. 참여하려면 초대한 분께 다시 초대를 요청해 주세요.';
    case 'revoked':
      return '취소된 초대예요. 참여하려면 초대한 분께 다시 초대를 요청해 주세요.';
    case 'replaced':
      return via === 'link'
        ? '새 초대가 발송돼 이전 링크는 사용할 수 없어요. 새 초대 메일의 링크를 사용해 주세요.'
        : '같은 곳으로 새 초대가 와서 이 초대는 더 이상 쓸 수 없어요. 초대 목록을 새로 고친 뒤 새 초대를 수락해 주세요.';
  }
}

// ---------- 일괄 초대 ----------

/**
 * 한 번에 초대할 수 있는 이메일 수.
 * 이메일마다 초대 생성 트랜잭션(워크스페이스 행 잠금)을 차례로 실행하므로 요청 하나가 너무 오래 걸리지 않게 하고,
 * 한 요청으로 보낼 수 있는 메일 수에도 상한을 둔다. 제작사(AGENCY) 팀 한 번 온보딩에는 충분한 수다.
 * (메일 자체는 작업 큐로 넘겨 워커가 보내므로 요청 시간에 들어가지 않는다)
 */
export const BULK_INVITE_MAX = 20;

// ---------- 초대 API 요청 횟수 제한 (@Throttle) ----------
//
// 초대 API는 요청 한 번이 실제 메일 발송으로 이어지므로 기본 제한(IP당 API별 분당 120회)보다 좁힌다.
// 일괄 초대는 요청 하나에 메일이 최대 20통이라 더 좁힌다.
// IP 기준 제한은 여러 IP로 나눠 보내면 피해 갈 수 있으므로, 실제 상한은 아래 "하루 발송 상한"(DB 기준)이 맡는다.

/** 단일 초대(워크스페이스 멤버·광고주): IP당 분당 60회 */
export const INVITE_THROTTLE = { default: { limit: 60, ttl: 60_000 } };
/** 일괄 초대: IP당 분당 20회 (최대 400통. 하루 상한이 실제 발송량을 막는다) */
export const BULK_INVITE_THROTTLE = { default: { limit: 20, ttl: 60_000 } };

// ---------- 하루 발송 상한 ----------

/** 하루 발송 상한을 세는 기간 (최근 24시간, 달력 날짜가 아니라 지금부터 거꾸로 센다) */
export const INVITATION_DAILY_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * 최근 24시간 동안 만들 수 있는 초대 수. 초대 한 건 = 초대 메일 한 통이라 메일 발송량의 상한이 된다.
 *   perInviter   : 보내는 사람 한 명 기준 (모든 워크스페이스 합계). 워크스페이스를 여러 개 만들어 나눠 보내도 같이 센다.
 *   perWorkspace : 워크스페이스 하나 기준 (보낸 사람 합계). 한 워크스페이스에 계정 여러 개를 넣어 나눠 보내도 같이 센다.
 *
 * [왜 필요한가]
 *   재발송 간격(INVITATION_RESEND_INTERVAL_SECONDS)은 "같은 이메일"에만 걸리므로, 매번 다른 주소로 보내면 제한이 없다.
 *   가입·워크스페이스 생성은 누구나 할 수 있어서, 상한이 없으면 서비스의 발신 주소로 아무 주소에나 대량 메일을 보낼 수 있고
 *   (제목에 보내는 사람 이름·워크스페이스 이름이 그대로 들어간다) 발신 도메인이 차단되면 인증·알림 메일까지 막힌다.
 *   팀 온보딩(수십 명)과 재발송에는 넉넉하고, 대량 발송은 막히는 수로 정했다.
 * 초대 생성 트랜잭션(create)이 워크스페이스 행을 FOR UPDATE로 잡은 뒤 센다. 상한을 넘으면 429 TOO_MANY_REQUESTS.
 */
export const INVITATION_DAILY_LIMITS = { perInviter: 100, perWorkspace: 200 } as const;

/**
 * 하루 발송 상한 때문에 몇 초 더 기다려야 하는지. 0이면 지금 보낼 수 있다.
 * "최근 기간 안에 만든 초대 중 limit번째로 최근 것"이 있으면 이미 limit건을 채운 것이고,
 * 그 초대가 기간 밖으로 나가는 순간 한 건을 더 보낼 수 있다.
 * @param limitthRecentAt 기간 안의 초대 중 limit번째로 최근 것의 생성 시각 (limit건이 안 되면 null)
 * @param windowMs 상한을 세는 기간 (INVITATION_DAILY_WINDOW_MS)
 */
export function dailyLimitWaitSeconds(
  limitthRecentAt: Date | null,
  windowMs: number,
  now: Date,
): number {
  if (!limitthRecentAt) return 0;
  const remainingMs = limitthRecentAt.getTime() + windowMs - now.getTime();
  // 재발송 간격과 같이 올림 (0초 뒤에 다시 하라는 안내는 이상하므로)
  return remainingMs > 0 ? Math.ceil(remainingMs / 1000) : 0;
}

/** 이메일 컬럼 길이 (invitations.email VARCHAR(255)) */
const EMAIL_MAX_LENGTH = 255;

/**
 * 일괄 초대 항목 하나로 받는 문자열의 최대 길이 (이메일 주소의 최대 길이 320자).
 * 이보다 긴 값은 정규화(NFKC)·형식 검사를 하지 않고 바로 INVALID_EMAIL로 돌려준다.
 * 이메일일 수 없는 긴 값에 정규화·정규식 검사를 돌리지 않으려는 것이다 (요청 본문 크기 상한 안에서도 항목이 길 수 있다).
 */
export const BULK_EMAIL_INPUT_MAX_LENGTH = 320;

/**
 * 일괄 초대 입력을 정리한 결과. problem이 있으면 그 항목은 보내지 않는다.
 *   보낼 항목     : input·email 모두 문자열
 *   INVALID_EMAIL : input은 요청 값이 문자열이면 그대로, 문자열이 아니면(null·숫자·객체 등) null.
 *                   email은 정규화한 값. 문자열이 아니거나 너무 길어 정규화하지 않았으면 null
 *   DUPLICATE     : input·email 모두 문자열 (형식 검사를 통과한 주소만 중복으로 센다)
 *   EMPTY         : input은 요청 값 그대로(빈 문자열·공백·줄바꿈만 있는 문자열), email은 null (정규화할 주소가 없으므로)
 */
export type BulkEmailEntry =
  | { input: string; email: string; problem?: undefined }
  | { input: string | null; email: string | null; problem: 'INVALID_EMAIL' }
  | { input: string; email: string; problem: 'DUPLICATE' }
  | { input: string; email: null; problem: 'EMPTY' };

/**
 * 입력 이메일을 단일 초대와 같은 방식으로 정규화하고, 형식 오류·요청 안 중복을 표시한다.
 * 형식 오류가 하나 있어도 요청 전체를 400으로 거절하지 않고 그 이메일만 INVALID_EMAIL로 돌려준다.
 * (붙여 넣은 목록에 오타 하나가 섞였다고 나머지 팀원까지 초대가 안 되면 불편하므로)
 * 중복은 처음 나온 것만 보내고 나머지는 DUPLICATE. 대소문자·공백·전각 표기만 다른 것도 같은 주소로 본다.
 * 형식 검사는 가입과 같은 규칙이다 (isAccountEmail + 예약된 .invalid 도메인 거부, auth.schema.ts SignupDto와 같은 기준).
 * 가입할 수 없는 주소로 초대하면 받는 사람이 수락할 계정을 만들 수 없기 때문이다.
 *
 * [문자열이 아닌 항목·너무 긴 문자열도 그 항목만 INVALID_EMAIL로 보는 이유]
 *   요청 형식(BulkWorkspaceInvitationDto)은 "배열이고 1~20개"만 본다. 항목마다 문자열인지·길이를 DTO에서 검사하면
 *   null 하나, 잘못 붙여 넣은 긴 값 하나 때문에 나머지 이메일까지 요청 전체가 400이 된다. 형식이 틀린 주소를
 *   INVALID_EMAIL로 돌려주는 것과 같은 이유로 그 항목만 실패로 돌려준다.
 *   응답의 input은 받은 값을 되돌려주는 칸인데, 문자열이 아닌 값(객체 등)을 그대로 넣으면 응답 모양이 요청에 따라 달라지므로
 *   문자열만 그대로 돌려주고 나머지는 null로 둔다. 몇 번째 항목의 결과인지는 results가 요청 순서와 같아 알 수 있다.
 *
 * [빈 항목은 형식 오류가 아니라 EMPTY로 건너뛰는 이유]
 *   엑셀·구글 시트에서 이메일 열을 통째로 복사해 붙여 넣으면 빈 칸("")과 줄 끝의 캐리지 리턴(CR)만 남은 칸, 공백뿐인 칸이 섞여 들어온다.
 *   이것을 INVALID_EMAIL로 돌려주면 사용자는 "주소를 잘못 적었다"는 안내를 받고 빈 칸을 하나씩 찾아 지워야 한다.
 *   빈 칸은 보낼 생각이 없던 칸이므로 오류로 세지 않고 EMPTY로 표시해 건너뛴다. 초대를 만들지 않으므로 재발송 간격·하루 발송 상한에도
 *   들어가지 않는다. 결과에서 빼지 않고 칸을 남기는 이유는 results가 요청과 같은 순서·같은 개수라는 약속을 지키기 위해서다
 *   (프론트가 위치로 입력 칸과 결과를 맞춘다).
 *   빈 항목 판단은 앞뒤 공백을 지운 값이 비었는지로 한다. JS의 trim은 공백·탭·줄바꿈(CR·LF)·줄 바꾸지 않는 공백·전각 공백·
 *   BOM(U+FEFF)까지 지우므로 정규화(NFKC) 없이도 같은 결과다. 폭 없는 공백(U+200B) 같은 보이지 않는 글자는 공백이 아니라 남으므로, 그런 칸은 지금처럼 INVALID_EMAIL이다
 *   (보이지 않는 글자가 섞인 값은 붙여 넣기 실수일 수 있어 사용자가 확인하게 한다).
 *   요청 형식의 개수 상한(1~20개)은 빈 칸까지 센다. 요청 본문의 배열 길이로 검사하기 때문이다.
 */
export function normalizeBulkEmails(inputs: readonly unknown[]): BulkEmailEntry[] {
  const seen = new Set<string>();
  return inputs.map((raw): BulkEmailEntry => {
    if (typeof raw !== 'string') return { input: null, email: null, problem: 'INVALID_EMAIL' };
    // 길이 상한 확인보다 먼저 본다: 공백만 길게 붙여 넣은 칸도 빈 칸이다 (trim은 정규화·정규식 검사가 아니라 앞뒤만 훑는다)
    if (raw.trim() === '') return { input: raw, email: null, problem: 'EMPTY' };
    if (raw.length > BULK_EMAIL_INPUT_MAX_LENGTH) {
      return { input: raw, email: null, problem: 'INVALID_EMAIL' };
    }
    const email = canonicalEmail(raw);
    if (email.length > EMAIL_MAX_LENGTH || !isAccountEmail(email) || isReservedEmailDomain(email)) {
      return { input: raw, email, problem: 'INVALID_EMAIL' };
    }
    if (seen.has(email)) return { input: raw, email, problem: 'DUPLICATE' };
    seen.add(email);
    return { input: raw, email };
  });
}

// ---------- 재발송 간격 ----------

/**
 * 같은 워크스페이스·같은 이메일로 마지막 초대를 보낸 뒤 다시 보내려면 몇 초 더 기다려야 하는지. 0이면 지금 보낼 수 있다.
 * @param lastSentAt 이 워크스페이스에서 이 이메일로 만든 가장 최근 초대의 생성 시각 (없으면 null)
 * @param intervalSeconds INVITATION_RESEND_INTERVAL_SECONDS (0이면 제한 없음)
 */
export function resendWaitSeconds(
  lastSentAt: Date | null,
  intervalSeconds: number,
  now: Date,
): number {
  if (!lastSentAt || intervalSeconds <= 0) return 0;
  const remainingMs = lastSentAt.getTime() + intervalSeconds * 1000 - now.getTime();
  // 남은 시간이 0.2초여도 "1초 뒤"로 안내한다 (0초 뒤에 다시 하라는 안내는 이상하므로 올림)
  return remainingMs > 0 ? Math.ceil(remainingMs / 1000) : 0;
}

// ---------- 받는 사람 확인 ----------

/**
 * 이 계정이 이 초대의 받는 사람인지. 이메일 소유가 확인된(인증된) 계정이면서 이메일 문자열이 정확히 같아야 한다.
 * 내 초대 목록(listMine)·ID로 찾기(findMineById)·이미 수락한 초대 판단(isRecipient)이 모두 이 기준을 쓴다.
 * 미인증 계정을 빼는 이유: 남의 이메일로 가입만 해 두고 인증하지 않은 계정이 그 이메일로 온 초대를 보거나
 * 수락·거절하면 안 되기 때문이다 (목록에 안 보이는 초대를 ID로 직접 부르는 길도 같은 기준으로 막는다)
 */
export function isInvitationRecipient(
  user: { id: bigint; email: string; emailVerified: boolean },
  inv: { email: string; inviteeUserId: bigint | null },
): boolean {
  // UID 초대는 그 계정의 것이다. 그 사람이 이메일을 바꾸거나 탈퇴한 뒤 옛 주소로 새로 가입한 사람이 가져가면 안 된다
  return (
    user.emailVerified &&
    inv.email === user.email &&
    (inv.inviteeUserId === null || inv.inviteeUserId === user.id)
  );
}

// ---------- 보낸 사람이 초대 권한을 잃었을 때 정리할 범위 ----------

/**
 * 보낸 초대를 정리하는 이유. 활동 기록(invitation.revoked)의 payload.reason에 그대로 남는다.
 *   inviter_removed    : 보낸 사람이 워크스페이스에서 내보내짐
 *   inviter_left       : 보낸 사람이 나감 (OWNER 넘기고 나가기 포함)
 *   inviter_demoted    : 초대 권한이 없는 MEMBER로 강등됨
 *   inviter_unassigned : 보낸 사람(MEMBER)이 프로젝트 담당자에서 해제됨 → 그 프로젝트의 광고주 초대만
 *   inviter_withdrawn  : 보낸 사람이 회원 탈퇴함
 */
export type InviterRevokeReason =
  | 'inviter_removed'
  | 'inviter_left'
  | 'inviter_demoted'
  | 'inviter_unassigned'
  | 'inviter_withdrawn';

/**
 * 활동 기록 invitation.revoked의 payload.reason에 남는 모든 값.
 *   revoked            : MANAGER 이상(광고주 초대는 담당자도)이 직접 취소함 (invitation.service.ts revokeWhere)
 *   InviterRevokeReason: 보낸 사람이 초대 권한을 잃어 자동으로 정리됨 (invitation-cleanup.service.ts)
 *   InviteeRevokeReason: 받는 사람이 이메일을 바꾸거나 탈퇴해 자동으로 정리됨 (같은 파일 revokeReceivedBy)
 * [직접 취소에도 값을 넣는 이유]
 *   reason이 없으면 프론트가 "값이 없음 = 직접 취소"로 추측해야 하고, 응답에는 null로 보인다. 모든 취소 기록에 이유를 넣어
 *   프론트가 값 하나로 문구를 고르게 한다.
 * 취소 기록을 따로 남기지 않는 취소도 있다: 재발송으로 이전 초대가 교체될 때·같은 이메일의 다른 초대를 수락해 나머지가
 * 정리될 때(새 초대의 invitation.created·수락한 초대의 invitation.accepted가 그 일을 나타낸다), 워크스페이스 삭제
 * (workspace.deleted 하나로 남는다).
 */
export type InvitationRevokeReason = 'revoked' | InviterRevokeReason | InviteeRevokeReason;

/**
 * 받는 사람 쪽 변화로 나에게 온 UID 초대를 정리하는 이유 (invitation-cleanup.service.ts revokeReceivedBy).
 * UID 초대는 그 계정·그 주소에만 수락할 수 있어서(isInvitationRecipient), 이메일을 바꾸거나 탈퇴하면 쓸 곳이 없다.
 */
export type InviteeRevokeReason = 'invitee_email_changed' | 'invitee_withdrawn';

/**
 * MEMBER로 강등된 사람이 보낸 초대 중 정리할 범위.
 *   - 워크스페이스 초대: MANAGER 이상만 보낼 수 있으므로 모두 정리
 *   - 광고주 초대: 담당자(ASSIGNEE)도 보낼 수 있으므로, 지금도 담당자인 프로젝트의 초대는 남긴다
 */
export function demotedToMemberScope(
  workspaceId: bigint,
  assignedProjectIds: bigint[],
): Prisma.InvitationWhereInput {
  return {
    workspaceId,
    OR: [
      { type: 'WORKSPACE' },
      assignedProjectIds.length > 0
        ? { type: 'PROJECT_CLIENT', projectId: { notIn: assignedProjectIds } }
        : { type: 'PROJECT_CLIENT' },
    ],
  };
}
