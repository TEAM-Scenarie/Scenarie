import { externalLinkClick } from '../../core/platform';
// 결제: 자동결제 구독(PRO 월 구독)과 청구서. 탭 두 개(구독 · 청구서) + 상태 거르기 + 계정 찾기, 청구서 환불은 그 자리 창에서.
// 요금제는 계정 단위라 구독·청구서는 사람(계정)에 붙는다: 표의 첫 칸은 계정 (이름 · 이메일).
// BE src/admin/admin-billing.controller.ts (GET /api/billing/subscriptions·invoices, POST /api/billing/invoices/:id/refund). 역할 FINANCE·OWNER.
// 환불은 결제사에서 실제로 카드 결제를 취소한다(송금이 따로 필요 없다). 그래서 확인 창에서 금액과
// '라이선스도 지금 끝낼지'를 한 번 더 고르게 한다: 끝내면 그 계정의 효과 있는 라이선스가 모두 지금 끝나고 구독도 끝난다.
import { useEffect, useState } from 'react';
import { Dialog, Empty, ErrorLine, Field, I, Icon, IconButton, Loaded, Tabs, useAction, useLoad } from '../../core/ui';
import { admin, day, qs, when, won } from '../api';
import { Chip, Head, Kpis, Pager, Search, useOverview } from '../parts';
import { can } from '../roles';
import { useMe } from '../session';

type Tone = 'olive' | 'honey' | 'clay' | 'stone';
type AccountRef = { id: string; name: string; email: string; deletedAt: string | null }; // 구독·청구서의 주인 계정 (BE billing.service.ts accountRef)
export type AdminSub = {
  id: string;
  status: string;
  priceKrw: number;
  currentPeriodEnd: string | null;
  cancelAtPeriodEnd: boolean;
  nextRetryAt: string | null;
  retryCount: number;
  card: { company: string | null; last4: string | null };
  createdAt: string;
  account?: AccountRef;
};
export type AdminInvoice = {
  id: string;
  status: string;
  amountKrw: number;
  periodStart: string;
  periodEnd: string;
  paidAt: string | null;
  failureReason: string | null;
  failureCode: string | null;
  refundedAt: string | null;
  refundedKrw: number;
  refundReason: string | null;
  receiptUrl: string | null;
  createdAt: string;
  account: AccountRef;
};

export const SUB_STATUS: Record<string, { label: string; tone: Tone }> = {
  INCOMPLETE: { label: '첫 결제 전', tone: 'stone' },
  ACTIVE: { label: '사용 중', tone: 'olive' },
  PAST_DUE: { label: '결제 연체', tone: 'honey' },
  CANCELED: { label: '해지', tone: 'stone' },
  EXPIRED: { label: '만료', tone: 'clay' },
};
export const INV_STATUS: Record<string, { label: string; tone: Tone }> = {
  PENDING: { label: '확인 중', tone: 'honey' },
  PAID: { label: '결제됨', tone: 'olive' },
  FAILED: { label: '실패', tone: 'clay' },
  CANCELED: { label: '결제 안 됨', tone: 'stone' },
  REFUNDED: { label: '환불', tone: 'stone' },
};
const SUB_TABS = ['ACTIVE', 'PAST_DUE', 'CANCELED', 'EXPIRED', 'INCOMPLETE'] as const;
const INV_TABS = ['PAID', 'FAILED', 'PENDING', 'REFUNDED', 'CANCELED'] as const;

export const cardText = (c: AdminSub['card']) => (c.company || c.last4 ? `${c.company ?? '카드'} ····${c.last4 ?? ''}` : '-');
/** 기간 끝(효과 없는 첫 순간)의 하루 전 = 마지막 날 */
const lastDay = (iso: string) => day(new Date(new Date(iso).getTime() - 1).toISOString());

type View = 'subs' | 'invoices' | 'withdrawn';
const viewOfHash = (): View => {
  const v = location.hash.split('/')[2];
  return v === 'invoices' || v === 'withdrawn' ? v : 'subs';
};

