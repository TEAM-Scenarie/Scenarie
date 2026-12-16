// 자동결제 구독의 규칙과 계산. DB·Nest와 관계없는 순수 함수만 둔다 (단위 테스트: billing.rules.spec.ts).
//
// [결제 기간]  한국 시간 달력의 '1개월' (redeem-codes/license.rules.ts addPeriod와 같은 계산).
//   기간 끝 = 기준 시각(anchor) + N개월. 앞 기간의 끝에 1개월을 더하지 않고 늘 기준에서 센다:
//   1월 31일에 시작하면 2월 28일 → 3월 31일 → 4월 30일 (앞 끝에 더하면 2월 28일 → 3월 28일로 결제일이 당겨진 채 굳는다).
//   결제가 끊겼다가(다시 시도도 실패해 라이선스가 끝난 뒤) 다시 결제되면 그 시각을 새 기준으로 삼는다: 쓰지 못한 날을 사게 하지 않는다.
//
// [일할 계산]  더 높은 판으로 올릴 때만 남은 기간의 가격 차이를 받는다 (아래 upgradeCharge). 내리기는 다음 결제일부터라 정산이 없다.
//   해지는 기간 끝에 끝나고(남은 날 환불 없음, 흔한 SaaS 규칙), 기간 중 환불은 운영자가 관리자 화면에서 결제 한 건씩 한다.
//
// [갱신 시각]  기간이 끝나기 RENEW_LEAD_MS(1시간) 전부터 결제한다. 점검(billing.sweeper.ts)이 10분마다 돌므로 끝나기 전에 결제가 끝나,
//   라이선스가 끊기지 않고 이어 붙는다. (흔한 '매일 정해진 시각에 한 번'보다 촘촘하다: 결제일이 시작 시각을 따라가게)
//
// [결제 실패 뒤 다시 시도 (dunning)]  갱신 결제가 거절되면 PAST_DUE. 처음 실패한 때부터 1일·3일·7일 뒤에 다시 시도한다 (RETRY_DAYS).
//   세 번 모두 실패하면 EXPIRED. 그 사이 라이선스는 이미 낸 기간 끝까지만 가고 늘지 않는다 (끝나면 무료로 돌아간다).
//   중간에 결제되면 ACTIVE로 돌아가고 그 결제분만큼 라이선스가 다시 생긴다. 대표가 카드를 바꾸면 그 자리에서 한 번 더 시도한다
//   (그 시도는 횟수에 세지 않는다: 카드를 바꿔 보는 사람이 더 빨리 끊기지 않게).
import { createHmac } from 'node:crypto';
import type { Prisma, Subscription } from '../../generated/prisma/client';
import type { PaymentLookup } from '../../core/infra/payments/payment-provider';
import { addPeriod } from '../redeem-codes/license.rules';

export const DAY_MS = 86_400_000;
/** 처음 실패한 때부터 다시 시도하는 날 (일) */
export const RETRY_DAYS = [1, 3, 7] as const;
/** 기간 끝 이만큼 전부터 갱신 결제를 한다 */
export const RENEW_LEAD_MS = 60 * 60_000;
/** 결제사 응답을 기다리다 남은 PENDING 청구서를 결제사에 다시 물어보기 시작하는 나이 */
export const STALE_PENDING_MS = 10 * 60_000;

/**
 * 다음 다시 시도 시각. retriesDone = 이미 한 다시 시도 횟수 (처음 실패 직후 0).
 * 다 썼으면 null → 구독 만료 (EXPIRED)
 */
export function nextRetryAt(pastDueSince: Date, retriesDone: number): Date | null {
  const days = RETRY_DAYS[retriesDone];
  return days === undefined ? null : new Date(pastDueSince.getTime() + days * DAY_MS);
}

/** start 뒤로 처음 오는 결제일 = anchor + N개월 (N ≥ 1, 파일 상단 [결제 기간]) */
export function periodEndAfter(anchor: Date, start: Date): Date {
  for (let n = 1; ; n++) {
    const end = addPeriod(anchor, { value: n, unit: 'month' });
    if (end > start) return end;
  }
}

