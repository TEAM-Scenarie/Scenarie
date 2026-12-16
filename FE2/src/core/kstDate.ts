// 마감 날짜 계산은 어디서나 한국 날짜 기준 하나로 (#11-8).
// 서버의 '마감 지남'(overdue)과 홈 띠는 한국 날짜, 행·사이드바의 'N일 남음'은 기기 지역 날짜를 써서
// 해외(예: UTC-8) 사용자에게 같은 프로젝트가 한쪽은 '지남', 다른 쪽은 '오늘 마감'으로 보였다
// (달력처럼 눈앞 날짜 칸과 맞춰야 하는 곳은 지역 날짜를 그대로 쓴다: shell/Wing.tsx)

/** 한국 날짜 YYYY-MM-DD (en-CA 형식이 이 모양을 낸다) */
// 포맷터는 한 번만 만든다 (렌더마다 불리는 곳이 많다)
const KST_DAY = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Seoul' });
export const todayKST = (d: Date = new Date()) => KST_DAY.format(d);

/** 두 날짜(YYYY-MM-DD) 사이 날 수: to - from. 시간대와 무관하게 날짜끼리만 뺀다 */
export function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}
