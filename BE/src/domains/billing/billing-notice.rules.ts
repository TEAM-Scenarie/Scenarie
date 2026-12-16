// 요금제·결제 안내(라이선스가 끝나 감, 정기결제 사전 고지, 결제됨·실패, 구독 만료·해지)의 규칙과 메일 문구.
// DB·Nest와 관계없는 순수 함수만 둔다 (단위 테스트: billing-notice.rules.spec.ts). 보내는 일은 billing-notice.service.ts.
//
// [누구에게]  메일·앱 안 알림 = 요금제를 가진 계정 주인 한 사람. 요금제·결제는 계정 단위라(그 계정이 대표인 작업실 전부에 적용)
//   작업실의 관리자·팀원·광고주는 받지 않는다.
//
// [언제]  두 갈래.
//   날짜가 다가와서 보내는 것 (점검이 10분마다 본다, sweep):
//     키·운영자 라이선스  끝나기 7일 전·1일 전, 끝남 (구독으로 생긴 라이선스는 구독 안내가 대신한다)
//     구독 갱신   결제 7일 전 '정기결제 사전 고지' (금액·날짜·카드)
//   일이 일어나서 보내는 것 (그 일을 쓰는 트랜잭션 안에서, billing.service.ts):
//     결제됨(영수증 주소) · 갱신 결제 실패(다음 다시 시도 날, 카드 바꾸기 주소) · 다시 시도를 모두 실패해 만료 ·
//     해지 예약 확인 · 해지됨(기간 끝에 끝남, 결제가 밀린 중 해지)
//   점검이 늦게 돌아 여러 창이 한꺼번에 지났으면 가장 가까운 것 하나만 보낸다 (3일 전을 놓쳤으면 1일 전만): 같은 내용을 연달아 보내지 않게.
//
// [한 번만]  (계정, 종류, ref) UNIQUE (schema.prisma BillingNotice). ref는 '무엇에 대한' 안내인지:
//   라이선스 안내 = 끝나는 시각 → 연장해 끝이 바뀌면 새 안내가 된다 (연장한 라이선스도 끝날 때 다시 알린다)
//   결제 안내 = 청구서 id, 갱신 예고·해지 예약 = 구독 id + 기간 끝, 만료 = 구독 id + 밀리기 시작한 시각, 해지됨 = 구독 id + 해지 시각
//   그래서 점검이 10분마다 같은 판단을 다시 해도, 서버가 다시 켜져도, 서버가 여러 대여도 한 번만 나간다.
//   해지 예약 → 해지 취소 → 같은 기간에 다시 해지 예약은 ref가 같아 두 번째 확인은 가지 않는다 (화면에 바로 보이는 일이라 받아들인다).
//
// [끌 수 있는 메일]  라이선스 날짜 안내만 '알림 메일 > 요금제 안내'(preferences emailPlanReminders)로 끌 수 있다.
//   정기결제 사전 고지·결제됨(영수증)·결제 실패·만료·해지 메일은 끌 수 없다: 돈이 나가거나 나가지 않은 사실과 그 증빙이라
//   (주문 취소·환불 메일과 같은 원칙, users/preferences.ts) 받는 사람이 놓치면 안 된다. 앱 안 알림은 늘 남는다.
//   [법 검토 필요] 정기결제 사전 고지(정기결제 갱신 전 고지)는 전자상거래법·표시광고 관련 지침의 요구로 알려져 있어 넣었다.
//   기간(7일)·문구·전달 수단(메일)이 법적 요건에 맞는지는 출시 전에 법무 검토를 받는다 (API 문서 '요금제·결제 안내').
import { formatKstDateTime } from '../deliveries/delivery-reminder';
import { DAY_MS } from './billing.rules';

export const NOTICE_KINDS = [
  'license_ending_7',
  'license_ending_1',
  'license_ended',
  'renewal_upcoming',
  'payment_succeeded',
  'payment_failed',
  'subscription_expired',
  'cancel_scheduled',
  'subscription_canceled',
] as const;
export type NoticeKind = (typeof NOTICE_KINDS)[number];

/** 설정에서 끌 수 있는 안내 메일 (파일 상단 [끌 수 있는 메일]) */
export const OPTIONAL_EMAIL_KINDS: readonly NoticeKind[] = [
  'license_ending_7',
  'license_ending_1',
  'license_ended',
];

/** 정기결제 사전 고지를 보내는 때: 결제(기간 끝) 이만큼 전부터 */
export const RENEWAL_NOTICE_MS = 7 * DAY_MS;
/**
 * '끝났어요'를 보내는 기한: 끝난 뒤 이만큼 안에 점검이 보면 보낸다.
 * 서버가 며칠 꺼져 있었어도 알리되, 이 기능을 처음 켠 날 오래전에 끝난 라이선스까지 모두 알리지 않게 묶는다.
 */
