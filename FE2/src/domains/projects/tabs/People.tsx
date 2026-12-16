import { useState } from 'react';
import { ApiError, api, type Invitation, type Member } from '../../../core/api';
import { showUid, UID_RE, type UidPerson } from '../../../core/invite';
import { ROLE, day } from '../../../core/labels';
import { setQuery, useLocation } from '../../../core/router';
import { usePresence } from '../../../core/presence';
import { Avatar, ConfirmButton, Dialog, ErrorLine, Field, I, Icon, IconButton, Loaded, Tabs, useAction, useLoad } from '../../../core/ui';
import { openDm } from '../../../core/dm';
import type { Ctx } from '../Project';
import { TeamChip, type TeamRoleBadge } from '../../workspaces/TeamRoles';
import { useRefreshOnFocus } from '../../../core/useRefreshOnFocus';

/** 참여자 (BE ProjectMemberView). displayName = 보이는 이름(작업실 별명 → 계정 별명 → 이름), teamRoles = 담당자의 팀 역할 (광고주는 []) */
type Participant = { userId: string; uid: string; name: string; displayName: string; email: string | null; role: 'ASSIGNEE' | 'CLIENT'; avatar: string | null; teamRoles: TeamRoleBadge[] };
/** 광고주 초대 목록의 한 줄. UID로 보낸 초대는 초대한 쪽에 받는 사람 이메일을 숨기므로 email이 null이고 invitee가 온다
    (core/api의 Invitation은 다른 화면과 함께 쓰므로 여기서만 넓혀 쓴다) */
type PendingInvite = Omit<Invitation, 'email'> & { email: string | null; invitee: UidPerson | null };

type Side = 'team' | 'clients';
const SIDES: { key: Side; role: Participant['role']; label: string; icon: string }[] = [
  { key: 'team', role: 'ASSIGNEE', label: '담당 팀원', icon: I.users },
  // 광고주 전용 아이콘이 core/icons에 없어 거래를 뜻하는 꼬리표로 둔다
  { key: 'clients', role: 'CLIENT', label: '광고주', icon: I.tag },
];

