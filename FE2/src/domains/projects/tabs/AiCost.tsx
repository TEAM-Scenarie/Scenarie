// 'AI 비용' 탭 (팀만): 이 프로젝트에서 확정된 AI 시안 생성의 장수·금액과, 계정 크레딧.
// 견적서를 쓸 때 '시안에 얼마 들었지?'를 바로 보려고 둔다. 금액은 광고주에게 보이지 않는다 (BE도 403)
import { api } from '../../../core/api';
import { day, won, wonWhole, type WeeklyCredit } from '../../../core/labels';
import { Allowance } from './Allowance';
import { Loaded, useLoad } from '../../../core/ui';
import type { Ctx } from '../Project';

export type AiCost = {
  images: number;
  freeImages: number;
  amountKrw: number | null; // 금액·단가는 매니저 이상에게만, 담당자에게는 null (BE quote.service.ts aiCost)
  creditKrw: number | null; // amountKrw 중 크레딧으로 낸 금액
  costKrw: number | null; // 공급사 원가. 매니저 이상에게만 오고 담당자에게는 null (BE quote.service.ts aiCost)
  versions: {
    draftId: string;
    draftTitle: string;
    versionId: string;
    version: number;
    createdAt: string;
    model: string | null;
    images: number;
    unitPriceKrw: number | null;
    amountKrw: number | null;
    costKrw: number | null;
  }[];
  weeklyCredit: WeeklyCredit | null; // 대표 계정의 이번 주 기본 제공 크레딧 (없으면 null)
  creditBalanceKrw: number | null; // 대표 계정의 지금 크레딧 잔액
  quota: { month: string; used: number; reserved: number; free: number } | null;
};

export default function AiCostTab({ ctx }: { ctx: Ctx }) {
  const pid = ctx.project.id;
  const cost = useLoad(() => api.get<AiCost>(`/projects/${pid}/ai-cost`), [pid]);
  return (
    <Loaded state={cost} rows={3}>
      {(c) => (
        <div className="stack-lg">
          <div className="ai-cost__sum">
            <p>
              <span className="muted">시안</span>
              <b className="figure">{c.images.toLocaleString('ko-KR')}장</b>
              {c.freeImages > 0 && <span className="muted">무료 {c.freeImages}장 포함</span>}
            </p>
            {/* 금액은 매니저 이상에게만 온다: 담당자에게는 장수만 보인다 */}
            {c.costKrw !== null && c.amountKrw !== null && (
              <p>
                <span className="muted">원가</span>
                <b className="figure">{won(c.costKrw)}</b>
                <span className="muted">
                  청구 금액 {won(c.amountKrw)}
                  {(c.creditKrw ?? 0) > 0 && ` · 크레딧 ${wonWhole(c.creditKrw ?? 0)}`}
                </span>
              </p>
            )}
            {/* 주간 크레딧이 있으면 크레딧 중심, 없으면 이번 달 장수 (Allowance.tsx) */}
            <Allowance weekly={c.weeklyCredit} quota={c.quota} creditBalanceKrw={c.creditBalanceKrw} />
            {/* 빈 안내는 요약 카드 안 한 줄로: 카드 밖 큰 빈 상자로 두면 견적서 옆 날개에서 떠 보였다 */}
            {c.versions.length === 0 && <p className="muted ai-cost__empty">아직 만든 AI 시안이 없어요. 시안 탭에서 만들면 장수와 비용이 여기에 보여요.</p>}
          </div>
          {c.versions.length === 0 ? null : (
            // 휴대폰에서는 표가 넘치므로 가로로만 밀어 본다 (본문은 넘치지 않게)
            <div className="table-scroll">
              <table className="table">
                <thead>
                  <tr>
                    <th>시안</th>
                    <th>모델</th>
                    <th>만든 날</th>
                    <th className="num">장수</th>
                    {c.costKrw !== null && <th className="num">원가</th>}
                    {c.amountKrw !== null && <th className="num">청구</th>}
                  </tr>
                </thead>
                <tbody>
                  {c.versions.map((v) => (
                    <tr key={v.versionId}>
                      <td>
                        {v.draftTitle} <span className="muted">{v.version}버전</span>
                      </td>
                      <td>{v.model ?? '-'}</td>
                      <td>{day(v.createdAt)}</td>
                      <td className="num">{v.images}</td>
                      {c.costKrw !== null && <td className="num">{v.costKrw === null ? '-' : won(Math.round(v.costKrw))}</td>}
                      {v.amountKrw !== null && <td className="num">{won(v.amountKrw)}</td>}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </Loaded>
  );
}
