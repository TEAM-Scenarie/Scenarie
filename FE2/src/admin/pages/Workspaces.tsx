// 작업실: 찾기·삭제됨 거르기·목록, 상세 창(팀원·적용 중인 요금제). 계정 요금제 칸(라이선스·결제·AI 사용량)은 여기서 정의하고 사용자 상세가 쓴다.
// 계정 장당 단가는 계약·플랜별 과금 조건이라 고객 API로는 못 바꾸고 운영자만 바꾼다 (BE usage.service.ts, CLI usage:price와 같은 규칙). 월 한도는 없다.
// 요금제(라이선스·결제·사용량)는 계정 단위라 사용자 상세(Users.tsx)에서 다룬다: 아래 LicenseBox·BillingBox·UsageForm은 그 화면이 쓴다.
// 작업실 상세에는 그 작업실에 적용 중인 요금제(= 대표의 요금제)만 보인다.
import { useEffect, useState } from 'react';
import { Avatar, ConfirmDialog, Dialog, Empty, ErrorLine, Field, I, Icon, IconButton, Loaded, Tabs, useAction, useLoad, type ConfirmAsk } from '../../core/ui';
import { EDITION, EDITION_SUBJ, periodLabel, type Edition, type License, type Period } from '../../core/labels';
import { admin, day, notNum, num, qs, toNum, when, won } from '../api';
import { Chip, Facts, Head, Kpis, Pager, Search, useOverview } from '../parts';
import { EDITION_ICON, EditionChip, LICENSE_SOURCE, LICENSE_STATUS, Seg, type LicenseRow } from './Codes';
import { EDITION_PRESETS, KEY_EDITIONS, type KeyEdition } from '../editionPresets';
import { can } from '../roles';
import { useMe } from '../session';
import { cardText, InvoiceTable, RefundDialog, SubChip, type AdminInvoice, type AdminSub } from './Billing';

type WsRow = {
  id: string;
  name: string;
  owner: { id: string; email: string; name: string } | null;
  members: number;
  projects: number;
  activeProjects: number;
  createdAt: string;
  deletedAt: string | null;
  edition?: 'FREE' | Edition; // 목록만: 대표 계정의 지금 판 (BE listWorkspaces)
};
/**
 * 사용량: 지금 적용되는 단가와 그 출처, 이번 달 장수·청구 (BE admin.service.ts usageView).
 * 출처: ACCOUNT = 이 계정 설정, EDITION = 현재 요금제의 기본값('요금제' 화면), DEFAULT = 서버 기본값. 문구(…SourceLabel)는 서버가 준다
 */
export type Usage = {
  month?: string;
  unitPriceKrw: number | null;
  unitPriceSource: 'ACCOUNT' | 'EDITION' | 'DEFAULT';
  unitPriceSourceLabel: string;
  usedThisMonth: number; // 이번 달 확정된 유료 장수
  reservedThisMonth?: number; // 생성 중 장수
  billedThisMonthKrw?: number | null;
};
type WsDetail = Omit<WsRow, 'members'> & {
  members: { userId: string; email: string; name: string; role: string }[];
  plan: License | null; // 이 작업실에 적용 중인 요금제 = 대표의 계정 라이선스 (없으면 null = 무료)
};
/** 사용자 상세(Users.tsx)의 요금제 칸들: 계정 라이선스·결제·사용량 (BE admin.service.ts userDetail) */
export type AccountPlan = {
  usage?: Usage;
  license?: { current: License | null; history: LicenseRow[] | null }; // 제품 키·운영자 켜기·구독
  billing?: { subscription: AdminSub | null; invoices: AdminInvoice[] } | null; // 자동결제 구독 + 최근 청구서 12건 (재무·소유자만, 다른 역할은 null)
};
const FILTER_ICON = 'M3 5h18l-7 8v6l-4 2v-8z'; // 깔때기 (감사 기록 필터와 같은 그림)
const ROLE: Record<string, string> = { OWNER: '대표', MANAGER: '관리자', MEMBER: '팀원' };

