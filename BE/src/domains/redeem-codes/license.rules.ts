// 작업실 라이선스(판 + 기간)의 규칙과 계산. DB·Nest와 관계없는 순수 함수만 둔다 (단위 테스트: license.rules.spec.ts).
// 라이선스를 만드는 쪽(redeem-code.service.ts grantLicense)과 보여 주는 쪽(라이선스 조회·관리자 화면)이 같은 계산을 쓴다.
//
// [라이선스가 생기는 세 길]  (account_licenses.source). 체험판은 없다: 새 계정은 무료(FREE) + 가입 크레딧으로 시작한다
//   KEY  : 제품 키 등록. 키 하나 = { 판(PRO·MAX·기업용), 기간(N일 또는 N개월) }
//   ADMIN: 운영자가 관리자 화면에서 직접 켬 (영업으로 맺은 계약). 키 없이 같은 규칙(planLicense)으로 생긴다
//   SUBSCRIPTION: 자동결제 구독 (domains/billing)
//   무료 장수·한도·할인 같은 혜택은 프로모션 코드만 준다 (benefit.rules.ts).
//   판이 바꾸는 것(단가·기본 제공 크레딧)은 판별 표 plan_entitlements에 있다 (domains/plans/plan.rules.ts, usage.service.ts planFor).
//
// [등록할 때 정하는 것]  planLicense
//   - 지금 효과 있는 라이선스가 같은 판이면: 그 끝(endsAt)에 기간을 이어 붙인다 (남은 날을 버리지 않게)
//   - 다른 판이면: 지금부터 새 기간. 이전 라이선스는 지금 끝난다 (지우지 않고 ends_at만 줄여 기록으로 남긴다)
//   - PRO 제품 키는 효과 있는 기업용을 덮지 못한다 → 409 LICENSE_ACTIVE (grantLicense가 본다. 운영자 켜기는 판을 바꿀 수 있다)
//
// [기간 계산은 한국 시간 달력]  addPeriod
//   'N개월' = 한국 시간의 같은 날·같은 시각, N달 뒤. 그 달에 그날이 없으면 그 달의 마지막 날로 맞춘다
//   (1월 31일 + 1개월 = 2월 28일 또는 29일). 사용자는 "11월 13일에 12개월 = 내년 11월 13일까지"로 읽기 때문이다.
//   'N일' = N × 24시간. 한국은 서머타임이 없어 달력의 N일 뒤와 같다 (benefit.rules.ts benefitWindow와 같은 KST = UTC+9).
import { Edition } from './benefit.rules';

export type PeriodUnit = 'day' | 'month';
export const PERIOD_UNITS: PeriodUnit[] = ['day', 'month'];
// interface가 아니라 type: 활동 기록 payload(JSON 칸)에 그대로 넣으려면 Prisma의 JSON 타입(색인 서명)에 맞아야 한다
export type Period = { value: number; unit: PeriodUnit };

/** 운영자가 넣을 수 있는 기간 범위 (3년) */
export const PERIOD_LIMITS: Record<PeriodUnit, number> = { day: 1095, month: 36 };

const KST_MS = 9 * 3600_000;

/** 제품 키·운영자 켜기로 줄 수 있는 판 (라이선스 판 전부) */
export type KeyEdition = Edition;
export const KEY_EDITIONS: KeyEdition[] = ['PRO', 'MAX', 'ENTERPRISE'];

/** 판 이름 (FE2 core/labels.ts EDITION과 같은 문구) */
export const EDITION_LABEL: Record<Edition, string> = {
  PRO: 'PRO',
  MAX: 'MAX',
  ENTERPRISE: 'ENTERPRISE',
};

/** 사람이 읽는 기간. 예: '14일', '12개월' */
export function periodLabel(p: Period): string {
  return p.unit === 'day' ? `${p.value}일` : `${p.value}개월`;
}