export default function Billing() {
  const [view, setView] = useState<View>(viewOfHash);
  // 주소가 바뀌면(개요의 숫자 링크·뒤로 가기·주소창에 #/billing/invoices) 탭도 따라간다.
  // 탭을 눌러 바꾸는 쪽은 replaceState라 hashchange가 나지 않아 둘이 서로 부르지 않는다
  useEffect(() => {
    const on = () => setView(viewOfHash());
    addEventListener('hashchange', on);
    return () => removeEventListener('hashchange', on);
  }, []);
  const pick = (v: View) => {
    setView(v);
    history.replaceState(null, '', `#/billing/${v}`);
  };
  return (
    <>
      <Head en="Billing" title="결제" lead="PRO 월 구독과 카드 결제 내역이에요. 환불은 결제사에서 카드 결제를 바로 취소해요." />
      <BillKpis />
      <Tabs
        label="결제 보기"
        idPrefix="bill-view"
        panelId="bill-panel"
        items={[
          { key: 'subs' as const, label: '구독' },
          { key: 'invoices' as const, label: '청구서' },
          { key: 'withdrawn' as const, label: '탈퇴 계정' },
        ]}
        value={view}
        onChange={pick}
      />
      <div id="bill-panel" role="tabpanel" aria-labelledby={`bill-view-${view}`} className="stack">
        {view === 'subs' ? <Subscriptions /> : view === 'invoices' ? <Invoices /> : <Withdrawn />}
      </div>
    </>
  );
}

type WithdrawnRow = { id: string; userId: string; email: string; name: string; invoiceIds: string[]; withdrawnAt: string };

/**
 * 탈퇴한 사람의 결제 기록 (BE GET /api/billing/withdrawn, withdrawn_billing_records). 계정은 지워졌지만 전자상거래법 보관 기간 동안
 * 이름·이메일·청구서 번호를 남겨 둔다: 세금계산서·환불 문의를 받았을 때 여기서 찾는다. 본 일은 조회 기록에 남는다
 */
