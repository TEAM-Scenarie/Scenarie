import { useNavigationGuard } from '../../../core/useNavigationGuard';
import { leavesProject } from '../../../core/navigation';
// '견적서' 탭: 팀이 쓰고 광고주에게 보내는 견적서 (프로젝트마다 하나).
//   팀: 제목·항목(이름·수량·단가)·메모·부가세 포함 여부를 쓰고 저장(초안) → '광고주에게 보내기'.
//       'AI 시안 비용 넣기'는 AI 비용 탭의 합계를 한 줄로 채운다 (장수 × 평균 단가가 아니라 1식 × 합계: 단가가 섞여도 금액이 맞게).
//   광고주: 보낸 견적서만 읽는다 (보내기 전 초안은 BE가 null로 준다). 보낸 뒤 팀이 고치면 다시 보낼 때까지 광고주에게서 숨는다.
// 금액·합계는 화면에서 미리 보여 주기만 하고, 저장 값은 서버가 다시 센다 (quote.rules.ts와 같은 식: 부가세 10% 반올림)
import { useRefreshOnFocus } from '../../../core/useRefreshOnFocus';
import { useEffect, useState } from 'react';
import { warnBeforeLeave } from '../../../core/platform';
import { api } from '../../../core/api';
import { day, won } from '../../../core/labels';
import { ConfirmButton, Empty, ErrorLine, Field, I, Icon, Loaded, useAction, useLoad } from '../../../core/ui';
import type { Ctx } from '../Project';
import AiCostPanel, { type AiCost } from './AiCost';

type Item = { name: string; qty: number; unitPriceKrw: number };
type Quote = {
  title: string;
  items: (Item & { amountKrw: number })[];
  note: string | null;
  vatIncluded: boolean;
  supplyKrw: number;
  vatKrw: number;
  totalKrw: number;
  updatedAt: string;
  sentAt: string | null;
};

/** 화면 미리보기용 합계. 서버(quote.rules.ts quoteTotals)와 같은 식 */
function totals(items: Item[], vatIncluded: boolean) {
  const supply = items.reduce((s, i) => s + i.qty * i.unitPriceKrw, 0);
  const vat = vatIncluded ? 0 : Math.round(supply * 0.1);
  return { supply, vat, total: supply + vat };
}

export default function QuoteTab({ ctx }: { ctx: Ctx }) {
  const pid = ctx.project.id;
  const quote = useLoad(() => api.get<Quote | null>(`/projects/${pid}/quote`), [pid]);
  // 팀이 견적서를 보내면(quote.sent) 광고주 화면도 새로 고침 없이 받게: 이 프로젝트의 실시간 신호·탭 복귀 때 다시 읽는다
  useRefreshOnFocus(quote.reload, { projectId: pid });
  return (
    <Loaded state={quote} rows={4}>
      {(q) =>
        ctx.isClient ? (
          q ? (
            <div className="quote-card">
              <QuoteView q={q} to={ctx.project.clientName} from={ctx.project.workspace?.name} />
            </div>
          ) : (
            <Empty title="아직 받은 견적서가 없어요" line="제작팀이 견적서를 보내면 여기에서 볼 수 있어요." />
          )
        ) : (
          // 넓은 화면: 왼쪽에 AI 비용(견적에 넣을 금액을 보면서), 오른쪽에 견적서. 좁은 화면에서는 위아래로 쌓인다
          <div className="quote-layout">
            <aside className="quote-card quote-aicost" aria-label="AI 비용">
              <h3 className="quote-aicost__title">
                <Icon d={I.image} />
                AI 비용
              </h3>
              <AiCostPanel ctx={ctx} />
            </aside>
            <div className="quote-card">
              <QuoteEditor key={pid} ctx={ctx} q={q} onSaved={quote.reload} />
            </div>
          </div>
        )
      }
    </Loaded>
  );
}

