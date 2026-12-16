// 사용자: 찾기·상태 거르기·목록, 줄을 누르면 떠 있는 상세 창(작업실·세션), 세션 모두 끊기·정지·정지 해제.
// 동작은 모두 그 자리 창에서 끝낸다 (화면을 옮기지 않는다)
import { useState } from 'react';
import { Avatar, ConfirmDialog, Dialog, Empty, ErrorLine, Field, I, Icon, IconButton, Loaded, Menu, Tabs, useAction, useLoad, type ConfirmAsk, type MenuItem } from '../../core/ui';
import { admin, day, num, qs, when, won } from '../api';
import { Chip, CopyText, Facts, Head, Kpis, Pager, ReasonDialog, Search, useOverview } from '../parts';
import { can } from '../roles';
import { useMe } from '../session';
import { BillingBox, LicenseBox, UsageForm, type AccountPlan } from './Workspaces';

type UserRow = {
  id: string;
  uid: string;
  email: string;
  name: string;
  nickname: string | null;
  avatar?: string | null; // 프로필 사진 data URL (없으면 첫 글자)
  status: string; // ACTIVE | SUSPENDED | WITHDRAWN (대소문자는 서버를 따른다: 아래에서 소문자로 맞춰 본다)
  createdAt: string;
  emailVerified: boolean;
  workspaces: number;
  lastSeenAt: string | null;
};
type UserDetail = Omit<UserRow, 'workspaces'> & AccountPlan & {
  workspaces: { id: string; name: string; role: string }[];
  clientProjects: number;
  sessions: number;
  // 살아 있는 기기 (BE admin.service.ts userDetail sessionList, 사용자 '로그인된 기기'와 같은 계산)
  sessionList?: { id: string; device: string; ip: string | null; createdAt: string; lastUsedAt: string }[];
  // 이번 달 AI 시안: 확정 장수·공급사 원가·청구 금액·크레딧으로 낸 금액
  aiThisMonth?: { images: number; costKrw: number; billedKrw: number; creditKrw: number };
  providers: string[];
  suspendedReason: string | null; // 정지 중일 때 정지 사유 (BE users.suspended_reason)
};

const STATUS = { active: '활성', suspended: '정지', withdrawn: '탈퇴' } as const;
type StatusKey = keyof typeof STATUS;
const st = (s: string) => s.toLowerCase() as StatusKey;
const ROLE: Record<string, string> = { OWNER: '대표', MANAGER: '관리자', MEMBER: '팀원' };

export function UserStatus({ status }: { status: string }) {
  const s = st(status);
  return <Chip tone={s === 'active' ? 'olive' : s === 'suspended' ? 'clay' : 'stone'}>{STATUS[s] ?? status}</Chip>;
}