/** 결제 한 번으로 산 날 수 (라이선스를 그만큼 준다). 한국은 서머타임이 없어 기간은 늘 정수 일이지만 밀리초 오차는 반올림한다 */
export const paidDays = (start: Date, end: Date): number =>
  Math.max(1, Math.round((end.getTime() - start.getTime()) / DAY_MS));

/**
 * 다음 결제로 살 기간. 지금 기간이 아직 안 끝났으면(갱신을 미리 함) 그 끝에서 이어서, 이미 끝났으면(다시 시도 중 라이선스가 끊김)
 * 지금부터 새 기준으로 1개월 (파일 상단 [결제 기간]). 처음 구독(currentEnd 없음)도 지금부터.
 */
export function nextPeriod(
  anchor: Date | null,
  currentEnd: Date | null,
  now: Date,
): { anchor: Date; start: Date; end: Date } {
  if (anchor && currentEnd && currentEnd > now) {
    return { anchor, start: currentEnd, end: periodEndAfter(anchor, currentEnd) };
  }
  return { anchor: now, start: now, end: addPeriod(now, { value: 1, unit: 'month' }) };
}

/**
 * 결제사에 보내는 구매자 키 (토스 customerKey: 2~50자, 영문·숫자·-_=.@). 계정 id의 HMAC이라 같은 계정은 늘 같고 남이 짐작할 수 없다.
 * 화면이 카드 등록 창에 이 값을 넣고, 구독 요청에 그대로 돌려보낸다 → 서버가 다시 계산해 맞는지 본다 (다른 계정 키를 끼워 넣지 못하게)
 */
export const customerKeyOf = (secret: string, userPublicId: string): string =>
  `u_${createHmac('sha256', secret).update(`customer:${userPublicId}`).digest('hex').slice(0, 40)}`;

/** 결제 내역(카드 명세서·결제사 화면)에 보이는 이름 */
export const orderName = (edition: string): string => `Scenarié ${edition} 월 구독`;

/** 청구서 한 번의 결과. void = 결제사에 그 주문이 없음 (요청이 닿지 않아 돈이 나가지 않았다) */
export type Outcome =
  | { kind: 'paid'; paymentKey: string; approvedAt: Date; receiptUrl: string | null }
  | { kind: 'failed'; code: string; message: string }
  | { kind: 'void' }
  | { kind: 'unknown' };

/**
 * 결제사에 다시 물어본 결과 → 청구서 결과 (웹훅·점검의 PENDING 정리).
 * CANCELED(결제사 화면에서 취소·환불됨)는 돈이 우리에게 남지 않았으니 거절과 같이 failed로 정리한다:
 * unknown으로 두면 청구서가 영영 PENDING이라 그 구독은 갱신·다시 시도·만료가 모두 멈춘다 (claim이 PENDING이 있으면 건너뛴다)
 */
export function fromLookup(l: PaymentLookup): Outcome {
  if (l.status === 'DONE' && l.paymentKey) {
    return {
      kind: 'paid',
      paymentKey: l.paymentKey,
      approvedAt: l.approvedAt ?? new Date(),
      receiptUrl: l.receiptUrl,
    };
  }
  if (l.status === 'FAILED')
    return { kind: 'failed', code: 'ABORTED', message: '결제가 이뤄지지 않았어요.' };
  if (l.status === 'CANCELED')
    return { kind: 'failed', code: 'CANCELED', message: '결제가 취소됐어요.' };
  if (l.status === 'NOT_FOUND') return { kind: 'void' };
  return { kind: 'unknown' }; // 결제사도 아직 처리 중(OTHER): 다음 점검에서 다시 본다
}

/**
 * 결제 거절 뒤 구독 (파일 상단 [결제 실패 뒤 다시 시도]). manual = 카드를 바꿔 바로 한 시도 (횟수에 세지 않는다)
 * 해지를 예약한(cancelAtPeriodEnd) 구독은 다시 시도하지 않고 ACTIVE 그대로 둔다: 해지 전에 이미 보낸 갱신 결제가 거절됐을 때
 * PAST_DUE로 바꾸면 1·3·7일 뒤 다시 결제해 해지한 사람에게 돈을 받게 된다. 그대로 두면 점검이 기간 끝에 해지로 끝낸다
 */
