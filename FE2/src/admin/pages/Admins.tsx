// 관리자 계정 (소유자만): 목록, 만들기(임시 비밀번호는 만든 창에서 한 번만 보인다), 이름·역할 바꾸기, 2단계 인증 초기화,
// 세션 끊기, 막기·풀기. 동작은 모두 그 자리 창에서 끝낸다 (BE src/admin/admin-accounts.service.ts).
import { useState } from 'react';
import { Avatar, ConfirmDialog, Dialog, Empty, ErrorLine, Field, I, Icon, IconButton, Loaded, useAction, useLoad, type ConfirmAsk } from '../../core/ui';
import { admin, num, when } from '../api';
import { Chip, Head } from '../parts';
import { ROLE_HELP, ROLE_LABEL, ROLES, useMe, type Role } from '../session';
import { copyText } from '../../core/platform';
import { USERNAME, USERNAME_HELP } from '../Auth';

export type AdminRow = {
  id: string;
  username: string; // 로그인 아이디
  email: string | null; // 연락용 (선택)
  name: string;
  role: Role;
  totpEnabled: boolean;
  mustChangePassword: boolean;
  disabledAt: string | null;
  lastLoginAt: string | null;
  lastLoginIp: string | null;
  lockedUntil: string | null;
  createdAt: string;
  sessions: number;
};

export function RoleChip({ role }: { role: Role }) {
  return <span className={`admin-role admin-role--${role.toLowerCase()}`}>{ROLE_LABEL[role]}</span>;
}

function State({ a }: { a: AdminRow }) {
  if (a.disabledAt) return <Chip tone="stone">막힘</Chip>;
  if (a.lockedUntil) return <Chip tone="clay">잠김</Chip>;
  if (a.mustChangePassword) return <Chip tone="honey">비밀번호 바꾸기 전</Chip>;
  if (!a.totpEnabled) return <Chip tone="honey">2단계 인증 전</Chip>;
  return <Chip tone="olive">활성</Chip>;
}