export const ENDED_NOTICE_MS = 3 * DAY_MS;
/** 점검이 라이선스를 보는 범위: 끝이 [지금 - ENDED_NOTICE_MS, 지금 + 가장 이른 창(7일)] 안인 것 */
export const LICENSE_LOOKAHEAD_MS = 7 * DAY_MS;

/** 끝나기 전 안내 창 (일). 가까운 것부터 */
const ENDING_DAYS = [1, 7] as const;

/** 라이선스 출처 (schema.prisma LicenseSource) */
export type LicenseSourceName = 'KEY' | 'ADMIN' | 'SUBSCRIPTION';

export interface LicenseNow {
  edition: string; // PRO · MAX · ENTERPRISE
  source: LicenseSourceName; // 지금(또는 마지막) 라이선스 줄의 출처
  endsAt: Date; // 끝나는(끝난) 시각
  active: boolean;
  revoked: boolean; // 운영자가 끝냄 (끝남 안내를 보내지 않는다: 운영자가 따로 연락한 일이다)
}

/**
 * 지금 보낼 라이선스 안내 (없으면 null). 파일 상단 [언제]의 키·운영자 라이선스.
 * ref = 끝나는 시각(ISO): 연장해 끝이 바뀌면 다른 안내가 된다.
 */
export function licenseNotice(l: LicenseNow, now: Date): { kind: NoticeKind; ref: string } | null {
  if (l.source === 'SUBSCRIPTION') return null; // 구독 안내(갱신 예고·만료·해지)가 대신한다
  const ref = l.endsAt.toISOString();
  const left = l.endsAt.getTime() - now.getTime();
  if (l.active) {
    if (left <= 0) return null;
    const day = ENDING_DAYS.find((d) => left <= d * DAY_MS);
    if (day === undefined) return null;
    return { kind: `license_ending_${day}` as NoticeKind, ref };
  }
  if (l.revoked || -left > ENDED_NOTICE_MS || left > 0) return null;
  return { kind: 'license_ended', ref };
}

/** 정기결제 사전 고지를 보낼 때인지 (ACTIVE이고 해지 예약이 없고, 기간 끝이 7일 안). ref = 구독 id + 기간 끝 */
export function renewalNotice(
  s: {
    publicId: string;
    status: string;
    cancelAtPeriodEnd: boolean;
    currentPeriodEnd: Date | null;
  },
  now: Date,
): { kind: NoticeKind; ref: string } | null {
  if (s.status !== 'ACTIVE' || s.cancelAtPeriodEnd || !s.currentPeriodEnd) return null;
  const left = s.currentPeriodEnd.getTime() - now.getTime();
  if (left <= 0 || left > RENEWAL_NOTICE_MS) return null;
  return { kind: 'renewal_upcoming', ref: `${s.publicId}:${s.currentPeriodEnd.toISOString()}` };
}

// ---------- 메일 문구 ----------

export interface NoticeMailInput {
  kind: string;
  link: string; // 내 설정 > 요금제와 결제 화면
  edition?: string;
  endsAt?: string;
  amountKrw?: number;
  chargeAt?: string;
  periodStart?: string;
  periodEnd?: string;
  nextRetryAt?: string;
  reason?: string;
  receiptUrl?: string;
  card?: string;
}

const EDITION_NAME: Record<string, string> = { PRO: 'PRO', MAX: 'MAX', ENTERPRISE: 'ENTERPRISE' };
const won = (n: number | undefined) => `${(n ?? 0).toLocaleString('ko-KR')}원`;
const at = (iso: string | undefined) =>
  iso ? `${formatKstDateTime(new Date(iso))}(한국 시간)` : '';
/** 남은 날 (올림). 1일 전 안내가 23시간 남았을 때 '0일'로 읽히지 않게 */
const daysLeft = (iso: string | undefined, now: Date) =>
  iso ? Math.max(1, Math.ceil((new Date(iso).getTime() - now.getTime()) / DAY_MS)) : 1;

/**
 * 안내 메일 제목·본문 (해요체, 일반 텍스트: 다른 알림 메일과 같다).
 * [약속하지 않는 것]  판이 무엇을 더 주는지(기능)는 적지 않는다. 라이선스가 끝나면 '무료로 돌아간다'는 사실과 이어 쓰는 길만 적는다.
 * 모르는 종류는 null (워커가 보내지 않는다: 코드에서 종류를 없앴는데 대기열에 남은 행).
 */