export default function Users() {
  const [q, setQ] = useState('');
  const [status, setStatus] = useState<'all' | StatusKey>('all');
  const [page, setPage] = useState(1);
  const list = useLoad(() => admin.list<UserRow>(`/users${qs({ q, status: status === 'all' ? '' : status, page, size: 50 })}`), [q, status, page]);
  const [open, setOpen] = useState<string | null>(null); // 상세 창의 사용자 id
  const [ask, setAsk] = useState<ConfirmAsk | null>(null);
  const [suspend, setSuspend] = useState<{ id: string; email: string } | null>(null); // 목록 줄이든 상세 창이든 id·이메일만 있으면 된다
  // 내 역할이 할 수 없는 동작은 숨긴다 (roles.ts = BE ADMIN_ACTIONS). 지원(SUPPORT)은 세션 끊기만, 정지·해제는 운영
  const role = useMe().role;
  const canSessions = can(role, 'userSessions');
  const canSuspend = can(role, 'userSuspend');
  const canMessage = can(role, 'messages');
  const [message, setMessage] = useState<{ id: string; email: string } | null>(null);

  // 줄 끝 동작과 상세 창 동작이 같은 함수를 쓴다: 어디서 눌러도 같은 확인 문장
  const revoke = (u: { id: string; email: string }, after?: () => void) =>
    setAsk({
      title: '모든 기기 로그아웃',
      question: `${u.email} 계정을 모든 기기에서 로그아웃할까요? 다시 로그인하면 쓸 수 있어요.`,
      confirmLabel: '모두 로그아웃',
      onConfirm: () => admin.post(`/users/${encodeURIComponent(u.id)}/sessions/revoke`).then(() => (list.reload(), after?.())),
    });
  const unsuspend = (u: { id: string; email: string }, after?: () => void) =>
    setAsk({
      title: '정지 해제',
      question: `${u.email} 계정의 정지를 풀까요? 바로 다시 로그인할 수 있어요.`,
      confirmLabel: '정지 해제',
      danger: false,
      onConfirm: () => admin.post(`/users/${encodeURIComponent(u.id)}/unsuspend`).then(() => (list.reload(), after?.())),
    });

  return (
    <>
      <Head en="Users" title="사용자" lead="이메일·이름·UID로 찾고, 목록의 항목을 선택하면 상세 정보를 확인할 수 있어요." />
      <UsersKpis />
      <div className="toolbar">
        <Tabs
          label="상태"
          idPrefix="user-status"
          panelId="user-list"
          items={[{ key: 'all', label: '전체' }, ...(Object.keys(STATUS) as StatusKey[]).map((k) => ({ key: k, label: STATUS[k] }))]}
          value={status}
          onChange={(k) => (setStatus(k), setPage(1))}
        />
        <Search placeholder="이메일·이름·UID" onSearch={(v) => (setQ(v), setPage(1))} />
      </div>
      <div id="user-list" role="tabpanel" aria-labelledby={`user-status-${status}`}>
        <Loaded state={list} rows={6}>
          {(r) =>
            r.data.length === 0 ? (
              <Empty title="사용자가 없어요" line={q ? '다른 검색어로 찾아보세요.' : '이 상태의 사용자가 없어요.'} />
            ) : (
              <div className="admin-table" role="region" aria-label="사용자 목록 표" tabIndex={0}>
                <table className="table">
                  <thead>
                    <tr>
                      <th scope="col">사용자</th>
                      <th scope="col">UID</th>
                      <th scope="col">상태</th>
                      <th scope="col" className="num">작업실</th>
                      <th scope="col">가입</th>
                      <th scope="col">마지막 접속</th>
                      <th scope="col">
                        <span className="visually-hidden">동작</span>
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {r.data.map((u) => (
                      <tr key={u.id}>
                        <td>
                          <button type="button" className="admin-who" onClick={() => setOpen(u.id)}>
                            <Avatar name={u.nickname ?? u.name} src={u.avatar} size={28} />
                            <span>
                              <b>{u.nickname ?? u.name}</b>
                              <small>
                                {u.email}
                                {!u.emailVerified && ' · 메일 미인증'}
                              </small>
                            </span>
                          </button>
                        </td>
                        <td>
                          <CopyText text={u.uid} label="UID 복사" />
                        </td>
                        <td>
                          <UserStatus status={u.status} />
                        </td>
                        <td className="num">{num(u.workspaces)}</td>
                        <td>{day(u.createdAt)}</td>
                        <td>{when(u.lastSeenAt)}</td>
                        <td>
                          <div className="admin-rowacts">
                            <IconButton icon={I.eye} label="자세히" onClick={() => setOpen(u.id)} />
                            {/* 자주 쓰지 않는 동작은 ⋯ 메뉴 안에: 줄마다 아이콘을 늘어놓으면 잘못 누르기 쉬웠고, 상세 창은 열기엔 너무 무거웠다 */}
                            <RowMenu
                              u={u}
                              canMessage={canMessage}
                              canSessions={canSessions}
                              canSuspend={canSuspend}
                              onMessage={() => setMessage(u)}
                              onRevoke={() => revoke(u)}
                              onSuspend={() => setSuspend(u)}
                              onUnsuspend={() => unsuspend(u)}
                            />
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

      {open && <UserDialog id={open} onClose={() => setOpen(null)} onRevoke={revoke} onUnsuspend={unsuspend} onSuspend={setSuspend} onMessage={setMessage} />}
      {message && <MessageDialog to={message} onClose={() => setMessage(null)} />}
      <ConfirmDialog ask={ask} onClose={() => setAsk(null)} />
      <ReasonDialog
        open={!!suspend}
        title="계정 정지"
        question={`${suspend?.email ?? ''} 계정을 정지할까요? 모든 기기에서 로그아웃되고, 해제할 때까지 로그인할 수 없어요.`}
        label="정지 사유 (서버 기록에 남아요)"
        confirmLabel="정지하기"
        onClose={() => setSuspend(null)}
        onConfirm={(reason) => admin.post(`/users/${encodeURIComponent(suspend!.id)}/suspend`, { reason }).then(() => list.reload())}
      />
    </>
  );
}

/**
 * 운영팀 쪽지: 사용자의 알림(벨)으로 간다 (BE POST /api/users/:id/message). 메일은 가지 않는다.
 * 보낸 제목·내용은 감사 기록에 남는다 (나중에 문의의 근거)
 */
function MessageDialog({ to, onClose }: { to: { id: string; email: string }; onClose: () => void }) {
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [sent, setSent] = useState(false);
  const act = useAction();
  return (
    <Dialog open title="쪽지 보내기" onClose={onClose} dirty={!sent && !!(title || body)}>
      {sent ? (
        <div className="stack">
          <p>{to.email}님에게 쪽지를 보냈어요. 알림에서 바로 볼 수 있어요.</p>
          <div className="actions">
            <button type="button" className="btn" onClick={onClose}>
              닫기
            </button>
          </div>
        </div>
      ) : (
        <form
          className="stack"
          onSubmit={(e) => {
            e.preventDefault();
            void act.run(() => admin.post(`/users/${encodeURIComponent(to.id)}/message`, { title: title.trim(), body: body.trim() })).then((ok) => ok && setSent(true));
          }}
        >
          <p className="muted">{to.email}님의 알림으로 가요. 메일로는 가지 않아요.</p>
          <Field label="제목">
            <input className="input" maxLength={100} required value={title} onChange={(e) => setTitle(e.target.value)} />
          </Field>
          <Field label="내용">
            <textarea className="input" rows={4} maxLength={1000} required value={body} onChange={(e) => setBody(e.target.value)} />
          </Field>
          {act.error && <ErrorLine text={act.error} />}
          <div className="actions">
            <button type="button" className="btn btn--quiet" onClick={onClose}>
              취소
            </button>
            <button type="submit" className="btn" disabled={act.busy || !title.trim() || !body.trim()} aria-busy={act.busy}>
              <Icon d={I.send} />
              보내기
            </button>
          </div>
        </form>
      )}
    </Dialog>
  );
}

/** 사용자 상세 창. 정지·해제·세션 끊기 뒤에는 창 안 숫자(세션 수·상태)도 다시 읽는다 */
type Credits = {
  balanceKrw: number;
  weekly: { limitKrw: number; remainingKrw: number } | null;
  weeklyOverrideKrw: number | null; // 이 계정만의 한 주 크레딧 (null = 지금 요금제 값)
  entries: { source: string; amountKrw: number; balanceKrw: number; reason: string | null; createdAt: string }[];
};
const CREDIT_SOURCE: Record<string, string> = { PROMO: '코드', ADMIN: '운영자', GENERATION: 'AI 시안' };

/**
 * 크레딧(원): 잔액과 최근 내역 (BE GET /api/users/:id/credits). 넣기·빼기는 재무·소유자만 (roles.ts credits, 감사 기록이 남는다).
 * 빼기는 잔액보다 많이 할 수 없다 (서버가 400). 사유는 사용자 크레딧 내역에도 보인다
 */
function CreditBox({ id }: { id: string }) {
  const editable = can(useMe().role, 'credits');
  const c = useLoad(() => admin.get<Credits>(`/users/${encodeURIComponent(id)}/credits`), [id]);
  const [amount, setAmount] = useState('');
  const [reason, setReason] = useState('');
  const act = useAction();
  return (
    <section className="stack-sm">
      <h3 data-en="Credits">크레딧</h3>
      <Loaded state={c} rows={2}>
        {(v) => (
          <>
            <p>
              잔액 <b className="figure">{won(v.balanceKrw)}</b>
              {v.weekly && (
                <span className="muted">
                  {' '}
                  · 이번 주 무료 {won(v.weekly.remainingKrw)} / {won(v.weekly.limitKrw)} (수요일 12시 초기화)
                </span>
              )}
            </p>
            {editable && <WeeklyOverride id={id} current={v.weeklyOverrideKrw} onSaved={c.reload} />}
            {v.entries.length > 0 ? (
              <ul className="wing__list">
                {v.entries.slice(0, 10).map((e, i) => (
                  <li key={i}>
                    <span className="admin-ellipsis">
                      {CREDIT_SOURCE[e.source] ?? e.source}
                      {e.reason ? ` · ${e.reason}` : ''}
                    </span>
                    <span className="muted num">
                      {e.amountKrw > 0 ? '+' : ''}
                      {won(e.amountKrw)} · {day(e.createdAt)}
                    </span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="muted">크레딧 내역이 없어요.</p>
            )}
          </>
        )}
      </Loaded>
      {editable && (
        <form
          className="stack-sm"
          onSubmit={(e) => {
            e.preventDefault();
            const n = Number(amount);
            if (!Number.isInteger(n) || n === 0) return act.setError('넣을 금액은 그대로, 뺄 금액은 앞에 -를 붙여 숫자로 적어 주세요.');
            if (!reason.trim()) return act.setError('사유를 적어 주세요.');
            void act.run(() => admin.post(`/users/${encodeURIComponent(id)}/credits`, { amountKrw: n, reason: reason.trim() })).then((ok) => {
              if (ok) {
                setAmount('');
                setReason('');
              }
              c.reload();
            });
          }}
        >
          <div className="grid-2">
            <Field label="금액 (원)" help="넣기 +5000 · 빼기 -5000">
              <input className="input num" inputMode="numeric" value={amount} onChange={(e) => setAmount(e.target.value)} />
            </Field>
            <Field label="사유" help="사용자 내역에도 보여요">
              <input className="input" maxLength={200} value={reason} onChange={(e) => setReason(e.target.value)} />
            </Field>
          </div>
          {act.error && <ErrorLine text={act.error} />}
          <div className="actions">
            <button type="submit" className="btn btn--small" disabled={act.busy} aria-busy={act.busy}>
              <Icon d={I.save} />
              적용
            </button>
          </div>
        </form>
      )}
    </section>
  );
}

/**
 * 이 계정만의 한 주 무료 크레딧 (BE PUT /api/users/:id/weekly-credit). 빈 칸 = 지금 요금제의 기본 제공 크레딧(요금제 화면)을 따른다.
 * 계약·보상으로 한 사람에게만 더(또는 덜) 줄 때 쓴다. 재무·소유자만, 감사 기록이 남는다.
 * 이번 주에 이미 쓴 금액은 그대로라, 낮추면 이번 주 남은 금액이 0에서 멈출 수 있다
 */
function WeeklyOverride({ id, current, onSaved }: { id: string; current: number | null; onSaved: () => void }) {
  const [value, setValue] = useState(current === null ? '' : String(current));
  const act = useAction();
  return (
    <form
      className="admin-weekly"
      onSubmit={(e) => {
        e.preventDefault();
        const v = value.trim();
        if (v !== '' && !/^\d+$/.test(v)) return act.setError('주간 크레딧은 원 단위 숫자로 적어 주세요. 비우면 요금제 값을 따라요.');
        void act.run(() => admin.put(`/users/${encodeURIComponent(id)}/weekly-credit`, { weeklyCreditKrw: v === '' ? null : Number(v) })).then(onSaved);
      }}
    >
      <Field label="이 계정의 주간 크레딧 (원)" help="비우면 지금 요금제의 기본 제공 크레딧 · 매주 수요일 12시 초기화">
        <input className="input num" inputMode="numeric" placeholder="요금제 값" value={value} onChange={(e) => setValue(e.target.value)} />
      </Field>
      <button type="submit" className="btn btn--small btn--quiet" disabled={act.busy} aria-busy={act.busy}>
        <Icon d={I.save} />
        저장
      </button>
      {act.error && <ErrorLine text={act.error} />}
    </form>
  );
}

function UserDialog({
  id,
  onClose,
  onRevoke,
  onUnsuspend,
  onSuspend,
  onMessage,
}: {
  id: string;
  onClose: () => void;
  onRevoke: (u: UserDetail, after: () => void) => void;
  onUnsuspend: (u: UserDetail, after: () => void) => void;
  onSuspend: (u: UserDetail) => void;
  onMessage: (u: UserDetail) => void;
}) {
  const role = useMe().role;
  const canSessions = can(role, 'userSessions');
  const canSuspend = can(role, 'userSuspend');
  const d = useLoad(() => admin.get<UserDetail>(`/users/${encodeURIComponent(id)}`), [id]);
  return (
    <Dialog open title="사용자" onClose={onClose}>
      <Loaded state={d} rows={3}>
        {(u) => (
          <div className="stack">
            <div className="admin-who admin-who--big">
              <Avatar name={u.nickname ?? u.name} src={u.avatar} size={44} />
              <span>
                <b>{u.nickname ? `${u.nickname} (${u.name})` : u.name}</b>
                <small>{u.email}</small>
              </span>
              <UserStatus status={u.status} />
            </div>
            <Facts
              rows={[
                ['UID', <CopyText text={u.uid} label="UID 복사" />],
                ['ID', <CopyText text={u.id} label="ID 복사" />],
                ['메일 인증', u.emailVerified ? '됨' : '안 됨'],
                ['로그인 방법', u.providers?.length ? u.providers.join(', ') : '-'],
                ['가입', when(u.createdAt)],
                ['마지막 접속', when(u.lastSeenAt)],
                ['열린 세션', num(u.sessions)],
                ['광고주로 받은 프로젝트', num(u.clientProjects)],
                ...(u.suspendedReason ? [['정지 사유', u.suspendedReason] as [string, string]] : []),
              ]}
            />
            <section className="stack-sm">
              <h3 data-en="Workspaces">작업실 {u.workspaces?.length ?? 0}</h3>
              {u.workspaces?.length ? (
                <ul className="wing__list">
                  {u.workspaces.map((w) => (
                    <li key={w.id}>
                      <span className="admin-ellipsis">{w.name}</span>
                      <span className="muted">{ROLE[w.role] ?? w.role}</span>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="muted">속한 작업실이 없어요.</p>
              )}
            </section>
            {/* 요금제는 계정 단위: 라이선스·결제·AI 사용량 (이 사람이 대표인 작업실 전부에 적용) */}
            {u.license && <LicenseBox id={u.id} name={u.nickname ?? u.name} deleted={st(u.status) === 'withdrawn'} license={u.license} onChanged={d.reload} />}
            {u.billing && <BillingBox billing={u.billing} onChanged={d.reload} />}
            {u.aiThisMonth && (
              <section className="stack-sm">
                <h3 data-en="AI this month">이번 달 AI 시안</h3>
                <Facts
                  rows={[
                    ['만든 장수', `${num(u.aiThisMonth.images)}장`],
                    ['원가 (공급사)', won(u.aiThisMonth.costKrw)],
                    ['청구 금액', won(u.aiThisMonth.billedKrw)],
                    ['그중 크레딧', won(u.aiThisMonth.creditKrw)],
                  ]}
                />
              </section>
            )}
            {u.usage && <UsageForm id={u.id} usage={u.usage} onSaved={d.reload} />}
            <CreditBox id={u.id} />
            {!!u.sessionList?.length && (
              <section className="stack-sm">
                <h3 data-en="Sessions">로그인된 기기 {u.sessionList.length}</h3>
                <ul className="wing__list">
                  {u.sessionList.map((x) => (
                    <li key={x.id}>
                      <span className="admin-ellipsis">
                        {x.device}
                        {x.ip && <small className="muted"> · {x.ip}</small>}
                      </span>
                      <span className="muted">마지막 {when(x.lastUsedAt)}</span>
                    </li>
                  ))}
                </ul>
              </section>
            )}
            <div className="actions">
              {can(role, 'messages') && st(u.status) !== 'withdrawn' && (
                <button type="button" className="btn btn--quiet btn--small" onClick={() => onMessage(u)}>
                  쪽지 보내기
                </button>
              )}
              {canSessions && (
                <button type="button" className="btn btn--quiet btn--small" onClick={() => onRevoke(u, d.reload)}>
                  모든 기기 로그아웃
                </button>
              )}
              {!canSuspend ? null : st(u.status) === 'suspended' ? (
                <button type="button" className="btn btn--small" onClick={() => onUnsuspend(u, d.reload)}>
                  정지 해제
                </button>
              ) : (
                st(u.status) === 'active' && (
                  <button type="button" className="btn btn--danger btn--small" onClick={() => (onSuspend(u), onClose())}>
                    정지…
                  </button>
                )
              )}
            </div>
          </div>
        )}
      </Loaded>
    </Dialog>
  );
}

/** 사용자 줄의 ⋯ 메뉴: 쪽지·세션 끊기·정지(해제). 할 수 있는 동작이 없으면 메뉴 자체를 숨긴다 */
function RowMenu(p: {
  u: { status: string };
  canMessage: boolean;
  canSessions: boolean;
  canSuspend: boolean;
  onMessage: () => void;
  onRevoke: () => void;
  onSuspend: () => void;
  onUnsuspend: () => void;
}) {
  const status = st(p.u.status);
  const items: MenuItem[] = [];
  if (p.canMessage && status !== 'withdrawn') items.push({ label: '쪽지 보내기', icon: I.message, onSelect: p.onMessage });
  if (p.canSessions) items.push({ label: '모든 기기 로그아웃', icon: I.logout, onSelect: p.onRevoke });
  if (p.canSuspend && status === 'suspended') items.push({ label: '정지 해제', icon: I.undo, onSelect: p.onUnsuspend });
  if (p.canSuspend && status === 'active') items.push({ label: '정지…', icon: I.lock, danger: true, onSelect: p.onSuspend });
  return items.length > 0 ? <Menu label="더 보기" items={items} /> : null;
}

function UsersKpis() {
  const o = useOverview().data;
  return <Kpis items={[['전체 사용자', n(o?.users.total)], ['최근 7일 가입', n(o?.users.new7d)], ['정지', n(o?.users.suspended)], ['유료 계정', n(o && o.licenses.pro + o.licenses.max + o.licenses.enterprise), 'PRO·MAX·ENTERPRISE']]} />;
}
const n = (v: number | null | undefined) => (v == null ? '-' : v.toLocaleString('ko-KR'));
