// FREE 계정의 주간 무료 크레딧 (순수 함수, weekly-credit.rules.spec.ts).
//
// [규칙]  FREE 계정은 매주 FREE_WEEKLY_CREDIT_KRW원(기본 5,000원)을 쓸 수 있다. 매주 수요일 12시(한국 시간)에 처음으로 돌아간다.
//   쓰지 않은 몫은 다음 주로 넘어가지 않는다. 프로모션·운영자 크레딧(users.credit_krw)과는 따로이고, 주간 몫을 먼저 쓴다.
// [왜 매주 행을 고치는 일정 작업이 아닌가?]  쓴 금액과 그 주의 시작 시각(users.weekly_credit_start)만 적어 두고,
//   읽을 때 "적어 둔 주가 이번 주인가"를 본다. 이번 주가 아니면 쓴 금액을 0으로 본다. 일정 작업이 멈추거나 늦어도 틀리지 않는다.
const DAY = 24 * 60 * 60 * 1000;
const KST = 9 * 60 * 60 * 1000;
const RESET_DOW = 3; // 수요일 (Date.getUTCDay)
const RESET_HOUR = 12; // 12시 (한국 시간)

/** now가 속한 주의 시작 = 가장 최근(now 포함)의 수요일 12:00 KST */
export function weekStart(now: Date): Date {
  const k = new Date(now.getTime() + KST); // 한국 시간을 UTC 칸으로 읽는다 (한국은 서머타임이 없다)
  const sinceMidnight = k.getTime() % DAY;
  let since =
    ((k.getUTCDay() - RESET_DOW + 7) % 7) * DAY + sinceMidnight - RESET_HOUR * 60 * 60 * 1000;
  if (since < 0) since += 7 * DAY;
  return new Date(now.getTime() - since);
}

/** 다음 초기화 시각 */
export const nextReset = (now: Date): Date => new Date(weekStart(now).getTime() + 7 * DAY);

/** 이번 주에 이미 쓴 금액: 적어 둔 주가 이번 주가 아니면 0 */
export function weeklyUsed(
  row: { weeklyCreditStart: Date | null; weeklyCreditUsed: number },
  now: Date,
): number {
  return row.weeklyCreditStart?.getTime() === weekStart(now).getTime() ? row.weeklyCreditUsed : 0;
}

/** 이번 주에 남은 주간 크레딧 (0 아래는 0) */
export const weeklyRemaining = (
  limit: number,
  row: { weeklyCreditStart: Date | null; weeklyCreditUsed: number },
  now: Date,
): number => Math.max(0, limit - weeklyUsed(row, now));
