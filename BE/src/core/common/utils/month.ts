// 한국 시간(KST, UTC+9) 기준 "월"·"날짜"를 다루는 도우미. (AI 사용량 월별 집계·한도, 활동 기록 기간 필터, 프로젝트 납기 지연 필터)
//
// [왜 한국 시간인가?]
//   DB에는 UTC로 저장된다. UTC로 월을 자르면 매월 1일 00:00~08:59(KST)에 만든 시안이 전월로 잡힌다.
//   고객이 보는 청구 월과 맞추려고 KST 자정 기준으로 자른다. (한국은 서머타임이 없어 항상 +9시간)
const KST_OFFSET_MS = 9 * 60 * 60 * 1000;

// [입력으로 받는 연도 범위: 2000~9999년]
//   월(YYYY-MM)·날짜(YYYY-MM-DD) 입력은 네 자리 연도 중 2000~9999년만 받는다. 범위 밖은 400 VALIDATION_FAILED.
//   - 서비스 기록(사용량 원장·활동 기록)은 2000년 이전에 있을 수 없어, 그 이전을 조회해도 빈 결과뿐이다.
//   - 0000~0999년은 DB의 DATETIME 범위(1000~9999년) 밖이라 조회 조건으로 보낼 수 없는 값이다.
//   - 9999년은 네 자리 형식의 끝이다 (9999-12월이 끝나는 순간도 DATETIME 범위 안: 9999-12-31T15:00Z).
//   아래 계산 함수들은 이 범위와 상관없이 어느 연도든 입력대로 계산한다 (makeUtc 참고). 범위 제한은 입력 단계의 규칙이다.

/** "YYYY-MM" 형식, 2000-01 ~ 9999-12 */
export const MONTH_PATTERN = /^[2-9]\d{3}-(0[1-9]|1[0-2])$/;

/**
 * "YYYY-MM-DD" 형식, 연도 2000~9999. 모양만 본다: 2026-02-30 같은 없는 날짜는 @IsExistingDate()로
 * 함께 거른다 (core/common/utils/calendar-date.ts, domains/activities/activity.schema.ts)
 */
export const DATE_PATTERN = /^[2-9]\d{3}-\d{2}-\d{2}$/;

/**
 * UTC 기준 y년 m월(0부터) d일 0시의 밀리초. 달·날짜가 범위를 넘으면 다음 달·해로 넘어간다 (Date.UTC와 같다).
 *
 * [왜 Date.UTC(y, m, d)를 그대로 쓰지 않나?]
 *   Date.UTC는 연도 0~99를 1900~1999년으로 바꿔 해석한다 (예: 99 → 1999년). 그래서 "0099-12" 같은 입력이
 *   다른 세기의 범위로 계산된다. 다른 연도로 먼저 만든 뒤 setUTCFullYear로 연도를 넣으면 이 보정이 일어나지 않는다.
 *   (setUTCFullYear도 달·날짜 넘침을 Date.UTC와 같은 방식으로 처리한다)
 */
function makeUtc(y: number, m: number, d: number): number {
  const date = new Date(0);
  date.setUTCFullYear(y, m, d);
  return date.getTime();
}

/** 지금(또는 at) 한국 시간 기준의 월. 예: "2026-10" */
export function currentKstMonth(at = new Date()): string {
  return new Date(at.getTime() + KST_OFFSET_MS).toISOString().slice(0, 7);
}

/**
 * 한국 시간 기준 월의 시작·끝을 UTC 시각으로. DB 조회는 start <= createdAt < end 로 한다.
 * 예: "2026-10" → 2026-09-30T15:00:00Z ~ 2026-10-31T15:00:00Z
 */
export function kstMonthRange(month: string): { start: Date; end: Date } {
  const [y, m] = month.split('-').map(Number);
  // 월은 0부터 (Date.UTC와 같다). m(1~12)을 그대로 넣으면 다음 달 1일이 된다 (12월 → 다음 해 1월도 자동 처리)
  const start = new Date(makeUtc(y, m - 1, 1) - KST_OFFSET_MS);
  const end = new Date(makeUtc(y, m, 1) - KST_OFFSET_MS);
  return { start, end };
}

/** 지금(또는 at) 한국 시간 기준의 날짜. 예: "2026-10-31" (UTC로는 아직 10월 30일 15시 이후인 순간) */
export function currentKstDate(at = new Date()): string {
  return new Date(at.getTime() + KST_OFFSET_MS).toISOString().slice(0, 10);
}

/**
 * 한국 시간 기준 날짜("YYYY-MM-DD")가 시작되는 순간을 UTC 시각으로. (활동 기록의 기간 필터)
 * 예: "2026-10-01" → 2026-09-30T15:00:00Z
 * 하루가 끝나는 순간은 다음 날의 시작이므로 kstDayStart(date, 1)로 구한다.
 * @param addDays 며칠 뒤의 시작인지 (기본 0). 월말·연말을 넘어가는 계산은 makeUtc가 처리한다
 */
export function kstDayStart(date: string, addDays = 0): Date {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(makeUtc(y, m - 1, d + addDays) - KST_OFFSET_MS);
}

/**
 * 시각을 한국 시간 "YYYY-MM-DD HH:mm:ss"로. (AI 사용량 CSV처럼 사람이 읽는 표에 쓴다)
 * 예: 2026-10-05T05:03:22.120Z → "2026-10-05 14:03:22"
 */
export function kstDateTime(at: Date): string {
  return new Date(at.getTime() + KST_OFFSET_MS).toISOString().slice(0, 19).replace('T', ' ');
}