function Withdrawn() {
  const [q, setQ] = useState('');
  const [page, setPage] = useState(1);
  const list = useLoad(() => admin.list<WithdrawnRow>(`/billing/withdrawn${qs({ q, page, size: 50 })}`), [q, page]);
  return (
    <>
      <div className="toolbar">
        {/* 이메일·이름은 암호화돼 있어 일부 글자로는 못 찾는다 (BE core/common/utils/pii.ts): 이메일 전체 또는 사용자 ID */}
        <Search placeholder="이메일 전체 또는 사용자 ID" onSearch={(v) => (setQ(v), setPage(1))} />
      </div>
      <Loaded state={list} rows={4}>
        {(r) =>
          r.data.length === 0 ? (
            <Empty title="기록이 없어요" line="보관 중인 탈퇴 계정의 결제 기록이 없어요." />
          ) : (
            <div className="admin-table" role="region" aria-label="결제 내역 표" tabIndex={0}>
              <table className="table">
                <thead>
                  <tr>
                    <th scope="col">계정</th>
                    <th scope="col">탈퇴한 날</th>
                    <th scope="col">청구서</th>
                  </tr>
                </thead>
                <tbody>
                  {r.data.map((w) => (
                    <tr key={w.id}>
                      <td>
                        <div className="admin-two">
                          <span>{w.name}</span>
                          <small>{w.email}</small>
                        </div>
                      </td>
                      <td className="admin-nowrap">{day(w.withdrawnAt)}</td>
                      <td className="admin-note">{w.invoiceIds.length ? <code>{w.invoiceIds.join(', ')}</code> : '-'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <Pager meta={r.meta} onPage={setPage} />
            </div>
          )
        }
      </Loaded>
    </>
  );
}

function Subscriptions() {
  const [status, setStatus] = useState<string>('ACTIVE');
  const [q, setQ] = useState('');
  const [page, setPage] = useState(1);
  const list = useLoad(() => admin.list<AdminSub>(`/billing/subscriptions${qs({ status: status === 'all' ? '' : status, q, page, size: 50 })}`), [status, q, page]);
  return (
    <>
      <div className="toolbar">
        <Tabs
          label="구독 상태"
          idPrefix="sub-status"
          panelId="sub-list"
          items={[...SUB_TABS.map((k) => ({ key: k as string, label: SUB_STATUS[k].label })), { key: 'all', label: '전체' }]}
          value={status}
          onChange={(k) => (setStatus(k), setPage(1))}
        />
        <Search placeholder="이름·이메일·ID" onSearch={(v) => (setQ(v), setPage(1))} />
      </div>
      <div id="sub-list" role="tabpanel" aria-labelledby={`sub-status-${status}`}>
        <Loaded state={list} rows={4}>
          {(r) =>
            r.data.length === 0 ? (
              <Empty title="구독이 없어요" line="이 상태의 구독이 없어요." />
            ) : (
              <div className="admin-table" role="region" aria-label="결제 내역 표" tabIndex={0}>
                <table className="table">
                  <thead>
                    <tr>
                      <th scope="col">계정</th>
                      <th scope="col">상태</th>
                      <th scope="col" className="num">월 가격</th>
                      <th scope="col">다음 결제·끝</th>
                      <th scope="col">카드</th>
                    </tr>
                  </thead>
                  <tbody>
                    {r.data.map((s) => (
                      <tr key={s.id}>
                        <td>
                          <div className="admin-two">
                            <b>
                              {s.account?.name}
                              {s.account?.deletedAt && ' (탈퇴)'}
                            </b>
                            <small>{s.account?.email}</small>
                          </div>
                        </td>
                        <td>
                          <SubChip s={s} />
                        </td>
                        <td className="num">{won(s.priceKrw)}</td>
                        <td>
                          <div className="admin-two">
                            <span>{s.currentPeriodEnd ? day(s.currentPeriodEnd) : '-'}</span>
                            {s.status === 'PAST_DUE' && s.nextRetryAt && <small>다시 시도 {when(s.nextRetryAt)} · {s.retryCount}/3</small>}
                          </div>
                        </td>
                        <td>
                          <div className="admin-two">
                            <span>{cardText(s.card)}</span>
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                <Pager meta={r.meta} onPage={setPage} />
              </div>
            )
          }
        </Loaded>
      </div>
    </>
  );
}

export const SubChip = ({ s }: { s: Pick<AdminSub, 'status' | 'cancelAtPeriodEnd'> }) =>
  s.status === 'ACTIVE' && s.cancelAtPeriodEnd ? (
    <Chip tone="honey">해지 예약</Chip>
  ) : (
    <Chip tone={SUB_STATUS[s.status]?.tone ?? 'stone'}>{SUB_STATUS[s.status]?.label ?? s.status}</Chip>
  );

function Invoices() {
  const canRefund = can(useMe().role, 'refunds'); // 이 화면은 재무·소유자만 보지만, 단추도 같은 표로 정한다
  const [status, setStatus] = useState<string>('PAID');
  const [q, setQ] = useState('');
  const [page, setPage] = useState(1);
  const list = useLoad(() => admin.list<AdminInvoice>(`/billing/invoices${qs({ status: status === 'all' ? '' : status, q, page, size: 50 })}`), [status, q, page]);
  const [refund, setRefund] = useState<AdminInvoice | null>(null);
  return (
    <>
      <div className="toolbar">
        <Tabs
          label="청구서 상태"
          idPrefix="inv-status"
          panelId="inv-list"
          items={[...INV_TABS.map((k) => ({ key: k as string, label: INV_STATUS[k].label })), { key: 'all', label: '전체' }]}
          value={status}
          onChange={(k) => (setStatus(k), setPage(1))}
        />
        <Search placeholder="이름·이메일·ID" onSearch={(v) => (setQ(v), setPage(1))} />
      </div>
      <div id="inv-list" role="tabpanel" aria-labelledby={`inv-status-${status}`}>
        <Loaded state={list} rows={5}>
          {(r) =>
            r.data.length === 0 ? (
              <Empty title="청구서가 없어요" line="이 상태의 청구서가 없어요." />
            ) : (
              <div className="admin-table" role="region" aria-label="결제 내역 표" tabIndex={0}>
                <InvoiceTable list={r.data} withAccount onRefund={canRefund ? setRefund : undefined} />
                <Pager meta={r.meta} onPage={setPage} />
              </div>
            )
          }
        </Loaded>
      </div>
      <RefundDialog invoice={refund} onClose={() => setRefund(null)} onDone={list.reload} />
    </>
  );
}

/** 청구서 표 (결제 화면·사용자 상세가 같이 쓴다). onRefund가 있으면 결제된 줄에 환불 단추 */
export function InvoiceTable({ list, withAccount, onRefund }: { list: AdminInvoice[]; withAccount?: boolean; onRefund?: (i: AdminInvoice) => void }) {
  return (
    <table className="table">
      <thead>
        <tr>
          {withAccount && <th scope="col">계정</th>}
          <th scope="col">기간</th>
          <th scope="col">상태</th>
          <th scope="col" className="num">금액</th>
          <th scope="col">시각 · 사유</th>
          <th scope="col">
            <span className="visually-hidden">동작</span>
          </th>
        </tr>
      </thead>
      <tbody>
        {list.map((i) => (
          <tr key={i.id}>
            {withAccount && (
              <td>
                <div className="admin-two">
                  <b>
                    {i.account.name}
                    {i.account.deletedAt && ' (탈퇴)'}
                  </b>
                  {/* 구독 표처럼 계정 이름 밑에는 이메일을 둔다. 청구서 id는 기간 칸 밑에 남긴다 */}
                  <small>{i.account.email}</small>
                </div>
              </td>
            )}
            <td>
              <div className="admin-two">
                <span>
                  {day(i.periodStart)} ~ {lastDay(i.periodEnd)}
                </span>
                <small>
                  <code>{i.id}</code>
                </small>
              </div>
            </td>
            <td>
              <Chip tone={INV_STATUS[i.status]?.tone ?? 'stone'}>{INV_STATUS[i.status]?.label ?? i.status}</Chip>
            </td>
            <td className="num admin-note">
              {won(i.amountKrw)}
              {/* PAID인데 돌려준 금액이 있으면 결제사 화면에서 일부 환불한 것 */}
              {i.status === 'PAID' && i.refundedKrw > 0 && <small>일부 환불 {won(i.refundedKrw)}</small>}
            </td>
            <td className="admin-note">
              {when(i.paidAt ?? i.createdAt)}
              {i.failureReason && (
                <small>
                  {i.failureReason}
                  {i.failureCode && ` (${i.failureCode})`}
                </small>
              )}
              {i.refundReason && <small>환불 사유: {i.refundReason}</small>}
            </td>
            <td>
              <div className="admin-rowacts">
                {/* 결제사가 준 주소라도 https만 링크로 건다: javascript: 같은 주소가 섞여 들어오면 관리자 화면에서 스크립트가 돈다 */}
                {i.receiptUrl && /^https:\/\//i.test(i.receiptUrl) && (
                  <a onClick={externalLinkClick} className="icon-btn" href={i.receiptUrl} target="_blank" rel="noreferrer" aria-label="영수증" data-tip="영수증">
                    <Icon d={I.external} />
                  </a>
                )}
                {onRefund && i.status === 'PAID' && <IconButton icon={I.undo} label="환불" tone="danger" onClick={() => onRefund(i)} />}
              </div>
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** 환불 확인: 사유 + 라이선스도 지금 끝낼지. 금액을 굵게 한 번 더 보인다 */
export function RefundDialog({ invoice, onClose, onDone }: { invoice: AdminInvoice | null; onClose: () => void; onDone: () => void }) {
  const [reason, setReason] = useState('');
  const [endLicense, setEndLicense] = useState(true);
  const act = useAction();
  const left = invoice ? invoice.amountKrw - invoice.refundedKrw : 0; // 결제사 화면에서 일부 환불했으면 남은 금액만 취소된다 (BE adminRefund가 남은 금액을 취소)
  const close = () => {
    setReason('');
    setEndLicense(true);
    act.setError('');
    onClose();
  };
  return (
    <Dialog open={!!invoice} title="환불" onClose={close} dirty={!!reason.trim()}>
      {invoice && (
        <form
          className="stack"
          onSubmit={(e) => {
            e.preventDefault();
            if (!reason.trim()) return;
            void act.run(() => admin.post(`/billing/invoices/${encodeURIComponent(invoice.id)}/refund`, { reason: reason.trim(), endLicense })).then((ok) => ok && (onDone(), close()));
          }}
        >
          <p>
            {invoice.account.name}님의 {won(invoice.amountKrw)} 결제({day(invoice.periodStart)} ~ {lastDay(invoice.periodEnd)}) 중 <b className="num">{won(left)}</b>를{invoice.refundedKrw > 0 && ` (이미 ${won(invoice.refundedKrw)} 환불됨)`} 결제사에서 바로 취소해요. 되돌릴 수 없어요.
          </p>
          <Field label="환불 사유 (감사 기록에 남아요)">
            <textarea className="input" rows={3} maxLength={1000} value={reason} onChange={(e) => setReason(e.target.value)} required />
          </Field>
          <fieldset className="admin-roles">
            <legend className="field__label">라이선스</legend>
            <label className="admin-roles__item admin-pick">
              <input type="radio" name="end-license" checked={endLicense} onChange={() => setEndLicense(true)} />
              <b>지금 종료</b>
              <small>구독으로 받은 라이선스와 구독을 지금 종료해요.</small>
            </label>
            <label className="admin-roles__item admin-pick">
              <input type="radio" name="end-license" checked={!endLicense} onChange={() => setEndLicense(false)} />
              <b>유지</b>
              <small>금액만 환불해요 (보상 등). 라이선스와 구독은 유지돼요.</small>
            </label>
          </fieldset>
          {act.error && <ErrorLine text={act.error} />}
          <div className="actions">
            <button type="button" className="btn btn--quiet" onClick={close}>
              취소
            </button>
            <button type="submit" className="btn btn--danger" disabled={act.busy || !reason.trim()} aria-busy={act.busy}>
              {won(left)} 환불
            </button>
          </div>
        </form>
      )}
    </Dialog>
  );
}

function BillKpis() {
  const o = useOverview().data;
  return <Kpis items={[['월 반복 매출', o?.billing.mrrKrw == null ? '-' : `${n(o.billing.mrrKrw)}원`], ['결제 밀림', n(o?.billing.pastDue)], ['7일 안에 끝나는 라이선스', n(o?.billing.licensesEnding7d)]]} />;
}
const n = (v: number | null | undefined) => (v == null ? '-' : v.toLocaleString('ko-KR'));