export default function Workspaces() {
  const [q, setQ] = useState('');
  const [deleted, setDeleted] = useState<'0' | '1'>('0');
  const [page, setPage] = useState(1);
  // 요금제 거르기(대표 계정의 지금 판)·정렬. 빈 값 = 모든 요금제 / 만든 순
  const [plan, setPlan] = useState('');
  const [sort, setSort] = useState('created');
  const list = useLoad(() => admin.list<WsRow>(`/workspaces${qs({ q, deleted, plan, sort, page, size: 50 })}`), [q, deleted, plan, sort, page]);
  const [open, setOpen] = useState<string | null>(null);
  const [filterOpen, setFilterOpen] = useState(false);
  const filtered = plan !== '' || sort !== 'created';

  return (
    <>
      <Dialog open={filterOpen} title="조건" onClose={() => setFilterOpen(false)}>
        <div className="stack-sm">
          <label className="admin-cell">
            <span className="admin-cell__label">요금제</span>
            <select className="input" value={plan} onChange={(e) => (setPlan(e.target.value), setPage(1))}>
              <option value="">모든 요금제</option>
              {['FREE', 'PRO', 'MAX', 'ENTERPRISE'].map((p) => (
                <option key={p} value={p}>
                  {p}
                </option>
              ))}
            </select>
          </label>
          <label className="admin-cell">
            <span className="admin-cell__label">정렬</span>
            <select className="input" value={sort} onChange={(e) => (setSort(e.target.value), setPage(1))}>
              <option value="created">최근 만든 순</option>
              <option value="members">팀원 많은 순</option>
              <option value="projects">프로젝트 많은 순</option>
            </select>
          </label>
          {/* 고르면 바로 목록에 반영된다. 닫기는 창 오른쪽 위 X (앱 전체 규칙) */}
          <div className="actions">
            {filtered && (
              <button type="button" className="text-btn" onClick={() => (setPlan(''), setSort('created'), setPage(1))}>
                조건 지우기
              </button>
            )}
          </div>
        </div>
      </Dialog>
      <Head en="Workspaces" title="작업실" lead="작업실 이름·대표 이메일로 찾고, 작업실을 선택하면 팀원과 적용 중인 요금제를 확인할 수 있어요. 요금제는 대표의 사용자 상세에서 바꿔요." />
      <WsKpis />
      <div className="toolbar">
        <Tabs
          label="작업실 상태"
          idPrefix="ws-state"
          panelId="ws-list"
          items={[
            { key: '0', label: '사용 중' },
            { key: '1', label: '삭제됨' },
          ]}
          value={deleted}
          onChange={(k) => (setDeleted(k), setPage(1))}
        />
        <div className="admin-filters">
          <Search
            placeholder="작업실 이름·대표 이메일"
            onSearch={(v) => (setQ(v), setPage(1))}
            extra={
              // 요금제·정렬은 돋보기 옆 같은 크기 단추 하나에 접는다: 드롭다운 두 개가 찾기 칸 앞을 차지해 줄이 길었다.
              // 고른 조건이 있으면 단추를 눌린 모양(aria-pressed)으로 보여 지금 걸러진 목록임을 알린다
              <IconButton icon={FILTER_ICON} label={filtered ? '조건 (필터 적용 중)' : '조건'} aria-pressed={filtered} onClick={() => setFilterOpen(true)} />
            }
          />
        </div>
      </div>
      <div id="ws-list" role="tabpanel" aria-labelledby={`ws-state-${deleted}`}>
        <Loaded state={list} rows={6}>
          {(r) =>
            r.data.length === 0 ? (
              <Empty title="작업실이 없어요" line={q || plan ? '다른 검색어나 요금제로 찾아보세요.' : deleted === '1' ? '삭제된 작업실이 없어요.' : '아직 만든 작업실이 없어요.'} />
            ) : (
              <div className="admin-table" role="region" aria-label="작업실 목록 표" tabIndex={0}>
                <table className="table">
                  <thead>
                    <tr>
                      <th scope="col">작업실</th>
                      <th scope="col">대표</th>
                      <th scope="col">요금제</th>
                      <th scope="col" className="num">팀원</th>
                      <th scope="col" className="num">프로젝트 (진행 중)</th>
                      <th scope="col">{deleted === '1' ? '삭제' : '만든 날'}</th>
                      <th scope="col">
                        <span className="visually-hidden">동작</span>
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {r.data.map((w) => (
                      <tr key={w.id}>
                        <td>
                          <button type="button" className="admin-who" onClick={() => setOpen(w.id)}>
                            <span className="ws-tile" aria-hidden="true">
                              {[...w.name][0]}
                            </span>
                            <span>
                              <b>{w.name}</b>
                              <small>
                                <code>{w.id}</code>
                              </small>
                            </span>
                          </button>
                        </td>
                        <td className="admin-ellipsis">{w.owner ? `${w.owner.name} · ${w.owner.email}` : '-'}</td>
                        <td><EditionChip edition={w.edition ?? 'FREE'} /></td>
                        <td className="num">{num(w.members)}</td>
                        <td className="num">
                          {num(w.projects)} ({num(w.activeProjects)})
                        </td>
                        <td>{deleted === '1' ? day(w.deletedAt) : day(w.createdAt)}</td>
                        <td>
                          <div className="admin-rowacts">
                            <IconButton icon={I.eye} label="자세히" onClick={() => setOpen(w.id)} />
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
      {open && <WsDialog id={open} onClose={() => setOpen(null)} />}
    </>
  );
}

function WsDialog({ id, onClose }: { id: string; onClose: () => void }) {
  const d = useLoad(() => admin.get<WsDetail>(`/workspaces/${encodeURIComponent(id)}`), [id]);
  return (
    <Dialog open title="작업실" onClose={onClose}>
      <Loaded state={d} rows={3}>
        {(w) => (
          <div className="stack">
            <div className="admin-who admin-who--big">
              <span className="ws-tile" aria-hidden="true">
                {[...w.name][0]}
              </span>
              <span>
                <b>{w.name}</b>
                <small>
                  <code>{w.id}</code>
                </small>
              </span>
              {w.deletedAt && <Chip tone="stone">삭제됨</Chip>}
            </div>
            <Facts
              rows={[
                ['대표', w.owner ? `${w.owner.name} · ${w.owner.email}` : '-'],
                // 요금제는 대표의 계정 것 (켜기·끝내기·결제·사용량은 대표의 사용자 상세에서)
                ['요금제', w.plan?.active ? `${EDITION[w.plan.edition]} · 대표의 요금제` : 'FREE'],
                ['프로젝트', `${num(w.projects)} (진행 중 ${num(w.activeProjects)})`],
                ['만든 날', when(w.createdAt)],
                ...(w.deletedAt ? ([['삭제', when(w.deletedAt)]] as [string, string][]) : []),
              ]}
            />
            <section className="stack-sm">
              <h3 data-en="Members">팀원 {w.members?.length ?? 0}</h3>
              {w.members?.length ? (
                <ul className="wing__list">
                  {w.members.map((m) => (
                    <li key={m.userId}>
                      <span className="admin-who admin-who--line">
                        <Avatar name={m.name} size={24} />
                        <span className="admin-ellipsis">
                          {m.name} · {m.email}
                        </span>
                      </span>
                      <span className="muted">{ROLE[m.role] ?? m.role}</span>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="muted">팀원이 없어요.</p>
              )}
            </section>
          </div>
        )}
      </Loaded>
    </Dialog>
  );
}

/**
 * AI 사용량 설정. 서버는 지금 적용되는 단가와 그 값의 출처(ACCOUNT = 이 계정 설정, DEFAULT = 서버 기본값)를 준다.
 * 칸에는 이 계정 설정일 때만 값을 채운다: 빈 칸 = 판 기본값·서버 기본값으로 되돌림(null) (CLI usage:price와 같은 뜻).
 * 범위·소수 자리 검증은 서버(usage 서비스)가 한다: 여기서 같은 규칙을 다시 쓰면 둘이 어긋날 때 운영자가 헷갈린다
 */
export function UsageForm({ id, usage, onSaved }: { id: string; usage: Usage; onSaved: () => void }) {
  // 단가를 바꾸는 칸과 저장 단추는 운영(OPS)·소유자만 (roles.ts). 다른 역할은 지금 값(아래 Facts)만 본다
  const editable = can(useMe().role, 'workspaceUsage');
  const [price, setPrice] = useState(usage.unitPriceSource === 'ACCOUNT' && usage.unitPriceKrw !== null ? String(usage.unitPriceKrw) : '');
  // 저장 뒤 다시 읽어 새 usage가 오면 칸도 서버 값으로 맞춘다: 그대로 두면 적은 글자('  100', 비운 칸)가 남아 실제 저장된 값과 달라 보인다.
  // 다시 그리지(key) 않고 값만 바꾸는 까닭: '저장했어요' 줄이 사라지지 않게.
  // 객체(usage)가 아니라 칸에 쓰는 값에 묶는다: 라이선스·결제 상자를 바꿔도 상세를 다시 읽어 객체가 새로 오므로, 그때 적던 값이 지워지면 안 된다
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- 저장 뒤 서버 값이 오면 칸을 맞춘다 (위 주석: key로 다시 그리면 저장 표시가 사라진다)
    setPrice(usage.unitPriceSource === 'ACCOUNT' && usage.unitPriceKrw !== null ? String(usage.unitPriceKrw) : '');
  }, [usage.unitPriceSource, usage.unitPriceKrw]);
  const amt = (n: number | null | undefined) => `${num(n)}장`;
  const act = useAction();
  const [saved, setSaved] = useState(false);
  return (
    <form
      className="stack-sm admin-usage"
      onSubmit={(e) => {
        e.preventDefault();
        setSaved(false);
        // 숫자가 아닌 글자는 보내기 전에 막는다: 그대로 보내면 '기본값으로 되돌리기'로 조용히 바뀐다 (api.ts notNum)
        if (notNum(price)) return act.setError('숫자만 입력해 주세요.');
        const body = { unitPriceKrw: toNum(price) };
        void act
          .run(() => admin.patch(`/users/${encodeURIComponent(id)}/usage`, body))
          .then((ok) => {
            if (ok) setSaved(true);
            onSaved();
          });
      }}
    >
      <h3 data-en="AI usage">AI 사용량 {usage.month && <span className="muted">· {usage.month}</span>}</h3>
      <Facts
        rows={[
          ['이번 달 확정', amt(usage.usedThisMonth)],
          ['진행 중 (예약)', amt(usage.reservedThisMonth)],
          ['이번 달 청구', won(usage.billedThisMonthKrw)],
          ['장당 단가', `${won(usage.unitPriceKrw)} (${usage.unitPriceSourceLabel})`],
        ]}
      />
      {editable && (
        <Field label="장당 단가 (원)" help="소수점 둘째 자리까지, 비우면 요금제 기본값·서버 기본값">
          <input className="input num" inputMode="decimal" value={price} onChange={(e) => setPrice(e.target.value)} />
        </Field>
      )}
      {act.error && <ErrorLine text={act.error} />}
      {saved && (
        <p className="muted" role="status">
          저장했어요.
        </p>
      )}
      {editable && (
        <div className="actions">
          <button type="submit" className="btn btn--small" disabled={act.busy} aria-busy={act.busy}>
            <Icon d={I.save} />
            저장
          </button>
        </div>
      )}
    </form>
  );
}

/**
 * 결제: 자동결제 구독 한 줄(상태·월 가격·다음 결제·카드) + 최근 청구서. 환불은 재무·소유자만 (BE 역할 표와 같게, 그 밖의 역할은 단추가 없다)
 */
export function BillingBox({ billing, onChanged }: { billing: NonNullable<AccountPlan['billing']>; onChanged: () => void }) {
  const me = useMe();
  const [refund, setRefund] = useState<AdminInvoice | null>(null);
  const s = billing.subscription;
  const canRefund = can(me.role, 'refunds');
  return (
    <section className="stack-sm">
      <h3 data-en="Billing">결제</h3>
      {s ? (
        <div className="admin-license">
          <span className="admin-two">
            <span>
              <SubChip s={s} /> <b>{won(s.priceKrw)} / 월</b> <span className="muted">{cardText(s.card)}</span>
            </span>
            <small>
              {s.currentPeriodEnd ? `${s.cancelAtPeriodEnd ? '끝나는 날' : '다음 결제'} ${when(s.currentPeriodEnd)}` : '아직 결제 전'}
              {s.status === 'PAST_DUE' && s.nextRetryAt && ` · 다시 시도 ${when(s.nextRetryAt)} (${s.retryCount}/3)`}
            </small>
          </span>
        </div>
      ) : (
        <p className="muted">구독한 적이 없어요.</p>
      )}
      {billing.invoices.length > 0 && (
        <div className="admin-table" role="region" aria-label="작업실 목록 표" tabIndex={0}>
          <InvoiceTable list={billing.invoices} onRefund={canRefund ? setRefund : undefined} />
        </div>
      )}
      <RefundDialog invoice={refund} onClose={() => setRefund(null)} onDone={onChanged} />
    </section>
  );
}

/**
 * 라이선스: 현재 요금제·끝나는 날과 기록(한 건 = 한 줄: 제품 키 · 운영자 켜기 · 구독). '라이선스 종료'는 효과 있는 라이선스를 지금 끝낸다
 * (POST /api/users/:id/license/revoke). 되돌릴 수 없어 확인 창에서 한 번 더 말한다.
 * '라이선스 부여'(영업 계약)는 아래 GrantForm. 판이 바꾸는 단가·기본 제공 크레딧은 '요금제' 화면에서 정한다.
 */
export function LicenseBox({ id, name, deleted, license, onChanged }: { id: string; name: string; deleted: boolean; license: NonNullable<AccountPlan['license']>; onChanged: () => void }) {
  const [ask, setAsk] = useState<ConfirmAsk | null>(null);
  // 켜기·끝내기는 운영(OPS)·소유자만 (roles.ts = BE ADMIN_ACTIONS). 다른 역할은 지금 라이선스와 기록만 본다
  const role = useMe().role;
  const cur = license.current;
  const history = license.history ?? [];
  return (
    <section className="stack-sm">
      <h3 data-en="License">라이선스</h3>
      <div className="admin-license">
        {cur?.active ? (
          <span className="admin-two">
            <span>
              <EditionChip edition={cur.edition} /> <b>{day(cur.endsAt)}까지</b>
            </span>
            <small>{when(cur.startsAt)}부터</small>
          </span>
        ) : (
          <span className="muted">{cur ? `FREE (${EDITION_SUBJ[cur.edition]} ${day(cur.endsAt)}에 끝났어요)` : 'FREE (라이선스 없음)'}</span>
        )}
        {cur?.active && can(role, 'licenseRevoke') && (
          <button
            type="button"
            className="btn btn--quiet btn--small btn--danger"
            onClick={() =>
              setAsk({
                title: '라이선스 종료',
                question: `${name}의 ${EDITION[cur.edition]} 라이선스를 지금 종료할까요? 되돌릴 수 없어요.`,
                confirmLabel: '끝내기',
                onConfirm: () => admin.post(`/users/${encodeURIComponent(id)}/license/revoke`).then(onChanged),
              })
            }
          >
            <Icon d={I.lock} />
            라이선스 종료
          </button>
        )}
      </div>
      {history.length > 0 && (
        <ul className="wing__list">
          {history.map((h) => (
            <li key={`${h.createdAt}-${h.code}`}>
              <span className="admin-two admin-ellipsis">
                <span>
                  <EditionChip edition={h.edition} /> {h.period && <b>{periodLabel(h.period)}</b>} <span className="muted">{LICENSE_SOURCE[h.source]}</span> {h.code && <code>{h.code}</code>}
                  {h.note && <span className="muted"> · {h.note}</span>}
                </span>
                <small>
                  {day(h.startsAt)} ~ {day(h.endsAt)}
                  {h.revokedAt && ` · ${when(h.revokedAt)}에 종료`}
                </small>
              </span>
              <Chip tone={LICENSE_STATUS[h.status].tone}>{LICENSE_STATUS[h.status].label}</Chip>
            </li>
          ))}
        </ul>
      )}
      {!deleted && can(role, 'licenseGrant') && <GrantForm id={id} name={name} current={cur?.active ? cur : null} onDone={onChanged} />}
      <ConfirmDialog ask={ask} onClose={() => setAsk(null)} />
    </section>
  );
}

/**
 * 라이선스 부여 (영업으로 맺은 계약, 키 없이): 판(PRO·기업용) + 기간 + 메모 → POST /api/users/:id/license.
 * 제품 키와 같은 규칙이라, 같은 판이면 지금 끝에 이어 붙이고 다른 판이면 지금부터 (현재 요금제은 바로 끝난다). 그래서 확인 창에서 결과를 미리 말한다.
 * 기간은 판을 고르면 [임시] 기본값이 채워진다 (editionPresets.ts, 코드 만들기와 같은 값). 범위 검증은 서버가 한다
 */
function GrantForm({ id, name, current, onDone }: { id: string; name: string; current: License | null; onDone: () => void }) {
  const [edition, setEdition] = useState<KeyEdition>('PRO');
  const [value, setValue] = useState(String(EDITION_PRESETS.PRO.value));
  const [unit, setUnit] = useState<Period['unit']>(EDITION_PRESETS.PRO.unit);
  const [note, setNote] = useState('');
  const [ask, setAsk] = useState<ConfirmAsk | null>(null);
  const pick = (e: KeyEdition) => (setEdition(e), setValue(String(EDITION_PRESETS[e].value)), setUnit(EDITION_PRESETS[e].unit));
  const period = { value: Number(value), unit };
  // 새 라이선스가 언제부터인지: 없으면 지금, 같은 판이면 지금 것 끝에 이어서, 다른 판이면 지금 것을 끝내고 바로
  const result = !current
    ? '지금부터 시작해요.'
    : current.edition === edition
      ? `지금 ${EDITION[edition]} 끝(${day(current.endsAt)})에 이어 붙여요.`
      : `지금 ${EDITION[current.edition]} 라이선스는 바로 끝나고 지금부터 시작해요.`;
  return (
    <form
      className="stack-sm admin-grant"
      onSubmit={(e) => {
        e.preventDefault();
        setAsk({
          title: '라이선스 부여',
          question: `${name}에 ${EDITION[edition]} ${periodLabel(period)} 라이선스를 부여할까요? ${result}`,
          confirmLabel: '켜기',
          danger: false,
          onConfirm: () => admin.post(`/users/${encodeURIComponent(id)}/license`, { edition, period, note: note.trim() || undefined }).then(() => (setNote(''), onDone())),
        });
      }}
    >
      <h4 data-en="Grant">라이선스 부여</h4>
      <div className="admin-grant-grid">
        <div className="admin-cell admin-grant-grid__wide" role="group" aria-label="요금제">
          <span className="admin-cell__label">요금제</span>
          <Seg name={`grant-edition-${id}`} items={KEY_EDITIONS.map((e) => ({ key: e, label: EDITION[e], icon: EDITION_ICON[e] }))} value={edition} onChange={pick} />
        </div>
        <div className="admin-cell" role="group" aria-label="기간">
          <span className="admin-cell__label">
            기간 <span className="chip chip--small admin-chip admin-chip--honey">[임시] 기본값</span>
          </span>
          <span className="admin-period">
            <input className="input num" type="number" min={1} aria-label={`기간 (${unit === 'day' ? '일' : '개월'})`} value={value} onChange={(e) => setValue(e.target.value)} required />
            <Seg
              name={`grant-unit-${id}`}
              items={[
                { key: 'day' as const, label: '일', icon: I.clock },
                { key: 'month' as const, label: '개월', icon: I.calendar },
              ]}
              value={unit}
              onChange={setUnit}
            />
          </span>
        </div>
        {/* 옆 두 칸과 같은 이름 줄 모양이라 Field 대신 같은 짜임으로 (세 칸의 입력 줄 높이를 맞춘다) */}
        <label className="admin-cell">
          <span className="admin-cell__label">메모 (계약 번호 등)</span>
          <input className="input" maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} />
        </label>
      </div>
      <div className="actions">
        <button type="submit" className="btn btn--small" disabled={!(Number(value) >= 1)}>
          <Icon d={I.key} />
          라이선스 부여
        </button>
      </div>
      <ConfirmDialog ask={ask} onClose={() => setAsk(null)} />
    </form>
  );
}

function WsKpis() {
  const o = useOverview().data;
  return <Kpis items={[['사용 중', n(o?.workspaces.total)], ['삭제됨', n(o?.workspaces.deleted)], ['PRO 계정', n(o?.licenses.pro)], ['MAX 계정', n(o?.licenses.max)], ['ENTERPRISE 계정', n(o?.licenses.enterprise)]]} />;
}
const n = (v: number | null | undefined) => (v == null ? '-' : v.toLocaleString('ko-KR'));