export default function PeopleTab({ ctx }: { ctx: Ctx }) {
  const pid = ctx.project.id;
  const people = useLoad(() => api.get<Participant[]>(`/projects/${pid}/members`), [pid]);
  const team = !ctx.isClient;
  const writable = !ctx.project.archivedAt && ctx.project.status !== 'CLOSED';
  // 고른 탭은 주소(?people=clients)에 둔다: 광고주를 초대하다 새로고침하거나 링크를 넘겨도 같은 탭이 열린다.
  // 기본(담당 팀원)일 때는 주소에서 지워 주소를 짧게 둔다
  const side: Side = useLocation().query.get('people') === 'clients' ? 'clients' : 'team';
  const now = SIDES.find((s) => s.key === side)!;
  // 대기 중 광고주 초대는 BE가 MANAGER·담당자에게만 보여 준다(그 밖은 403). 보관된 프로젝트에서도 읽을 수는 있어서 canWrite가 아니라 역할로 가른다
  const seesPending = team && (ctx.canManage || ctx.project.myAccess?.projectRole === 'ASSIGNEE');
  // 대기 초대를 초대 폼 아래가 아니라 이 탭에서 읽는다: 광고주 목록 아래에 함께 보여야 '보낸 초대가 사라졌다'고 착각해 다시 보내지 않는다
  // 목록은 페이지로 온다(기본 20): 최대 100을 한 번에 받아 '대기 n'과 취소할 줄이 20에서 잘리지 않게.
  // shortcut: 대기 초대가 100개를 넘으면 그 뒤는 안 보인다, 그럴 일이 생기면 meta.total로 다음 페이지를 읽는다
  const pending = useLoad(() => (seesPending ? api.get<PendingInvite[]>(`/projects/${pid}/clients/invitations?size=100`) : Promise.resolve([])), [pid, seesPending]);
  // 광고주가 다른 창(메일)에서 초대를 수락하고 돌아오면 참여자·대기 초대가 함께 바뀌므로 둘 다 다시 읽는다
  useRefreshOnFocus(people.reload, { projectId: pid });
  useRefreshOnFocus(pending.reload, { projectId: pid });
  // 담당자가 바뀌면 프로젝트 머리의 담당자와 내 권한(나를 빼면 고칠 수 없게 됨)도 바뀌므로 함께 다시 불러온다.
  // 대기 초대도 다시 읽는다: 담당자를 빼면 BE가 그 사람이 보낸 대기 초대도 취소하므로
  const changed = () => {
    people.reload();
    ctx.reload();
    pending.reload();
  };
  const ps = people.data ?? [];
  // 참여자 사진의 접속 상태 점 (슬랙처럼, core/presence.ts)
  const presence = usePresence(ps.map((p) => p.userId));
  const waiting = pending.data ?? [];
  // 탭마다 그 사람들에게 하는 일만 옆에 둔다: 팀원 탭에서 광고주 초대 폼이 보이면 '여기서 팀원을 초대하나?' 하고 헷갈린다
  const showAssign = team && writable && side === 'team' && ctx.canManage && !!ctx.project.workspace?.id;
  const showInvite = team && writable && side === 'clients' && ctx.canWrite;

  return (
    <div className="stack">
      <Tabs
        label="사람 나누기"
        // 숫자 배지는 '참여한 사람' 수 그대로 두고, 기다리는 초대는 이름 옆에 덧붙인다: 초대만 보낸 뒤에도 탭에서 '0'만 보이지 않게
        items={SIDES.map((s) => ({
          key: s.key,
          label: s.key === 'clients' && waiting.length > 0 ? `${s.label} · 대기 ${waiting.length}` : s.label,
          icon: s.icon,
          count: ps.filter((p) => p.role === s.role).length,
        }))}
        value={side}
        onChange={(k) => setQuery('people', k === 'team' ? null : k)}
        idPrefix="people-tab"
        panelId="people-panel"
      />
      <div id="people-panel" role="tabpanel" aria-labelledby={`people-tab-${side}`} className="split">
        <Loaded state={people} rows={3}>
          {(all) => {
            const group = all.filter((p) => p.role === now.role);
            const assignee = now.role === 'ASSIGNEE';
            const invites = assignee ? [] : waiting;
            // 빈 문장은 참여자도 기다리는 초대도 없다고 '확인했을 때'만: 대기 초대를 아직 읽는 중이거나 못 읽었는데
            // '아직 초대한 광고주가 없어요'가 뜨면 이미 보낸 초대를 다시 보내게 된다
            const invitesKnown = assignee || (pending.data !== undefined && !pending.error);
            return (
              <div className="stack">
              {/* 대기 초대를 못 읽어도(네트워크 등) 참여자 목록은 그대로 보이게, 오류만 한 줄로 알린다. 빈 목록일 때도 보이게 갈래 밖에 둔다 */}
              {!assignee && pending.error && <ErrorLine text={pending.error} />}
              {group.length === 0 && invites.length === 0 && invitesKnown && (
                <p className="muted">{assignee ? '아직 맡은 사람이 없어요.' : '아직 초대한 광고주가 없어요.'}</p>
              )}
              {group.length > 0 && (
              <ul className="people" role="list">
                {group.map((p) => (
                  <li key={p.userId} className="person">
                    <Avatar name={p.displayName} src={p.avatar} size={44} presence={presence[p.userId]} person={p.userId} />
                    <span className="person__main">
                      {/* 팀 화면과 같게 '별명 (이름)': 별명만 보면 누군지 헷갈리고, 이름만 보면 팀에서 부르는 이름과 다르다 */}
                      {/* 이름 줄 끝에 이 프로젝트에서 맡은 일(담당·광고주): '별명 (이름) [담당]'을 한눈에 */}
                      {/* 작업실 팀원 목록(Team.tsx)과 같게: 팀 역할 칩도 이름 줄 안에 (따로 한 줄을 쓰지 않게) */}
                      <span className="person__name team-name-line">
                        {p.displayName}
                        {p.displayName !== p.name && <span className="muted"> ({p.name})</span>}
                        <span className="chip chip--small">{assignee ? '담당' : '광고주'}</span>
                        {p.teamRoles.map((r) => (
                          <TeamChip key={r.id} role={r} />
                        ))}
                      </span>
                      {/* 이메일 · UID를 한 줄로 (이름이 같은 사람을 가르고 UID로 다시 초대할 때 맞춰 보려고) */}
                      <span className="muted">
                        {p.email && `${p.email} · `}UID {showUid(p.uid)}
                      </span>
                    </span>
                    {/* 쪽지: 같은 프로젝트로 묶인 사람에게 그 자리에서 쪽지 창을 연다 (shell/Messages.tsx) */}
                    {p.userId !== ctx.me.id && (
                      <IconButton icon={I.message} label={`${p.displayName}님에게 쪽지 보내기`} data-tip="쪽지" onClick={() => openDm({ userId: p.userId })} />
                    )}
                    {team && writable && (assignee ? ctx.canManage : ctx.canWrite) && (
                      <ConfirmButton
                        label={`${p.displayName}님 빼기`}
                        icon={I.userMinus}
                        question={`${p.displayName}님을 이 프로젝트에서 뺄까요?`}
                        confirmLabel="빼기"
                        onConfirm={() => api.del(assignee ? `/projects/${pid}/assignees/${p.userId}` : `/projects/${pid}/clients/${p.userId}`).then(changed)}
                      />
                    )}
                  </li>
                ))}
              </ul>
              )}
              {invites.length > 0 && (
                <section className="stack-sm" aria-labelledby="people-pending-title">
                  <h3 id="people-pending-title">
                    기다리는 초대 <span className="count">{invites.length}</span>
                  </h3>
                  <ul className="people" role="list">
                    {invites.map((i) => {
                      // UID 초대는 이메일이 숨겨져 있으니 얼굴·이름·UID로 누군지 알린다
                      const who = i.invitee ? i.invitee.displayName : i.email ?? '';
                      return (
                        <li key={i.id} className="person people-pending">
                          <Avatar name={who} src={i.invitee?.avatar} size={44} person={i.invitee?.userId} />
                          <span className="person__main">
                            <span className="person__name">
                              {who}
                              <span className="chip chip--small">초대함</span>
                            </span>
                            {i.invitee && <span className="muted">UID {showUid(i.invitee.uid)}</span>}
                            <span className="muted">{day(i.expiresAt)}까지 기다려요</span>
                          </span>
                          {writable && ctx.canWrite && (
                            // 잘못 누르면 받은 메일의 링크가 바로 막힌다: 한 번 묻고, 이미 처리된 초대(404) 같은 실패도 창에 보여 준다
                            // 작은 X 아이콘은 취소 기능이 있는 줄 몰라 보였다: 글자 단추로 둔다
                            <ConfirmButton
                              label="초대 취소"
                              className="btn btn--quiet btn--small"
                              question={`${who} 초대를 취소할까요? 보낸 초대 메일의 링크로는 더 들어올 수 없어요.`}
                              confirmLabel="초대 취소"
                              // 이미 수락·취소된 초대면 404가 온다: 실패해도 목록을 다시 불러와 남은 초대만 보이게 한다
                              onConfirm={() => api.del(`/projects/${pid}/clients/invitations/${i.id}`).finally(pending.reload)}
                            />
                          )}
                        </li>
                      );
                    })}
                  </ul>
                </section>
              )}
              </div>
            );
          }}
        </Loaded>
        {(showAssign || showInvite) && (
          <aside className="stack-xl">
            {/* key: 왼쪽 목록에서 빼거나 저장해 담당이 바뀌면 체크 상태를 새 담당으로 다시 시작한다 (옛 체크가 남으면 저장 때 뺀 사람을 다시 맡긴다) */}
            {showAssign && (() => {
              const assigned = ps.filter((p) => p.role === 'ASSIGNEE').map((p) => p.userId);
              return <Assign key={assigned.join()} pid={pid} wid={ctx.project.workspace!.id!} assigned={assigned} onDone={changed} />;
            })()}
            {showInvite && <InviteClient pid={pid} onSent={pending.reload} />}
          </aside>
        )}
      </div>
    </div>
  );
}