/** 읽기 전용 견적서 (광고주, 그리고 팀의 '보낸 모습' 미리보기). 인쇄하면 이 부분만 종이에 맞게 나온다 */
function QuoteView({ q, to, from }: { q: Quote; to?: string | null; from?: string | null }) {
  return (
    <article className="quote-sheet receipt stack">
      <header className="receipt__head">
        <h3 className="receipt__title">{q.title}</h3>
        <ReceiptMeta date={q.sentAt ?? q.updatedAt} to={to} from={from} />
      </header>
      <div className="table-scroll">
        <table className="table receipt__table">
          <thead>
            <tr>
              <th>항목</th>
              <th className="num">수량</th>
              <th className="num">단가</th>
              <th className="num">금액</th>
            </tr>
          </thead>
          <tbody>
            {q.items.map((i, n) => (
              <tr key={n}>
                <td>{i.name}</td>
                <td className="num">{i.qty.toLocaleString('ko-KR')}</td>
                <td className="num">{won(i.unitPriceKrw)}</td>
                <td className="num">{won(i.amountKrw)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <Sum supply={q.supplyKrw} vat={q.vatKrw} total={q.totalKrw} vatIncluded={q.vatIncluded} />
      {q.note && <p className="quote-sheet__note">{q.note}</p>}
    </article>
  );
}

/** 영수증 머리의 날짜·받는 곳·보내는 곳 한 줄 */
function ReceiptMeta({ date, to, from }: { date: string; to?: string | null; from?: string | null }) {
  return (
    <dl className="receipt__meta">
      <dt>날짜</dt>
      <dd>{day(date)}</dd>
      {to && (
        <>
          <dt>받는 곳</dt>
          <dd>{to}</dd>
        </>
      )}
      {from && (
        <>
          <dt>보내는 곳</dt>
          <dd>{from}</dd>
        </>
      )}
    </dl>
  );
}

function Sum({ supply, vat, total, vatIncluded }: { supply: number; vat: number; total: number; vatIncluded: boolean }) {
  return (
    <dl className="quote-sum receipt__sum">
      <dt>{vatIncluded ? '합계 (부가세 포함)' : '공급가'}</dt>
      <dd className="figure">{won(supply)}</dd>
      {!vatIncluded && (
        <>
          <dt>부가세 10%</dt>
          <dd className="figure">{won(vat)}</dd>
        </>
      )}
      <dt className="quote-sum__total">총액</dt>
      <dd className="figure quote-sum__total">{won(total)}</dd>
    </dl>
  );
}

function QuoteEditor({ ctx, q: incoming, onSaved }: { ctx: Ctx; q: Quote | null; onSaved: () => void }) {
  const [q, setQ] = useState(incoming);
  const [seen, setSeen] = useState(incoming);
  const pid = ctx.project.id;
  const [title, setTitle] = useState(q?.title ?? `${ctx.project.title} 견적서`);
  const [items, setItems] = useState<Item[]>(
    q?.items.map(({ name, qty, unitPriceKrw }) => ({ name, qty, unitPriceKrw })) ?? [{ name: '', qty: 1, unitPriceKrw: 0 }],
  );
  const [note, setNote] = useState(q?.note ?? '');
  const [vatIncluded, setVatIncluded] = useState(q?.vatIncluded ?? true);
  const save = useAction();
  const send = useAction();
  const fill = useAction();
  const t = totals(items, vatIncluded);
  const edit = (n: number, patch: Partial<Item>) => setItems(items.map((it, i) => (i === n ? { ...it, ...patch } : it)));
  const body = () => ({ title, items, note, vatIncluded });
  const readOnly = !ctx.canWrite;
  const busy = save.busy || send.busy || fill.busy;
  const locked = readOnly || busy;
  const [initial, setInitial] = useState(() => JSON.stringify(body()));
  const dirty = JSON.stringify(body()) !== initial;
  useNavigationGuard(dirty || busy, to => leavesProject(to, pid, "quote"));
  const accept = (next: Quote | null) => {
    const value = {
      title: next?.title ?? `${ctx.project.title} 견적서`,
      items: next?.items.map(({ name, qty, unitPriceKrw }) => ({ name, qty, unitPriceKrw })) ?? [{ name: '', qty: 1, unitPriceKrw: 0 }],
      note: next?.note ?? '',
      vatIncluded: next?.vatIncluded ?? true,
    };
    setQ(next);
    setTitle(value.title);
    setItems(value.items);
    setNote(value.note);
    setVatIncluded(value.vatIncluded);
    setInitial(JSON.stringify(value));
  };
  // 갱신이 시작된 뒤 글을 쓰기 시작해도 늦게 온 응답으로 폼을 다시 만들지 않는다.
  if (seen !== incoming) {
    setSeen(incoming);
    if (!dirty && !busy) accept(incoming);
  }
  useEffect(() => dirty ? warnBeforeLeave() : undefined, [dirty]);

  return (
    <form
      className="receipt stack-lg"
      onSubmit={(e) => {
        e.preventDefault();
        if (locked) return;
        save.run(async () => {
          accept(await api.put<Quote>(`/projects/${pid}/quote`, body()));
          onSaved();
        });
      }}
    >
      {/* 지금 상태를 한 줄로: 보냈는지, 고친 뒤 다시 보내야 하는지 */}
      <p className="muted" role="status">
        {dirty ? '변경한 내용은 아직 저장하지 않았어요. 저장한 뒤 다시 보내야 광고주가 확인할 수 있어요.' : !q ? '아직 저장하지 않았어요.' : q.sentAt ? `${day(q.sentAt)}에 광고주에게 보냈어요.` : '저장했어요. 광고주에게는 아직 보이지 않아요.'}
      </p>
      {dirty && seen?.updatedAt !== q?.updatedAt && (
        <div className="notice">
          <p>다른 곳에서 견적서가 바뀌었어요. 작성 중인 내용은 유지했어요. 저장하면 지금 내용으로 덮어써요.</p>
          <ConfirmButton label="최신 내용 불러오기" question="작성 중인 내용을 버리고 최신 견적서를 불러올까요?" confirmLabel="불러오기" disabled={locked} onConfirm={async () => accept(seen)} />
        </div>
      )}
      <header className="receipt__head">
        <input className="receipt__title receipt__input" aria-label="견적서 제목" value={title} onChange={(e) => setTitle(e.target.value)} maxLength={200} required disabled={locked} />
        <ReceiptMeta date={q?.sentAt ?? new Date().toISOString()} to={ctx.project.clientName} />
      </header>
      <fieldset className="field quote-items receipt__items">
        <legend className="receipt__sr">항목</legend>
        <div className="quote-item receipt__cols" aria-hidden="true">
          <span>품목</span>
          <span className="num">수량</span>
          <span className="num">단가</span>
          <span className="num">금액</span>
          <span />
        </div>
        {items.map((it, n) => (
          <div key={n} className="quote-item receipt__row">
            <input className="receipt__input" aria-label={`${n + 1}번 항목 이름`} placeholder="예: 촬영 1일" value={it.name} onChange={(e) => edit(n, { name: e.target.value })} maxLength={100} required disabled={locked} />
            {/* 좁은 화면은 칸 이름 줄을 숨기므로 칸 앞에 작은 이름(data-label)을 보인다 (app.css .receipt__cell) */}
            <span className="receipt__cell" data-label="수량">
              <input className="receipt__input num" aria-label={`${n + 1}번 수량`} type="number" inputMode="numeric" min={1} max={100000} value={it.qty} onChange={(e) => edit(n, { qty: Math.trunc(Number(e.target.value)) })} required disabled={locked} />
            </span>
            <span className="receipt__cell" data-label="단가">
              <input
                className="receipt__input num"
                aria-label={`${n + 1}번 단가 (원)`}
                aria-describedby="quote-price-help"
                // 쉼표를 붙여 보인다(500,000). number 칸은 쉼표를 못 보여 글자 칸으로 두고, 숫자만 골라 읽는다 (원 단위라 소수점 없음)
                type="text"
                inputMode="numeric"
                value={it.unitPriceKrw.toLocaleString('ko-KR')}
                onChange={(e) => edit(n, { unitPriceKrw: Math.min(Number(e.target.value.replace(/\D/g, '').slice(0, 11)) || 0, 10_000_000_000) })}
                required
                disabled={locked}
              />
            </span>
            <span className="figure quote-item__amount">{won(it.qty * it.unitPriceKrw)}</span>
            {!readOnly && (
              <button type="button" className="icon-btn" aria-label={`${n + 1}번 항목 빼기`} onClick={() => setItems(items.filter((_, i) => i !== n))} disabled={locked || items.length === 1}>
                <Icon d={I.close} />
              </button>
            )}
          </div>
        ))}
        {!readOnly && (
          <div className="quote-items__add">
            <button type="button" className="btn btn--quiet" onClick={() => setItems([...items, { name: '', qty: 1, unitPriceKrw: 0 }])} disabled={locked || items.length >= 50}>
              <Icon d={I.plus} />
              항목 추가
            </button>
            <button
              type="button"
              className="btn btn--quiet"
              disabled={locked || (items.length >= 50 && !items.some(i => i.name.startsWith('AI 시안 제작')))}
              onClick={() =>
                fill.run(async () => {
                  const c = await api.get<AiCost>(`/projects/${pid}/ai-cost`);
                  const line = { name: `AI 시안 제작 (${c.images}장)`, qty: 1, unitPriceKrw: c.amountKrw ?? 0 }; // 담당자에게는 금액이 오지 않아 0 (직접 적는다)
                  // 이미 넣은 AI 시안 줄이 있으면 새로 더하지 않고 그 줄을 지금 금액으로 바꾼다 (두 번 눌러 두 줄이 되지 않게)
                  const at = items.findIndex((i) => i.name.startsWith('AI 시안 제작'));
                  const blank = items.length === 1 && !items[0].name && !items[0].unitPriceKrw;
                  setItems(at >= 0 ? items.map((i, n) => (n === at ? line : i)) : blank ? [line] : [...items, line]);
                })
              }
            >
              <Icon d={I.image} />
              AI 시안 비용 넣기
            </button>
          </div>
        )}
        {!readOnly && <p className="muted" id="quote-price-help">항목은 50개까지, 단가는 100억원까지 입력할 수 있어요.</p>}
        {fill.error && <ErrorLine text={fill.error} />}
      </fieldset>
      <label className="switch receipt__vat">
        <input type="checkbox" checked={vatIncluded} onChange={(e) => setVatIncluded(e.target.checked)} disabled={locked} />
        <span className="switch__track" aria-hidden="true" />
        단가에 부가세가 들어 있어요
      </label>
      <Sum supply={t.supply} vat={t.vat} total={t.total} vatIncluded={vatIncluded} />
      <Field label="메모 (선택)" help="광고주에게도 보여요. 예: 촬영 1일 기준">
        <textarea className="input" value={note} onChange={(e) => setNote(e.target.value)} maxLength={2000} disabled={locked} />
      </Field>
      {save.error && <ErrorLine text={save.error} />}
      {send.error && <ErrorLine text={send.error} />}
      {!readOnly && (
        <div className="quote-actions">
          <button type="submit" className="btn btn--quiet" disabled={locked}>
            저장하기
          </button>
          <button
            type="button"
            className="btn"
            disabled={locked}
            onClick={(e) => {
              // 보내기 전에 지금 쓴 내용을 먼저 저장한다: 고친 걸 저장하지 않고 보내면 예전 내용이 나간다
              if (locked) return;
              const form = e.currentTarget.form;
              if (form && !form.reportValidity()) return;
              send.run(async () => {
                await api.put(`/projects/${pid}/quote`, body());
                accept(await api.post<Quote>(`/projects/${pid}/quote/send`, {}));
                onSaved();
              });
            }}
          >
            <Icon d={I.send} />
            {q?.sentAt ? '다시 보내기' : '광고주에게 보내기'}
          </button>
        </div>
      )}
    </form>
  );
}