/** 기간 숫자가 맞는지. 틀리면 해요체 안내 문구, 맞으면 null */
export function periodError(p: Period): string | null {
  const max = PERIOD_LIMITS[p.unit];
  if (!Number.isInteger(p.value) || p.value < 1 || p.value > max) {
    return `기간은 1~${max}${p.unit === 'day' ? '일' : '개월'} 사이로 적어 주세요.`;
  }
  return null;
}

/** from에서 기간만큼 뒤의 시각 (파일 상단 [기간 계산은 한국 시간 달력]) */
export function addPeriod(from: Date, p: Period): Date {
  if (p.unit === 'day') return new Date(from.getTime() + p.value * 86_400_000);
  const k = new Date(from.getTime() + KST_MS); // 한국 시간의 벽시계를 UTC 칸으로 읽는다
  const y = k.getUTCFullYear();
  const m = k.getUTCMonth() + p.value;
  // Date.UTC(y, m + 1, 0) = 목표 달의 마지막 날 (0일 = 앞 달의 마지막 날)
  const lastDay = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  const wall = Date.UTC(
    y,
    m,
    Math.min(k.getUTCDate(), lastDay),
    k.getUTCHours(),
    k.getUTCMinutes(),
    k.getUTCSeconds(),
    k.getUTCMilliseconds(),
  );
  return new Date(wall - KST_MS);
}

export type LicenseRow = {
  edition: Edition;
  startsAt: Date;
  endsAt: Date;
  revokedAt: Date | null;
};

/** 그 시각에 효과가 있는 라이선스인지 */
export function licenseLive(l: LicenseRow, at: Date): boolean {
  return !l.revokedAt && l.startsAt <= at && at < l.endsAt;
}

/**
 * 작업실의 지금 라이선스 한 줄. 같은 판으로 연장하면 행이 겹치므로(스키마 주석) 효과 있는 행들 중 가장 늦은 끝을 쓴다.
 * 효과 있는 행이 없으면 가장 최근에 끝난 것을 active: false로 (화면이 "끝났어요"를 보일 수 있게). 행이 없으면 null.
 */
export function currentLicense(
  rows: LicenseRow[],
  now: Date,
): { edition: Edition; startsAt: Date; endsAt: Date; active: boolean } | null {
  const live = rows.filter((l) => licenseLive(l, now));
  if (live.length > 0) {
    // 효과 있는 행은 늘 같은 판이다: 다른 판을 받으면 이전 행이 지금 끝난다 (planLicense)
    const last = live.reduce((a, l) => (l.endsAt > a.endsAt ? l : a));
    const first = live.reduce((a, l) => (l.startsAt < a.startsAt ? l : a));
    return { edition: last.edition, startsAt: first.startsAt, endsAt: last.endsAt, active: true };
  }
  if (rows.length === 0) return null;
  // 끝난 시각 = 운영자가 끝냈으면 그 시각, 아니면 ends_at
  const endOf = (l: LicenseRow) => (l.revokedAt && l.revokedAt < l.endsAt ? l.revokedAt : l.endsAt);
  const last = rows.reduce((a, l) => (endOf(l) > endOf(a) ? l : a));
  return { edition: last.edition, startsAt: last.startsAt, endsAt: endOf(last), active: false };
}

export type LicensePlan = { startsAt: Date; endsAt: Date; endLiveNow: boolean };

/**
 * 라이선스를 주면 생길 라이선스 (파일 상단 [등록할 때 정하는 것]). 제품 키·운영자 켜기·구독이 모두 이 계산을 쓴다.
 * @param live 지금 효과 있는 라이선스 (currentLicense의 active 한 줄, 없으면 null)
 * @returns endLiveNow = 효과 있는 이전 라이선스를 지금 끝내야 하는지 (판이 바뀔 때)
 */
export function planLicense(
  live: { edition: Edition; endsAt: Date } | null,
  edition: Edition,
  period: Period,
  now: Date,
): LicensePlan {
  if (live && live.edition === edition) {
    return {
      startsAt: now,
      endsAt: addPeriod(live.endsAt, period),
      endLiveNow: false,
    };
  }
  return { startsAt: now, endsAt: addPeriod(now, period), endLiveNow: live !== null };
}
