import { useEffect, useRef, useState, type ReactNode } from 'react';
import { ApiError, api, blob } from '../../core/api';
import { dayTime, lastDay, won, wonWhole, type Grant, type WeeklyCredit } from '../../core/labels';
import { Link, setQuery, useLocation } from '../../core/router';
import { Empty, ErrorLine, I, Icon, IconButton, Loaded, useAction, useLoad, PageHead } from '../../core/ui';
import { SubscriptionLine } from './Billing';
import { PlanPill } from './LicenseBadge';
import { download as saveFile } from '../../core/platform';

type Usage = {
  month: string;
  // images = 만든 장수 전체, freeImages = 그중 코드 혜택으로 무료였던 장수, amountKrw = 낼 금액(유료 장수만)
  // creditKrw = amountKrw 중 크레딧으로 낸 금액
  confirmed: { images: number; freeImages: number; amountKrw: number; creditKrw: number };
  creditBalanceKrw: number; // 지금 크레딧 잔액 (주간 무료 크레딧 다음으로 AI 시안 비용을 여기서 낸다)
  weeklyCredit: WeeklyCredit | null; // FREE 주간 무료 크레딧
  released: { images: number };
  quota: { used: number; reserved: number; free: number };
  plan: { unitPriceKrw: number; discountPercent: number };
  // workspace: 프로젝트의 작업실 (계정 합계라 내가 대표인 작업실 여러 곳이 섞인다)
  byProject: { projectId: string; title: string; workspace: { id: string; name: string } | null; images: number; freeImages: number; amountKrw: number }[];
};

/**
 * 이번 달 'YYYY-MM' (한국 시간). BE 사용량의 달은 한국 시간 기준(매월 1일 00:00 KST)이라,
 * UTC(toISOString)로 구하면 매달 1일 0~9시에 지난달이 보이고 달 고르기 max에 막혀 이번 달을 고를 수 없다.
 * sv-SE는 날짜를 'YYYY-MM' 꼴로 써 주는 로캘이라 그대로 쓴다
 */