export function buildNoticeMail(
  p: NoticeMailInput,
  now = new Date(),
): { subject: string; text: string } | null {
  const ed = EDITION_NAME[p.edition ?? ''] ?? p.edition ?? '';
  const tail = `\n\n요금제와 결제: ${p.link}`;
  switch (p.kind as NoticeKind) {
    case 'license_ending_7':
    case 'license_ending_1':
      return {
        subject: `[Scenarié] ${ed} 라이선스가 ${daysLeft(p.endsAt, now)}일 뒤 끝나요`,
        text:
          `${ed} 라이선스가 ${at(p.endsAt)}에 끝나요. 끝나면 FREE 요금제로 바뀌어요.\n` +
          (p.edition === 'ENTERPRISE'
            ? '이어 쓰려면 담당 매니저에게 문의해 주세요.'
            : '이어 쓰려면 새 제품 키를 등록하거나 요금제와 결제에서 구독해 주세요.') +
          tail,
      };
    case 'license_ended':
      return {
        subject: `[Scenarié] ${ed} 라이선스가 끝났어요`,
        text:
          `${ed} 라이선스가 ${at(p.endsAt)}에 끝나 FREE 요금제로 바뀌었어요. 만든 프로젝트와 자료는 그대로예요.\n` +
          (p.edition === 'ENTERPRISE'
            ? '이어 쓰려면 담당 매니저에게 문의해 주세요.'
            : '이어 쓰려면 새 제품 키를 등록하거나 요금제와 결제에서 구독해 주세요.') +
          tail,
      };
    case 'renewal_upcoming':
      return {
        subject: `[Scenarié] PRO 구독 ${won(p.amountKrw)}이 곧 결제돼요`,
        text:
          `PRO 구독이 ${at(p.chargeAt)}에 자동으로 결제돼요.\n` +
          `결제 금액: ${won(p.amountKrw)} (부가세 포함)\n` +
          (p.card ? `결제 카드: ${p.card}\n` : '') +
          `해지하려면 그 전에 요금제와 결제에서 '구독 해지'를 눌러 주세요. 해지해도 ${at(p.endsAt)}까지는 PRO를 쓸 수 있어요.` +
          tail,
      };
    case 'payment_succeeded':
      return {
        subject: `[Scenarié] PRO 구독 ${won(p.amountKrw)}이 결제됐어요`,
        text:
          `PRO 구독 ${won(p.amountKrw)}이 결제됐어요.\n` +
          `이용 기간: ${at(p.periodStart)} ~ ${at(p.periodEnd)}\n` +
          (p.receiptUrl
            ? `영수증: ${p.receiptUrl}`
            : '결제 내역은 요금제와 결제에서 볼 수 있어요.') +
          tail,
      };
    case 'payment_failed':
      return {
        subject: `[Scenarié] PRO 구독 결제에 실패했어요`,
        text:
          `PRO 구독 ${won(p.amountKrw)} 결제에 실패했어요.` +
          (p.reason ? `\n이유: ${p.reason}` : '') +
          (p.nextRetryAt ? `\n${at(p.nextRetryAt)}에 같은 카드로 다시 결제해요.` : '') +
          `\n카드를 바꾸면 그 자리에서 바로 다시 결제해요.\n\n카드 바꾸기: ${p.link}`,
      };
    case 'subscription_expired':
      return {
        subject: `[Scenarié] PRO 구독이 끝났어요 (결제 실패)`,
        text:
          '여러 번 결제를 다시 시도했지만 실패해 PRO 구독이 종료됐어요. 앞으로 결제되지 않아요.\n' +
          '이미 결제한 기간이 끝나면 FREE 요금제로 바뀌어요. 다시 쓰려면 요금제와 결제에서 새로 구독해 주세요.' +
          tail,
      };
    case 'cancel_scheduled':
      return {
        subject: `[Scenarié] PRO 구독 해지가 예약됐어요`,
        text:
          `PRO 구독 해지를 예약했어요. ${at(p.endsAt)}까지는 PRO를 쓸 수 있고, 그 뒤로는 결제되지 않아요.\n` +
          `마음이 바뀌면 그 전에 요금제와 결제에서 '해지 취소'를 눌러 주세요.` +
          tail,
      };
    case 'subscription_canceled':
      return {
        subject: `[Scenarié] PRO 구독이 해지됐어요`,
        text:
          'PRO 구독이 해지돼 더 이상 결제되지 않아요. 이미 결제한 기간이 끝나면 FREE 요금제로 바뀌어요.\n' +
          '다시 쓰려면 요금제와 결제에서 새로 구독해 주세요.' +
          tail,
      };
    default:
      return null;
  }
}