export function afterFailure(
  s: Pick<Subscription, 'status' | 'cancelAtPeriodEnd' | 'retryCount' | 'pastDueSince'>,
  manual: boolean,
  now: Date,
): Prisma.SubscriptionUpdateInput {
  if (s.status === 'ACTIVE') {
    if (s.cancelAtPeriodEnd) return {};
    return {
      status: 'PAST_DUE',
      pastDueSince: now,
      retryCount: 0,
      nextRetryAt: nextRetryAt(now, 0),
    };
  }
  if (s.status !== 'PAST_DUE' || manual) return {}; // 첫 결제 실패(INCOMPLETE)·해지됨은 그대로, 카드 바꾼 뒤의 시도는 횟수에 세지 않는다
  const done = s.retryCount + 1;
  const next = nextRetryAt(s.pastDueSince ?? now, done);
  return next
    ? { retryCount: done, nextRetryAt: next }
    : // 만료되면 결제 수단을 비운다 (다시 쓸 일이 없다. schema.prisma billingKeyEnc)
      { status: 'EXPIRED', retryCount: done, nextRetryAt: null, billingKeyEnc: null };
}

// ---------- 판 올리기 (PRO → MAX) 차액 ----------
// [왜 일할 계산인가?]  구독 중 더 높은 판으로 올리면 바로 쓰고 싶어 한다(다음 결제일까지 기다리게 하면 그동안 못 쓴다).
//   이미 낸 낮은 판 값은 돌려주지 않고, 남은 기간만큼 두 판 가격 차이만 지금 받는다 (Stripe·Slack·Notion·GitHub의 흔한 방식).
//   예: PRO 50,000원 → MAX 90,000원, 30일 기간 중 12일 남음 → (90,000 − 50,000) × 12/30 = 16,000원.
// [남은 비율]  밀리초 단위로 (기간 끝 − 지금) ÷ (기간 끝 − 기간 시작). 날 단위로 자르면 같은 날 올린 사람끼리 금액이 달라져서다.
//   화면에 보이는 '남은 N일'은 올림한 날 수다 (몇 시간 남아도 '1일').
// [반올림]  원 단위 아래는 버린다: 사용자에게 유리한 쪽.
// [최소 금액]  카드 결제는 아주 작은 금액을 받지 않는다. 100원으로 둔다.
//   2026-11-19 토스페이먼츠 개발자 문서(Context7 /llmstxt/tosspayments_llms_txt, 자동결제·카드 결제 API)를 찾아봤지만 최소 금액이 적혀 있지 않았다.
//   shortcut: 결제사 계약서·고객센터에서 실제 최소액을 확인하면 이 값을 고친다. 값이 틀려도 결제가 거절될 뿐 PRO는 그대로라 돈이 잘못 나가지는 않는다.
//   그보다 작으면 결제 없이 바로 올려 준다 (기간 끝 직전에 올리는 사람에게 몇십 원을 받으려 결제가 실패하는 것보다 낫다).
export const MIN_CHARGE_KRW = 100;

/**
 * 지금 올리면 받을 금액과 남은 날 수. 가격 차이가 0 이하(같거나 더 싼 판)·기간이 이미 끝났으면 0원.
 * fromPrice = 이번 기간에 낸 판의 월 가격, toPrice = 올릴 판의 월 가격
 */
export function upgradeCharge(
  fromPrice: number,
  toPrice: number,
  periodStart: Date,
  periodEnd: Date,
  now: Date,
): { amountKrw: number; days: number } {
  const total = periodEnd.getTime() - periodStart.getTime();
  const left = Math.max(0, periodEnd.getTime() - now.getTime());
  const days = Math.ceil(left / DAY_MS);
  if (total <= 0 || left === 0 || toPrice <= fromPrice) return { amountKrw: 0, days };
  const amount = Math.floor(((toPrice - fromPrice) * left) / total);
  return { amountKrw: amount < MIN_CHARGE_KRW ? 0 : amount, days };
}
