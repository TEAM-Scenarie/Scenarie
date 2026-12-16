// '계정 크레딧' 한 칸: 견적서 AI 비용(AiCost.tsx)과 시안 탭 왼쪽 날개(Drafts.tsx CostWing)가 같이 쓴다.
//
// 월 한도는 없다: 생성은 크레딧으로만 조절한다 (BE usage.service.ts [월 한도는 없다]).
// [주간 크레딧이 있으면 = 크레딧 중심]  FREE는 늘, 다른 판은 관리자가 '기본 제공 크레딧'을 정했을 때. FREE는 크레딧이 다 떨어지면 막힌다 (BE reserve [크레딧]).
//   그래서 "이번 주 크레딧 N원 / M원"을 크게, 쓴 만큼 막대로 보인다.
//   한 주 금액(M)은 관리자가 정한 값이 그대로 온다: 계정 값 → 지금 판 값 → (FREE만) 서버 기본값 (BE weeklyLimit) —
//   그래서 관리자가 금액을 바꾸면 다음에 읽을 때 이 칸도 바뀐다.
// [주간 크레딧이 없는 유료 판]  막을 것이 없으니 이번 달 만든 장수만 보이고, 크레딧이 있으면 그것부터 쓴다고 알린다.
import { wonWhole as won, type WeeklyCredit } from '../../../core/labels';

/** 그 달의 장수 현황 (BE MonthlyQuota): 확정된 유료 장수 · 생성 중 · 남은 무료 장수 */
export type Quota = { used: number; reserved: number; free: number };

export function Allowance({
  weekly,
  quota,
  creditBalanceKrw,
}: {
  weekly: WeeklyCredit | null;
  quota: Quota | null;
  creditBalanceKrw: number | null;
}) {
  // 프로모션·운영자가 넣은 크레딧: 주간 몫을 다 쓰면 이어서 쓴다
  const extra = !!creditBalanceKrw && <span className="muted">크레딧 {won(creditBalanceKrw)} 더 있어요</span>;

  if (weekly) {
    const used = weekly.limitKrw - weekly.remainingKrw;
    const pct = weekly.limitKrw > 0 ? Math.min(100, Math.round((used / weekly.limitKrw) * 100)) : 0;
    return (
      <p className="allowance">
        <span className="muted">이번 주 크레딧</span>
        <b className="figure">
          {won(weekly.remainingKrw)} <small>/ {won(weekly.limitKrw)}</small>
        </b>
        <span className="usage-meter" role="progressbar" aria-label="이번 주 쓴 크레딧" aria-valuemin={0} aria-valuemax={weekly.limitKrw} aria-valuenow={used}>
          <span style={{ width: `${pct}%` }} data-full={pct >= 100 || undefined} />
        </span>
        <span className="muted">수요일 12시 초기화</span>
        {extra}
      </p>
    );
  }

  if (!quota) return null;
  return (
    <p className="allowance">
      <span className="muted">이번 달 AI 시안</span>
      <b className="figure">{(quota.used + quota.reserved).toLocaleString('ko-KR')}장</b>
      {quota.reserved > 0 && <span className="muted">만드는 중 {quota.reserved}장 포함</span>}
      {extra}
    </p>
  );
}