// 포맷터는 한 번만 만든다 (#8-3: 렌더마다 Intl.DateTimeFormat을 새로 만들었다)
const MONTH_FMT = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit' });
const thisMonth = () => MONTH_FMT.format(new Date());
/** 'YYYY-MM'에서 n달 앞뒤로 */
const shiftMonth = (m: string, n: number) => {
  const d = new Date(Number(m.slice(0, 4)), Number(m.slice(5)) - 1 + n, 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
};

/**
 * 설정창 항목. usage = 내 계정의 달별 AI 시안 사용량 (요금제는 계정 단위라 내가 대표인 작업실 전부의 합계, 내 설정)
 */
export default function Money({ part }: { part: 'usage' }) {
  const { query } = useLocation();
  // 주소의 month는 누구나 바꿀 수 있다: 형식이 틀리면 이번 달로 ('x년 NaN월'과 실패하는 요청이 나갔다, #13-9)
  const asked = query.get('month');
  const month = asked && /^\d{4}-(0[1-9]|1[0-2])$/.test(asked) ? asked : thisMonth();
  // 보이는 항목의 것만 받는다
  const usage = useLoad(() => (part === 'usage' ? api.get<Usage>(`/me/usage?month=${month}`) : Promise.resolve(null)), [month, part]);
  // 코드로 받은 혜택 (BE GET /me/benefits). 혜택 API가 없는 옛 서버(404)면 없는 것으로 본다
  const benefits = useLoad(
    () =>
      part === 'usage'
        ? api.get<Grant[]>('/me/benefits').catch((e: unknown) => {
            if (e instanceof ApiError && e.status === 404) return [];
            throw e;
          })
        : Promise.resolve([]),
    [part],
  );
  return (
    <div className="container stack-xl">
      {/* 사용량 제목 옆에 내 계정의 판 (판이 단가·기본 제공 크레딧을 정한다).
          달 넘기기: ‹ 2026년 11월 › (홈 달력과 같은 방식). 이번 달 뒤로는 갈 수 없고, 이번 달로 오면 주소에서 month를 지운다 */}
      <PageHead
        title="사용량"
        badge={part === 'usage' && <PlanPill />}
        lead="내가 대표인 작업실 전체의 AI 시안 사용량이에요."
        actions={part === 'usage' && (
          <div className="money-month" role="group" aria-label="월 선택">
            <IconButton icon={I.chevronLeft} label="지난달" onClick={() => setQuery('month', shiftMonth(month, -1))} />
            <MonthPicker month={month} onPick={(m) => setQuery('month', m >= thisMonth() ? null : m)} />
            <IconButton
              icon={I.chevronRight}
              label="다음 달"
              disabled={month >= thisMonth()}
              onClick={() => {
                const next = shiftMonth(month, 1);
                setQuery('month', next >= thisMonth() ? null : next);
              }}
            />
          </div>
        )}
      />

      {/* PRO 구독 한 줄 (다음 결제·밀림). 구독이 없으면 아무것도 보이지 않는다 */}
      {part === 'usage' && <SubscriptionLine />}

      {part === 'usage' && (
        <Loaded state={usage} rows={3}>
          {(u) => u && <UsageBody u={u} month={month} benefits={benefits.data ?? []} csv={<CsvButton month={month} />} />}
        </Loaded>
      )}


    </div>
  );
}

/** 0~100 막대 (주간 크레딧·프로젝트 비율). 그림 없이 CSS 폭만: 숫자는 막대 옆 글자로 따로 보인다 */
function Meter({ value, max, label, warn = false }: { value: number; max: number; label: string; warn?: boolean }) {
  const pct = max > 0 ? Math.min(100, Math.max(0, (value / max) * 100)) : 0;
  return (
    <div className="usage-meter" role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={max} aria-valuenow={value}>
      {/* 크레딧을 다 썼을 때만 빨강 (프로젝트 비중 막대는 1등이 늘 100%라 빨강이면 안 된다) */}
      <span style={{ width: `${pct}%` }} data-full={(warn && pct >= 100) || undefined} />
    </div>
  );
}

/** 막대 바로 위 오른쪽의 쓴 비율 ('3% 사용'). 막대만으로는 얇은 끝이 몇 %인지 안 읽혔다 */
function Pct({ value, max }: { value: number; max: number }) {
  const pct = max > 0 ? Math.min(100, Math.round((value / max) * 100)) : 0;
  return <p className="usage-hero__pct">{pct}% 사용</p>;
}

/** 다음 초기화까지: '2일 5시간 남음'. 화면을 연 순간 기준 (몇 분 차이는 문제 없어 다시 그리지 않는다) */
function until(iso: string) {
  const h = Math.max(0, Math.floor((new Date(iso).getTime() - Date.now()) / 3_600_000));
  return h >= 24 ? `${Math.floor(h / 24)}일 ${h % 24}시간 남음` : h > 0 ? `${h}시간 남음` : '곧 초기화';
}

/**
 * 사용량 본문. 한눈에 "얼마 썼고 얼마 남았나"가 보이게 위에서 아래로:
 *   1) 큰 카드: 이번 주 크레딧 — 남은 금액을 크게, 막대로 쓴 만큼 (주간 크레딧이 없는 판은 카드 없이 작은 칸만. 월 한도는 없다)
 *   2) 작은 칸 한 줄: 만든 장수·이용 금액 (+ 있을 때만 무료 장수·크레딧 사용·혜택)
 *   3) 프로젝트별: 어디에 많이 썼는지 막대로
 *   4) 자세한 내역(한 줄씩·CSV)은 접어 둔다 — 대부분은 1~3만 본다
 * [왜 다시 만들었나] 예전엔 숫자 다섯 개를 같은 크기로 쌓아 무엇이 중요한지 안 보였고, 같은 말을 문장으로 한 번 더 했다
 */
function UsageBody({ u, month, benefits, csv }: { u: Usage; month: string; benefits: Grant[]; csv: ReactNode }) {
  const isNow = month === thisMonth();
  const w = isNow ? u.weeklyCredit : null; // 주간 크레딧은 '지금'의 값이라 지난달을 볼 때는 보이지 않는다
  const q = u.quota;
  const live = benefits.filter((g) => g.status === 'active');
  const top = Math.max(1, ...u.byProject.map((p) => p.amountKrw || p.images));
  return (
    <section className="stack-lg" aria-label={`${Number(u.month.slice(5))}월 사용량`}>
      {w ? (
        <div className="usage-hero">
          <div className="usage-hero__row">
            <span className="usage-hero__label">이번 주 크레딧</span>
            <span className="muted">수요일 12시 초기화 · {until(w.resetsAt)}</span>
          </div>
          <p className="usage-hero__big">
            {wonWhole(w.remainingKrw)} <small>/ {wonWhole(w.limitKrw)}</small>
          </p>
          <Pct value={w.limitKrw - w.remainingKrw} max={w.limitKrw} />
          <Meter value={w.limitKrw - w.remainingKrw} max={w.limitKrw} label="이번 주 쓴 크레딧" warn />
          {u.creditBalanceKrw > 0 && <p className="muted">추가 크레딧 {wonWhole(u.creditBalanceKrw)}도 있어요. 주간 크레딧을 다 쓰면 이어서 써요.</p>}
        </div>
      ) : null}

      <ul className="plain usage-chips">
        <li>
          <span>만든 장수</span>
          <b>{u.confirmed.images}장</b>
        </li>
        <li>
          <span>이용 금액</span>
          <b>{won(u.confirmed.amountKrw)}</b>
        </li>
        {u.confirmed.freeImages > 0 && (
          <li>
            <span>무료 처리</span>
            <b>{u.confirmed.freeImages}장</b>
          </li>
        )}
        {u.confirmed.creditKrw > 0 && (
          <li>
            <span>크레딧으로 낸 금액</span>
            <b>{wonWhole(u.confirmed.creditKrw)}</b>
          </li>
        )}
        {isNow && q.reserved > 0 && (
          <li>
            <span>만드는 중</span>
            <b>{q.reserved}장</b>
          </li>
        )}
        {!w && u.creditBalanceKrw > 0 && (
          <li>
            <span>남은 크레딧</span>
            <b>{wonWhole(u.creditBalanceKrw)}</b>
          </li>
        )}
      </ul>

      {/* 코드 혜택: 지금 쓰는 것만 작은 칩으로 (끝난 혜택은 굳이 보이지 않는다) */}
      {live.length > 0 && (
        <ul className="plain usage-benefits" aria-label="코드 혜택">
          {live.map((g) => (
            <li key={g.id} className="chip">
              <Icon d={GRANT_ICON[g.type]} />
              {g.label}
              {g.remaining !== null ? ` · ${g.remaining}장 남음` : g.endsAt ? ` · ${lastDay(g.endsAt)}까지` : ''}
            </li>
          ))}
        </ul>
      )}

      {u.byProject.length > 0 ? (
        <section className="quote-card stack-sm" aria-labelledby="usage-by-project">
          <h3 id="usage-by-project" className="usage-h">프로젝트별</h3>
          <ul className="plain usage-projects">
            {u.byProject.map((p) => (
              <li key={p.projectId}>
                {/* 많이 쓴 프로젝트로 바로 들어가 보게 링크로 둔다. 주소가 바뀌면 ?settings가 빠져 설정창이 닫힌다 */}
                <div className="usage-projects__name">
                  <Link to={`/projects/${p.projectId}`}>{p.title}</Link>
                  {p.workspace && <small className="muted">{p.workspace.name}</small>}
                </div>
                <Meter value={p.amountKrw || p.images} max={top} label={`${p.title} 비중`} />
                <div className="usage-projects__num">
                  {p.images}장{p.freeImages > 0 && <small className="muted"> (무료 {p.freeImages})</small>} · <b>{won(p.amountKrw)}</b>
                </div>
              </li>
            ))}
          </ul>
        </section>
      ) : (
        <Empty title="이 달에 만든 시안이 없어요" line="시안 탭에서 AI 시안을 만들면 사용 내역이 여기에 표시돼요." />
      )}

      {/* key=달: 달을 바꾸면 접힌 새 목록으로 (다시 펼칠 때 그 달 것을 읽는다) */}
      {u.byProject.length > 0 && <Entries key={month} month={month} csv={csv} />}
    </section>
  );
}

/** CSV 받기. CSV는 로그인 헤더가 필요해서 링크 대신 받아서 저장한다 */
function CsvButton({ month }: { month: string }) {
  const csv = useAction();
  const download = () =>
    csv.run(async () => {
      const file = await blob(`/me/usage/entries.csv?month=${month}`);
      saveFile(file, `사용량-${month}.csv`); // core/platform.ts (데스크톱 앱 대비)
    });
  return (
    <div>
      <button type="button" className="btn btn--quiet btn--small" onClick={download} disabled={csv.busy}>
        <Icon d={I.download} />
        CSV로 받기
      </button>
      {csv.error && <ErrorLine text={csv.error} />}
    </div>
  );
}

type Entry = {
  createdAt: string;
  type: 'RESERVE' | 'CONFIRM' | 'RELEASE';
  quantity: number;
  freeQuantity: number;
  billedAmountKrw: number;
  promptAmountKrw: number; // 그중 자료 프롬프트 변환 AI 금액
  project: { id: string; title: string };
  draft: { title: string };
  draftVersion: { version: number };
};
const ENTRY_TYPE: Record<Entry['type'], string> = { RESERVE: '만드는 중', CONFIRM: '만듦', RELEASE: '돌려받음' };
// 한 쪽에 5줄: 창 안에서 스크롤 없이 보이게 하고, 나머지는 < > 로 넘긴다
const ENTRY_SIZE = 5;

/**
 * 한 줄씩 보는 사용 내역 (GET /me/usage/entries, 최신부터 5줄씩 쪽 넘김). CSV를 받지 않고 화면에서 바로 확인하게.
 * 펼칠 때 처음 읽는다: 대부분은 위 프로젝트별 합계만 보므로 매번 받지 않는다
 */
function Entries({ month, csv }: { month: string; csv: ReactNode }) {
  const [open, setOpen] = useState(false);
  const [rows, setRows] = useState<Entry[]>([]);
  const [total, setTotal] = useState(0);
  const act = useAction();
  // 지금 보는 쪽 번호 (1부터). 쪽마다 그 쪽 줄만 받아 바꿔 끼운다.
  // shortcut: 쪽 번호(offset) 방식이라 이번 달을 보는 중에 새 줄이 생기면 다음 쪽에 같은 줄이 한 번 더 보일 수 있다. 커서(before=) API가 생기면 바꾼다
  const [page, setPage] = useState(0);
  // 꽉 찬 5줄 쪽의 높이를 기억해 줄이 적은 쪽에서도 그 높이를 지킨다: 쪽을 넘길 때 창 높이·스크롤이 들썩이지 않게
  const box = useRef<HTMLDivElement>(null);
  const [fullH, setFullH] = useState(0);
  useEffect(() => {
    const h = box.current?.offsetHeight ?? 0;
    if (rows.length === ENTRY_SIZE && h > fullH) setFullH(h);
  }, [rows, fullH]);
  const load = (next: number) =>
    act.run(async () => {
      const r = await api.list<Entry>(`/me/usage/entries?month=${month}&page=${next}&size=${ENTRY_SIZE}`);
      setRows(r.data);
      setPage(next);
      setTotal(r.meta?.total ?? r.data.length);
    });
  return (
    <details
      className="disclosure"
      open={open}
      onToggle={(e) => {
        const now = e.currentTarget.open;
        setOpen(now);
        if (now && rows.length === 0) load(1);
      }}
    >
      <summary>자세한 내역</summary>
      {rows.length > 0 && (
        <div ref={box} style={{ minHeight: fullH || undefined }}>
        <table className="table money-entries">
          <thead>
            <tr>
              <th scope="col">언제</th>
              <th scope="col">시안</th>
              <th scope="col">상태</th>
              <th scope="col" className="num">
                장수
              </th>
              <th scope="col" className="num">
                금액
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((e, i) => (
              <tr key={`${e.createdAt}-${e.type}-${i}`}>
                <td>{dayTime(e.createdAt)}</td>
                <td className="money-entries__what" title={`${e.draft.title} ${e.draftVersion.version}번째 · ${e.project.title}`}>
                  <span>
                    {e.draft.title} {e.draftVersion.version}번째
                  </span>
                  <small className="muted">{e.project.title}</small>
                </td>
                <td>{ENTRY_TYPE[e.type]}</td>
                <td className="num">
                  {e.quantity}장{e.freeQuantity > 0 && ` (무료 ${e.freeQuantity})`}
                </td>
                <td className="num" title={e.type === 'CONFIRM' && e.promptAmountKrw > 0 ? `자료 프롬프트 변환 AI ${won(e.promptAmountKrw)} 포함` : undefined}>
                  {e.type === 'CONFIRM' ? won(e.billedAmountKrw) : '-'}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        </div>
      )}
      {act.error && <ErrorLine text={act.error} />}
      {total > ENTRY_SIZE && (
        <div className="pager">
          <button type="button" className="icon-btn" aria-label="이전 쪽" title="이전 쪽" disabled={act.busy || page <= 1} onClick={() => load(page - 1)}>
            <Icon d={I.chevronLeft} />
          </button>
          <span className="muted">
            {page} / {Math.ceil(total / ENTRY_SIZE)}
          </span>
          <button type="button" className="icon-btn" aria-label="다음 쪽" title="다음 쪽" disabled={act.busy || page * ENTRY_SIZE >= total} onClick={() => load(page + 1)}>
            <Icon d={I.chevronRight} />
          </button>
        </div>
      )}
      {csv}
    </details>
  );
}

/** 혜택 아이콘: 무료 = 반짝임, 할인 = 가격표, 크레딧 = 영수증 */
export const GRANT_ICON: Record<Grant['type'], string> = { FREE_IMAGES: I.sparkles, PRICE_DISCOUNT: I.tag, CREDIT: I.receipt };

/**
 * '2026년 11월' 글자를 누르면 뜨는 달 고르기: 위에 ‹ 연도 ›, 아래 1~12월 칸. 이번 달 뒤는 고를 수 없다.
 * 여러 달 전으로 갈 때 ‹를 여러 번 누르지 않게. 바깥을 누르거나 Esc면 닫히고 글자 단추로 돌아간다
 */
function MonthPicker({ month, onPick }: { month: string; onPick: (m: string) => void }) {
  const [open, setOpen] = useState(false);
  const [year, setYear] = useState(Number(month.slice(0, 4)));
  const wrap = useRef<HTMLDivElement>(null);
  const btn = useRef<HTMLButtonElement>(null);
  const now = thisMonth();
  const nowYear = Number(now.slice(0, 4));
  useEffect(() => {
    if (!open) return;
    const outside = (e: PointerEvent) => !wrap.current?.contains(e.target as Node) && setOpen(false);
    addEventListener('pointerdown', outside);
    return () => removeEventListener('pointerdown', outside);
  }, [open]);
  const close = () => {
    setOpen(false);
    btn.current?.focus();
  };
  return (
    <div className="money-pick" ref={wrap}>
      <button
        ref={btn}
        type="button"
        className="money-month__label"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-live="polite"
        onClick={() => {
          setYear(Number(month.slice(0, 4)));
          setOpen((o) => !o);
        }}
      >
        {month.slice(0, 4)}년 {Number(month.slice(5))}월
      </button>
      {open && (
        <div
          className="money-pick__pop"
          role="dialog"
          aria-label="연도와 월 선택"
          onKeyDown={(e) => {
            if (e.key !== 'Escape') return;
            e.preventDefault();
            e.stopPropagation(); // 설정창(dialog)까지 닫지 않게
            close();
          }}
        >
          <div className="money-pick__year">
            <IconButton icon={I.chevronLeft} label="작년" onClick={() => setYear(year - 1)} />
            <b aria-live="polite">{year}년</b>
            <IconButton icon={I.chevronRight} label="내년" disabled={year >= nowYear} onClick={() => setYear(year + 1)} />
          </div>
          <div className="money-pick__months">
            {Array.from({ length: 12 }, (_, i) => {
              const m = `${year}-${String(i + 1).padStart(2, '0')}`;
              return (
                <button
                  key={m}
                  type="button"
                  className="money-pick__month"
                  aria-pressed={m === month}
                  disabled={m > now}
                  onClick={() => {
                    onPick(m);
                    close();
                  }}
                >
                  {i + 1}월
                </button>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
