// 코드 혜택(무료 장수·크레딧·단가 할인)의 규칙과 계산. DB·Nest와 관계없는 순수 함수만 둔다 (단위 테스트: benefit.rules.spec.ts).
// 혜택을 주는 쪽(redeem-code.service.ts)과 쓰는 쪽(usage/usage.service.ts)이 같은 계산을 쓴다.
//
// [세 가지 혜택]  코드 하나에 1~3개, 같은 종류는 한 번만 (benefitsError). 숫자는 운영자가 코드를 만들 때 정한다 (금액·요금제를 코드에 박지 않는다)
//   제품 키의 판(PRO·MAX·기업용)은 이름표일 뿐이고 혜택 묶음을 정하지 않는다: 관리자 화면이 판별 기본값을 미리 채워 주고
//   운영자가 숫자를 고쳐 보낸다. 서버가 판마다 숫자를 정해 두면 요금제를 코드에 박는 것이 되어 바꿀 때마다 배포해야 한다.
//   FREE_IMAGES    { amount: 장수 }            작업실이 AI 시안 N장을 무료로 만든다
//   CREDIT         { amount: 원 }              등록하는 순간 계정 크레딧 잔액에 N원 (AI 시안 청구 금액을 먼저 여기서 낸다)
//   PRICE_DISCOUNT { amount: %(1~100), months } 장당 단가 N% 할인, 등록한 달부터 months달
//
// [무료 장수는 확정될 때 쓴다]
//   예약(생성 요청) 때 떼어 두지 않고, 생성이 끝나 장수가 확정될 때 남은 무료 장수에서 먼저 뺀다 (splitFree).
//   실패·취소한 장수는 처음부터 쓰지 않았으므로 돌려줄 것도 없다.
import { Prisma } from '../../generated/prisma/client';

export type BenefitType = 'FREE_IMAGES' | 'PRICE_DISCOUNT' | 'CREDIT';
export const BENEFIT_TYPES: BenefitType[] = ['FREE_IMAGES', 'PRICE_DISCOUNT', 'CREDIT'];

/** 운영자가 넣을 수 있는 숫자 범위 */
export const BENEFIT_LIMITS = {
  maxImages: 100_000, // 무료 장수의 최대
  maxMonths: 24,
  maxCreditKrw: 10_000_000, // 크레딧 쿠폰 한 장의 최대 금액(원)
} as const;

/** 제품 키의 판 (redeem_codes.edition). 프로모션 코드는 null */
export type Edition = 'PRO' | 'MAX' | 'ENTERPRISE';
export const EDITIONS: Edition[] = ['PRO', 'MAX', 'ENTERPRISE'];
/** 코드 하나에 넣을 수 있는 혜택 수 (종류마다 한 번만이라 종류 수와 같다) */
export const MAX_BENEFITS = BENEFIT_TYPES.length;

// interface가 아니라 type: 활동 기록 payload(JSON 칸)에 그대로 넣으려면 Prisma의 JSON 타입(색인 서명)에 맞아야 한다
export type Benefit = {
  type: BenefitType;
  amount: number; // 장수, %, 또는 원(CREDIT)
  months: number | null; // FREE_IMAGES·CREDIT은 null
};

/** 혜택 숫자가 맞는지. 틀리면 해요체 안내 문구, 맞으면 null */
export function benefitError(b: Benefit): string | null {
  const int = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n);
  if (b.type === 'FREE_IMAGES') {
    if (!int(b.amount) || b.amount < 1 || b.amount > BENEFIT_LIMITS.maxImages) {
      return `무료 장수는 1~${BENEFIT_LIMITS.maxImages}장 사이로 적어 주세요.`;
    }
    if (b.months !== null) return '무료 장수에는 기간(months)을 적지 않아요.';
    return null;
  }
  if (b.type === 'CREDIT') {
    // 크레딧은 등록하는 순간 잔액에 더해지고 기간이 없다 (credits/credit.service.ts)
    if (!int(b.amount) || b.amount < 1 || b.amount > BENEFIT_LIMITS.maxCreditKrw) {
      return `크레딧은 1~${BENEFIT_LIMITS.maxCreditKrw.toLocaleString('ko-KR')}원 사이로 적어 주세요.`;
    }
    if (b.months !== null) return '크레딧에는 기간(months)을 적지 않아요.';
    return null;
  }
  if (!int(b.amount) || b.amount < 1 || b.amount > 100) {
    return '할인율은 1~100% 사이의 정수로 적어 주세요.';
  }
  if (!int(b.months) || b.months < 1 || b.months > BENEFIT_LIMITS.maxMonths) {
    return `기간은 1~${BENEFIT_LIMITS.maxMonths}개월 사이로 적어 주세요.`;
  }
  return null;
}

/**
 * 혜택 목록이 맞는지: 1~3개, 같은 종류 두 번 금지, 각각 benefitError.
 * 같은 종류를 두 번 받지 않는 이유: 무료 장수 10 + 10은 20 하나와 같고, 할인 두 개는 큰 쪽 하나만 쓰여(discountedUnitPrice)
 * 운영자가 "둘 다 적용된다"고 오해하기 쉽다. 하나로 합쳐 적게 한다.
 */