/**
 * 담당 정하기: 새 프로젝트 창과 같은 사람 카드 목록. 지금 맡은 사람은 체크된 채로 시작해 누가 맡고 있는지 보이고,
 * 체크를 풀면 뺄 수 있다. 저장하면 처음(assigned)과 비교해 새로 고른 사람은 맡기고(POST), 푼 사람은 뺀다(DELETE)
 */
function Assign({ pid, wid, assigned, onDone }: { pid: string; wid: string; assigned: string[]; onDone: () => void }) {
  const members = useLoad(() => api.get<Member[]>(`/workspaces/${wid}/members`), [wid]);
  const [picked, setPicked] = useState<string[]>(assigned);
  const act = useAction();
  const add = picked.filter((id) => !assigned.includes(id));
  const remove = assigned.filter((id) => !picked.includes(id));
  return (
    <form
      className="panel stack"
      onSubmit={(e) => {
        e.preventDefault();
        act
          .run(async () => {
            // 하나씩 보낸다: 중간에 실패하면 거기서 멈추고 오류를 보인다.
            // shortcut: 실패 전에 된 것은 assigned에 반영되지 않아 다시 저장하면 409가 날 수 있다, 자주 나면 실패 때도 참여자를 다시 읽는다
            for (const userId of add) await api.post(`/projects/${pid}/assignees`, { userId });
            for (const userId of remove) await api.del(`/projects/${pid}/assignees/${userId}`);
          })
          .then((ok) => ok && onDone());
      }}
    >
      <h3>담당 정하기</h3>
      <fieldset className="field">
        <legend className="field__label">누가 맡나요</legend>
        <Loaded state={members} rows={2}>
          {(ms) => (
            <div className="pick-people">
              {ms.map((m) => (
                <label key={m.userId} className="pick-person">
                  <input
                    type="checkbox"
                    checked={picked.includes(m.userId)}
                    onChange={(e) => setPicked(e.target.checked ? [...picked, m.userId] : picked.filter((x) => x !== m.userId))}
                  />
                  <Avatar name={m.displayName ?? m.name} src={m.avatar} size={36} person={m.userId} />
                  <span className="pick-person__text">
                    <b>{m.displayName ?? m.name}</b>
                    <span className="plist-role">
                      {m.displayName && m.displayName !== m.name ? `${m.name} · ` : ''}
                      {ROLE[m.role as 'MEMBER'] ?? m.role}
                    </span>
                  </span>
                  <span className="pick-person__mark" aria-hidden="true">
                    <Icon d={I.check} />
                  </span>
                </label>
              ))}
            </div>
          )}
        </Loaded>
      </fieldset>
      {act.error && <ErrorLine text={act.error} />}
      <div className="actions">
        <button type="submit" className="btn" disabled={act.busy || (!add.length && !remove.length)} aria-busy={act.busy}>
          <Icon d={I.check} />
          저장
        </button>
      </div>
    </form>
  );
}

