import { api, type Me } from '../../../core/api';
import { won, wonWhole } from '../../../core/labels';
import { Link, settingsUrl } from '../../../core/router';
import { Loaded, useLoad } from '../../../core/ui';
import { todayKST } from '../../../core/kstDate';

/** GET /me/usage 응답 중 이 그래프가 쓰는 칸 (daily = 한국 날짜별 확정 장수·청구 금액, 기록이 있는 날만) */
type Usage = { month: string; confirmed: { images: number; amountKrw: number }; daily: { date: string; images: number; amountKrw: number }[] };

// 이번 달 'YYYY-MM' (한국 시간): MonthStats와 같은 까닭으로 UTC가 아니라 KST로 구한다
const MONTH_FMT = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit' });

/**
 * 홈 '이번 달 사용량 추이': 날짜별 AI 시안 확정 장수를 막대로 (내 계정 단위 — 내가 대표인 작업실 전부의 합계).
 * 한 계열이라 범례 없이 제목이 이름을 말하고, 막대 하나하나에 마우스를 올리면 날짜·장수·금액이 뜬다 (data-tip).
 * 그림을 못 보는 사람에게는 같은 숫자를 숨긴 표로 준다. 대표인 작업실이 없으면(사용량을 볼 수 없는 사람) 칸째 숨긴다.
 * 칸 높이는 홈 격자가 정한다(남은 높이를 채운다): 위에 칸이 더 생기면 그래프 높이만 줄어든다
 */
export default function UsageTrend({ me }: { me: Me }) {
  const month = MONTH_FMT.format(new Date());
  // 작업실이 없는 새 계정도 0으로 보여 준다
  const owned = me.workspaces.length === 0 || me.workspaces.some((w) => w.role === 'OWNER');
  // 같은 주소를 MonthStats도 부른다: 동시에 나간 같은 요청은 api.ts가 하나로 합친다
  const usage = useLoad(() => (owned ? api.get<Usage>(`/me/usage?month=${month}`) : Promise.resolve(null)), [owned, month]);
  if (!owned) return null;

  const [y, m] = month.split('-').map(Number);
  const days = new Date(y, m, 0).getDate(); // 이번 달 날 수
  const today = todayKST();

  return (
    <section className="wing__box usage-trend" aria-labelledby="usage-trend-title">
      <div className="usage-trend__head">
        <h2 id="usage-trend-title" className="wing__title">
          이번 달 사용량
        </h2>
        {usage.data && (
          <p className="usage-trend__sum">
            <b>{usage.data.confirmed.images.toLocaleString('ko-KR')}장</b>
            <span>{wonWhole(usage.data.confirmed.amountKrw)}</span>
          </p>
        )}
        <Link to={settingsUrl('usage')} className="text-btn usage-trend__more">
          자세히
        </Link>
      </div>
      <Loaded state={usage} rows={2}>
        {(u) => {
          if (!u) return null;
          const byDay = new Map(u.daily.map((d) => [Number(d.date.slice(8, 10)), d]));
          const max = Math.max(1, ...u.daily.map((d) => d.images));
          const all = Array.from({ length: days }, (_, i) => i + 1);
          return (
            <>
              <div className="usage-trend__plot" aria-hidden="true">
                {/* 맨 위 눈금 = 이 달 가장 많이 쓴 날 (기록이 없으면 눈금 숫자를 두지 않는다) */}
                {u.daily.length > 0 && <span className="usage-trend__max">{max}장</span>}
                <div className="usage-trend__bars">
                  {all.map((d) => {
                    const v = byDay.get(d);
                    const iso = `${month}-${String(d).padStart(2, '0')}`;
                    const tip = v ? `${m}월 ${d}일 · ${v.images}장 · ${won(v.amountKrw)}` : `${m}월 ${d}일 · 사용 없음`;
                    return (
                      <span key={d} className={iso === today ? 'usage-trend__col is-today' : iso > today ? 'usage-trend__col is-future' : 'usage-trend__col'} data-tip={tip}>
                        <i style={{ height: v ? `${Math.max(4, (v.images / max) * 100)}%` : 0 }} />
                      </span>
                    );
                  })}
                </div>
                <div className="usage-trend__axis">
                  {all.map((d) => (
                    <span key={d}>{d === 1 || d % 5 === 0 || d === days ? d : ''}</span>
                  ))}
                </div>
              </div>
              {u.daily.length === 0 && <p className="muted usage-trend__empty">이번 달에 만든 AI 시안이 아직 없어요.</p>}
              {/* 화면 읽기용 표: 그림과 같은 숫자. 표 요소는 1px로 줄지 않아(줄 수만큼 높이를 가진다) 본문 아래로 삐져나와 스크롤을 만들었다: 숨김 상자로 감싼다 */}
              <div className="visually-hidden">
              <table>
                <caption>{m}월 날짜별 AI 시안 사용량</caption>
                <thead>
                  <tr>
                    <th>날짜</th>
                    <th>장수</th>
                    <th>금액</th>
                  </tr>
                </thead>
                <tbody>
                  {u.daily.map((d) => (
                    <tr key={d.date}>
                      <td>{d.date}</td>
                      <td>{d.images}</td>
                      <td>{won(d.amountKrw)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              </div>
            </>
          );
        }}
      </Loaded>
    </section>
  );
}