export function benefitsError(list: Benefit[]): string | null {
  if (list.length < 1 || list.length > MAX_BENEFITS) {
    return `혜택은 1~${MAX_BENEFITS}개 넣어 주세요.`;
  }
  if (new Set(list.map((b) => b.type)).size !== list.length) {
    return '같은 종류의 혜택은 하나만 넣어 주세요.';
  }
  for (const b of list) {
    const wrong = benefitError(b);
    if (wrong) return wrong;
  }
  return null;
}

/**
 * DB의 benefits JSON 칸 → Benefit[]. DB가 모양을 지켜 주지 않으므로(스키마 주석) 읽을 때 확인한다.
 * 범위(benefitError)는 보지 않는다: 혜택 칸이 생기기 전에 만든 옛 시험 코드는 0장으로 옮겨져 있다(사용 중지됨).
 * 그런 코드도 목록에 보여야 하므로 모양만 보고, 모양부터 틀린 값은 서버 버그라 500으로 드러낸다.
 */
export function parseBenefits(raw: unknown): Benefit[] {
  const ok = (b: unknown): b is Benefit => {
    if (!b || typeof b !== 'object') return false;
    const { type, amount, months } = b as Record<string, unknown>;
    return (
      BENEFIT_TYPES.includes(type as BenefitType) &&
      typeof amount === 'number' &&
      (months === null || typeof months === 'number')
    );
  };
  if (!Array.isArray(raw) || !raw.every(ok)) {
    throw new Error('redeem_codes.benefits 모양이 맞지 않아요.');
  }
  return raw.map((b) => ({ type: b.type, amount: b.amount, months: b.months }));
}

/** 사람이 읽는 한 줄. 예: '무료 AI 시안 20장', '크레딧 5,000원', '단가 30% 할인 · 1개월' (FE2 admin·Redeem도 같은 문구) */
export function benefitLabel(b: Benefit): string {
  if (b.type === 'FREE_IMAGES') return `무료 AI 시안 ${b.amount}장`;
  if (b.type === 'CREDIT') return `크레딧 ${b.amount.toLocaleString('ko-KR')}원`;
  return `단가 ${b.amount}% 할인 · ${b.months}개월`;
}

/**
 * 기간 혜택의 [startsAt, endsAt). 등록한 달(한국 시간)의 1일 0시부터 months달 뒤 1일 0시까지.
 * 달력 기준이라 월말에 등록해도 그 달이 한 달로 센다 (운영자가 "3개월"이라 적으면 이번 달 포함 세 번의 청구 월).
 * FREE_IMAGES는 기간이 없다: startsAt = 지금, endsAt = null.
 */
export function benefitWindow(b: Benefit, now: Date): { startsAt: Date; endsAt: Date | null } {
  if (b.type === 'FREE_IMAGES' || b.type === 'CREDIT' || b.months === null)
    return { startsAt: now, endsAt: null };
  // KST = UTC+9, 서머타임 없음 (core/common/utils/month.ts와 같은 규칙)
  const kst = new Date(now.getTime() + 9 * 3600_000);
  const y = kst.getUTCFullYear();
  const m = kst.getUTCMonth();
  const at = (monthOffset: number) => new Date(Date.UTC(y, m + monthOffset, 1) - 9 * 3600_000);
  return { startsAt: at(0), endsAt: at(b.months) };
}

/** 그 시각에 효과가 있는 기간 혜택인지 (거둔 혜택은 없다) */
export function windowCovers(
  g: { startsAt: Date; endsAt: Date | null; revokedAt: Date | null },
  at: Date,
): boolean {
  return !g.revokedAt && g.startsAt <= at && (g.endsAt === null || at < g.endsAt);
}

/**
 * 할인한 장당 단가 (소수 둘째 자리, 반올림). 원장 단가 칸이 DECIMAL(10,2)라 같은 자리로 맞춘다.
 * 할인 혜택이 여럿이면 곱해서 겹치지 않고 가장 큰 할인율 하나만 쓴다 (부르는 쪽이 max를 넘긴다):
 * 운영자가 30%와 50%를 같이 주었을 때 65%가 되는 것보다 "더 큰 쪽"이 읽기 쉽고 예측된다.
 */
export function discountedUnitPrice(unit: number, percent: number): number {
  if (percent <= 0) return unit;
  return new Prisma.Decimal(unit)
    .mul(100 - Math.min(percent, 100))
    .div(100)
    .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP)
    .toNumber();
}

/**
 * 확정 장수를 무료 혜택들에서 먼저 뺀다. 먼저 받은 혜택부터 쓴다 (grants는 id 순으로 넘긴다).
 * @returns draws: 혜택별로 뺄 장수 (0인 것은 빼고), free: 무료로 덮은 합계 (≤ confirmed)
 */
export function splitFree(
  confirmed: number,
  grants: { id: bigint; remaining: number }[],
): { draws: { id: bigint; take: number }[]; free: number } {
  const draws: { id: bigint; take: number }[] = [];
  let left = Math.max(0, confirmed);
  for (const g of grants) {
    if (left === 0) break;
    const take = Math.min(left, Math.max(0, g.remaining));
    if (take > 0) {
      draws.push({ id: g.id, take });
      left -= take;
    }
  }
  return { draws, free: Math.max(0, confirmed) - left };
}