/** onSent: 보낸 초대가 왼쪽 '기다리는 초대'에 바로 보이게 탭이 가진 대기 목록을 다시 읽는다 */
function InviteClient({ pid, onSent }: { pid: string; onSent: () => void }) {
  // 이메일로: 아직 가입 안 한 광고주도 부를 수 있다. UID로: 이미 가입한 광고주가 알려 준 9자리 번호로 (이메일을 몰라도 된다)
  const [by, setBy] = useState<'email' | 'uid'>('email');
  const [email, setEmail] = useState('');
  const [uidText, setUidText] = useState('');
  const [sent, setSent] = useState('');
  const act = useAction();
  // 메신저로 받은 번호를 '123 456 789'·'123-456-789'처럼 붙여 넣어도 되게 공백·하이픈은 지우고 본다
  const uid = uidText.replace(/[\s-]/g, '');
  // 9자리가 되면 바로 찾아 '이 사람이 맞는지' 얼굴과 이름을 보여 준다: 번호 한 자리만 틀려도 엉뚱한 사람에게 초대가 가므로.
  // 없는 번호(404)와 모양이 틀린 번호는 같은 문장으로: 서버도 없는 이유를 나누지 않는다
  const found = useLoad(async (): Promise<UidPerson | 'missing' | null> => {
    if (by !== 'uid' || uid.length !== 9) return null;
    if (!UID_RE.test(uid)) return 'missing';
    try {
      return await api.get<UidPerson>(`/users/by-uid/${uid}`);
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) return 'missing';
      throw e;
    }
  }, [by, uid]);
  const person = found.data && found.data !== 'missing' && found.data.uid === uid ? found.data : null;
  const ready = by === 'email' ? !!email.trim() : !!person && !found.loading;
  // 9자리를 넘었거나 숫자가 아닌 글자가 섞이면 찾기를 아예 안 하므로, 말없이 단추만 꺼져 있지 않게 모양부터 알린다
  const uidShape = uid.length > 9 || /\D/.test(uid) ? '9자리 숫자예요.' : '';
  // 받는 사람을 바꿔 쓰면 앞사람에게 난 오류·보낸 알림은 새 사람 얘기처럼 읽히므로 지운다
  const editing = () => (act.setError(''), setSent(''));

  return (
    <div className="panel stack">
      <h3>광고주 초대하기</h3>
      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault();
          act.run(async () => {
            if (by === 'email') {
              await api.post(`/projects/${pid}/clients/invitations`, { email });
              setSent(`${email}로 초대 메일을 보냈어요. 가입하고 수락하면 이 프로젝트를 볼 수 있어요.`);
              setEmail('');
            } else if (person) {
              await api.post(`/projects/${pid}/clients/invitations`, { uid: person.uid });
              setSent(`${person.displayName}님에게 초대를 보냈어요. 수락하면 이 프로젝트를 볼 수 있어요.`);
              setUidText('');
            }
            onSent();
          });
        }}
      >
        {/* 같은 name이어야 브라우저가 한 무리로 보고 화살표로 오가며 Tab 한 번에 들어온다 */}
        <div className="seg" role="radiogroup" aria-label="어떻게 초대할까요">
          <label className="seg__item">
            <input type="radio" name="people-invite-by" checked={by === 'email'} onChange={() => (setBy('email'), act.setError(''))} />
            <Icon d={I.mail} />
            이메일로
          </label>
          <label className="seg__item">
            <input type="radio" name="people-invite-by" checked={by === 'uid'} onChange={() => (setBy('uid'), act.setError(''))} />
            <Icon d={I.key} />
            UID로
          </label>
        </div>
        {by === 'email' ? (
          <Field label="광고주 이메일" help="광고주는 이 프로젝트만 볼 수 있어요.">
            <input className="input" type="email" autoComplete="off" value={email} onChange={(e) => (setEmail(e.target.value), editing())} required />
          </Field>
        ) : (
          <Field label="광고주 UID" help="광고주가 알려 준 9자리 번호예요. 광고주는 이 프로젝트만 볼 수 있어요." error={uidShape}>
            <input
              className="input"
              inputMode="numeric"
              autoComplete="off"
              placeholder="123456789"
              maxLength={15}
              value={uidText}
              onChange={(e) => (setUidText(e.target.value), editing())}
              aria-invalid={!!uidShape}
              required
            />
          </Field>
        )}
        {/* 알림 칸은 UID로일 때 늘 붙어 있고 안의 내용만 바뀐다: 내용과 함께 새로 끼워 넣은 live 칸은 화면 읽기 프로그램이 자주 놓친다 */}
        {by === 'uid' && (
          <div role="status" aria-live="polite">
            {uid.length === 9 &&
              !uidShape &&
              (found.loading ? (
                <p className="muted">찾는 중…</p>
              ) : found.error ? (
                // 429·네트워크 오류는 번호를 고치지 않고도 다시 찾을 수 있어야 한다(Loaded와 같은 모양)
                <p className="error-line">
                  {found.error}{' '}
                  <button type="button" className="text-btn" onClick={found.reload}>
                    다시 찾기
                  </button>
                </p>
              ) : person ? (
                <p className="people-invitee">
                  <Avatar name={person.displayName} src={person.avatar} size={32} person={person.userId} />
                  <strong>{person.displayName}</strong>
                  <span className="muted">{person.uid}</span>
                </p>
              ) : (
                found.data === 'missing' && <p className="error-line">찾을 수 없는 UID예요.</p>
              ))}
          </div>
        )}
        {act.error && <ErrorLine text={act.error} />}
        {sent && <p className="notice" role="status">{sent}</p>}
        <button type="submit" className="btn btn--quiet" disabled={act.busy || !ready}>
          <Icon d={I.send} />
          {by === 'email' ? '초대 메일 보내기' : '초대 보내기'}
        </button>
      </form>
    </div>
  );
}