export default function Admins() {
  const me = useMe();
  const list = useLoad(() => admin.get<AdminRow[]>('/admins'), []);
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState<AdminRow | null>(null);
  const [ask, setAsk] = useState<ConfirmAsk | null>(null);
  const run = (a: AdminRow, path: string) => () => admin.post(`/admins/${encodeURIComponent(a.id)}/${path}`).then(list.reload);

  return (
    <>
      <Head en="Admins" title="관리자" lead="관리자 화면에 들어오는 사람과 역할이에요. 만들면 임시 비밀번호가 한 번 보이고, 첫 로그인에서 비밀번호와 2단계 인증을 정해요.">
        <button type="button" className="btn" onClick={() => setCreating(true)}>
          <Icon d={I.userPlus} />
          관리자 만들기
        </button>
      </Head>
      <Loaded state={list} rows={4}>
        {(rows) =>
          rows.length === 0 ? (
            <Empty title="관리자가 없어요" line="관리자 만들기로 시작해요." />
          ) : (
            <div className="admin-table" role="region" aria-label="관리자 목록 표" tabIndex={0}>
              <table className="table">
                <thead>
                  <tr>
                    <th scope="col">관리자</th>
                    <th scope="col">역할</th>
                    <th scope="col">상태</th>
                    <th scope="col">마지막 로그인</th>
                    <th scope="col" className="num">
                      세션
                    </th>
                    <th scope="col">
                      <span className="visually-hidden">동작</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((a) => {
                    const self = a.id === me.id;
                    return (
                      <tr key={a.id}>
                        <td>
                          <span className="admin-who admin-who--line">
                            <Avatar name={a.name} size={28} />
                            <span>
                              <b>
                                {a.name}
                                {self && <span className="muted"> (나)</span>}
                              </b>
                              <small>{a.username}{a.email ? ` · ${a.email}` : ''}</small>
                            </span>
                          </span>
                        </td>
                        <td>
                          <RoleChip role={a.role} />
                        </td>
                        <td>
                          <State a={a} />
                        </td>
                        <td>
                          <span className="admin-two">
                            <span>{when(a.lastLoginAt)}</span>
                            {a.lastLoginIp && <small title="마지막 로그인 접속 주소">{a.lastLoginIp}</small>}
                          </span>
                        </td>
                        <td className="num">{num(a.sessions)}</td>
                        <td>
                          <div className="admin-rowacts">
                            <IconButton icon={I.edit} label="이름·역할 바꾸기" onClick={() => setEditing(a)} />
                            <IconButton
                              icon={I.shield}
                              label="2단계 인증 초기화"
                              disabled={!a.totpEnabled}
                              onClick={() =>
                                setAsk({
                                  title: '2단계 인증 초기화',
                                  question: `${a.username}의 2단계 인증을 초기화하고 모든 기기에서 로그아웃할까요? 다음 로그인에서 휴대폰 인증 앱을 다시 등록해요. 휴대폰을 잃어버렸을 때 써요.`,
                                  confirmLabel: '초기화',
                                  onConfirm: run(a, 'totp/reset'),
                                })
                              }
                            />
                            <IconButton
                              icon={I.logout}
                              label="모든 기기 로그아웃"
                              disabled={a.sessions === 0}
                              onClick={() =>
                                setAsk({
                                  title: '모든 기기 로그아웃',
                                  question: `${a.username} 계정을 모든 기기에서 로그아웃할까요?`,
                                  confirmLabel: '모두 로그아웃',
                                  onConfirm: run(a, 'sessions/revoke'),
                                })
                              }
                            />
                            {a.disabledAt || a.lockedUntil ? (
                              <IconButton
                                icon={I.undo}
                                label={a.disabledAt ? '계정 활성화' : '잠금 풀기'}
                                onClick={() =>
                                  setAsk({
                                    title: a.disabledAt ? '계정 활성화' : '잠금 풀기',
                                    question: `${a.username} 계정을 다시 활성화할까요?`,
                                    confirmLabel: '풀기',
                                    danger: false,
                                    onConfirm: run(a, 'enable'),
                                  })
                                }
                              />
                            ) : (
                              !self && (
                                <IconButton
                                  icon={I.lock}
                                  label="비활성화"
                                  tone="danger"
                                  onClick={() =>
                                    setAsk({
                                      title: '관리자 비활성화',
                                      question: `${a.username} 계정을 비활성화할까요? 모든 기기에서 로그아웃되고 다시 활성화할 때까지 로그인할 수 없어요. 기록은 유지돼요.`,
                                      confirmLabel: '비활성화',
                                      onConfirm: run(a, 'disable'),
                                    })
                                  }
                                />
                              )
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )
        }
      </Loaded>

      {creating && <CreateDialog onClose={() => setCreating(false)} onMade={list.reload} />}
      {editing && <EditDialog a={editing} onClose={() => setEditing(null)} onSaved={list.reload} />}
      <ConfirmDialog ask={ask} onClose={() => setAsk(null)} />
    </>
  );
}

function RolePicker({ value, onChange }: { value: Role; onChange: (r: Role) => void }) {
  return (
    <fieldset className="admin-roles">
      <legend className="field__label">역할</legend>
      {ROLES.map((r) => (
        <label key={r} className="admin-roles__item">
          <input type="radio" name="admin-role" value={r} checked={value === r} onChange={() => onChange(r)} />
          <RoleChip role={r} />
          <small>{ROLE_HELP[r]}</small>
        </label>
      ))}
    </fieldset>
  );
}

function CreateDialog({ onClose, onMade }: { onClose: () => void; onMade: () => void }) {
  const [f, setF] = useState<{ username: string; email: string; name: string; role: Role }>({ username: '', email: '', name: '', role: 'SUPPORT' });
  const [made, setMade] = useState<{ admin: AdminRow; tempPassword: string } | null>(null);
  const [copied, setCopied] = useState(false);
  const act = useAction();
  const ready = USERNAME.test(f.username.trim().toLowerCase()) && f.name.trim();
  return (
    <Dialog open title={made ? '관리자를 만들었어요' : '관리자 만들기'} onClose={onClose} dirty={!made && !!(f.username || f.email || f.name)}>
      {made ? (
        <div className="stack">
          <p>
            <b>{made.admin.name} ({made.admin.username})</b>에게 아이디와 아래 임시 비밀번호를 안전한 방법(직접 전달 등)로 알려 주세요. <b>이 창을 닫으면 다시 볼 수 없어요.</b> 첫 로그인에서 비밀번호를 바꾸고 2단계 인증을 등록해요.
          </p>
          <div className="admin-temp">
            <code className="admin-code">{made.tempPassword}</code>
            <IconButton
              icon={copied ? I.check : I.copy}
              label={copied ? '복사했어요' : '복사'}
              onClick={() => void copyText(made.tempPassword).then(() => setCopied(true), () => undefined)}
            />
          </div>
          <div className="actions">
            <button type="button" className="btn" onClick={onClose}>
              확인
            </button>
          </div>
        </div>
      ) : (
        <form
          className="stack"
          onSubmit={(e) => {
            e.preventDefault();
            if (!ready) return;
            void act.run(async () => {
              setMade(await admin.post('/admins', { username: f.username.trim(), email: f.email.trim() || null, name: f.name.trim(), role: f.role }));
              onMade();
            });
          }}
        >
          <div className="admin-grid">
            <Field label="이름">
              <input className="input" maxLength={50} value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} />
            </Field>
            <Field label="아이디" help={USERNAME_HELP}>
              <input className="input" autoCapitalize="none" spellCheck={false} maxLength={32} value={f.username} onChange={(e) => setF({ ...f, username: e.target.value })} />
            </Field>
          </div>
          <Field label="이메일 (선택)" help="연락용이에요. 로그인에는 쓰지 않아요.">
            <input className="input" type="email" maxLength={255} value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} />
          </Field>
          <RolePicker value={f.role} onChange={(role) => setF({ ...f, role })} />
          {act.error && <ErrorLine text={act.error} />}
          <div className="actions">
            <button type="button" className="btn btn--quiet" onClick={onClose}>
              취소
            </button>
            <button type="submit" className="btn" disabled={act.busy || !ready} aria-busy={act.busy}>
              만들기
            </button>
          </div>
        </form>
      )}
    </Dialog>
  );
}

function EditDialog({ a, onClose, onSaved }: { a: AdminRow; onClose: () => void; onSaved: () => void }) {
  const [name, setName] = useState(a.name);
  const [role, setRole] = useState<Role>(a.role);
  const act = useAction();
  const changed = name.trim() !== a.name || role !== a.role;
  return (
    <Dialog open title="이름·역할 바꾸기" onClose={onClose} dirty={changed}>
      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault();
          if (!changed || !name.trim()) return;
          void act.run(() => admin.patch(`/admins/${encodeURIComponent(a.id)}`, { name: name.trim(), role }).then(onSaved)).then((ok) => ok && onClose());
        }}
      >
        <p className="muted">{a.username} · 역할은 바로 적용돼요 (이미 열린 화면도 다음 요청부터).</p>
        <Field label="이름">
          <input className="input" maxLength={50} value={name} onChange={(e) => setName(e.target.value)} />
        </Field>
        <RolePicker value={role} onChange={setRole} />
        {act.error && <ErrorLine text={act.error} />}
        <div className="actions">
          <button type="button" className="btn btn--quiet" onClick={onClose}>
            취소
          </button>
          <button type="submit" className="btn" disabled={act.busy || !changed || !name.trim()} aria-busy={act.busy}>
            저장
          </button>
        </div>
      </form>
    </Dialog>
  );
}