/**
 * 떠 있는 창으로 담당 맡기기·광고주 초대 (프로젝트 목록 ⋯, 브리프 옆 '초대하기', 작업실 홈 '초대하기'가 같이 쓴다).
 * 사람 탭으로 화면을 옮기지 않고 그 자리에서 끝낸다: 화면이 바뀌면 보던 목록·위치를 잃어 동선이 꼬인다.
 * assign은 작업실 id가 있어야 한다(팀원 목록). 이미 맡은 사람 표시를 위해 창이 열릴 때 참여자를 한 번 읽는다
 */
export function PeopleDialog({ pid, wid, mode, title, onClose, onDone }: { pid: string; wid?: string | null; mode: 'assign' | 'client'; title?: string; onClose: () => void; onDone?: () => void }) {
  const people = useLoad(() => (mode === 'assign' ? api.get<Participant[]>(`/projects/${pid}/members`) : Promise.resolve([] as Participant[])), [pid, mode]);
  return (
    <Dialog open title={title ?? (mode === 'assign' ? '팀원에게 맡기기' : '광고주 초대')} onClose={onClose}>
      <div className="people-dialog">
        {mode === 'assign' && wid ? (
          <Loaded state={people} rows={1}>
            {(ps) => (
              <Assign
                pid={pid}
                wid={wid}
                assigned={ps.filter((p) => p.role === 'ASSIGNEE').map((p) => p.userId)}
                onDone={() => {
                  onDone?.();
                  onClose();
                }}
              />
            )}
          </Loaded>
        ) : (
          <InviteClient pid={pid} onSent={() => onDone?.()} />
        )}
      </div>
    </Dialog>
  );
}
