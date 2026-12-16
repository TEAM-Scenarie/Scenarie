import { useState, type CSSProperties } from 'react';
import { api } from '../../core/api';
import { ConfirmButton, Dialog, ErrorLine, Field, I, Icon, IconButton, useAction } from '../../core/ui';

/**
 * 팀 역할 (디스코드의 역할 색 표시처럼): 디자이너·촬영·편집 같은 "하는 일"을 색 칩으로 붙인다.
 * 권한 역할(대표·관리자·팀원 = 무엇을 할 수 있나)과는 따로다. 그래서 칩은 색 점 + 이름, 권한은 글자로만 보여 둘이 섞여 보이지 않게 한다.
 * 만들기·고치기·지우기·붙이기는 관리자 이상, 팀원은 보기만 (BE가 403으로 막는다)
 */
export type TeamRoleBadge = { id: string; name: string; color: string };
/** GET /workspaces/:wid/team-roles 한 줄. position 순서로 온다 */
export type TeamRole = TeamRoleBadge & { position: number; memberCount: number };

/** BE TEAM_ROLE_COLORS(workspace.schema.ts)와 같은 값·순서. 밖의 색은 BE가 400으로 막으니 고칠 때 둘을 같이 고친다 */
export const TEAM_ROLE_COLORS = [
  ['#e5484d', '빨강'],
  ['#f76b15', '주황'],
  ['#ffb224', '노랑'],
  ['#30a46c', '초록'],
  ['#12a594', '청록'],
  ['#0090ff', '파랑'],
  ['#3e63dd', '남색'],
  ['#8e4ec6', '보라'],
  ['#d6409f', '분홍'],
  ['#8b8d98', '회색'],
] as const;
const TEAM_ROLE_MAX = 30; // BE 작업실당 상한 (넘으면 409 TEAM_ROLE_LIMIT_EXCEEDED)

/**
 * 팀 역할 칩: 색 점 + 이름, 배경은 같은 색을 옅게 (색은 --team으로 넘겨 app.css에서 섞는다).
 * onClick이 있으면 누를 수 있는 거르기 단추가 되고, pressed로 지금 거르는 중인지 알린다
 */
export function TeamChip({ role, pressed, onClick }: { role: TeamRoleBadge; pressed?: boolean; onClick?: () => void }) {
  const style = { '--team': role.color } as CSSProperties;
  const body = (
    <>
      <span className="team-chip__dot" aria-hidden="true" />
      {role.name}
    </>
  );
  return onClick ? (
    <button type="button" className="team-chip" style={style} aria-pressed={!!pressed} onClick={onClick}>
      {body}
    </button>
  ) : (
    <span className="team-chip" style={style}>
      {body}
    </span>
  );
}

/** 관리자 이상이 보는 팀 역할 칸: 목록(몇 명이 받았나) + 만들기·고치기·지우기 */
export function TeamRoles({ wid, roles, onChange }: { wid: string; roles: TeamRole[]; onChange: () => void }) {
  // null = 창 닫힘, 'new' = 새로 만들기, 그 밖 = 그 역할 고치기
  const [editing, setEditing] = useState<TeamRole | 'new' | null>(null);
  const full = roles.length >= TEAM_ROLE_MAX;
  return (
    <div className="wing__box stack">
      <div className="version-row">
        <h3>팀 역할</h3>
        {/* 초대 칸의 '받는 사람 더하기'와 같은 초록 + 네모: 더하기는 어디서나 같은 모양으로 알아보게 */}
        <IconButton icon={I.plus} label={full ? `팀 역할은 ${TEAM_ROLE_MAX}개까지` : '팀 역할 만들기'} className="invite-to__plus" disabled={full} onClick={() => setEditing('new')} />
      </div>
      <p className="muted">{full ? `팀 역할은 ${TEAM_ROLE_MAX}개까지 만들 수 있어요.` : '디자이너·촬영처럼 하는 일을 색으로 표시해요. 대표·관리자·팀원 권한과는 따로예요.'}</p>
      {roles.length === 0 ? (
        <p className="muted">아직 팀 역할이 없어요.</p>
      ) : (
        <ul className="plain stack-sm">
          {roles.map((r) => (
            <li key={r.id} className="version-row">
              <span className="team-roles__name">
                <TeamChip role={r} />
                <span className="muted">{r.memberCount}명</span>
              </span>
              <span className="actions actions--start">
                <IconButton icon={I.edit} label={`${r.name} 고치기`} onClick={() => setEditing(r)} />
                <ConfirmButton
                  icon={I.trash}
                  label={`${r.name} 지우기`}
                  question={r.memberCount > 0 ? `'${r.name}' 역할을 지울까요? 받은 ${r.memberCount}명에게서도 빠져요.` : `'${r.name}' 역할을 지울까요?`}
                  confirmLabel="지우기"
                  onConfirm={() => api.del(`/workspaces/${wid}/team-roles/${r.id}`).then(onChange)}
                />
              </span>
            </li>
          ))}
        </ul>
      )}
      {/* key: 다른 역할을 열면 칸을 그 역할 값으로 새로 시작한다 */}
      {editing && <RoleForm key={editing === 'new' ? 'new' : editing.id} wid={wid} role={editing === 'new' ? null : editing} onClose={() => setEditing(null)} onSaved={onChange} />}
    </div>
  );
}

/** 역할 만들기·고치기 창: 이름(20자) + 팔레트 색 고르기. 위에 칩 미리보기를 둬 고른 색이 목록에서 어떻게 보일지 바로 알게 */
function RoleForm({ wid, role, onClose, onSaved }: { wid: string; role: TeamRole | null; onClose: () => void; onSaved: () => void }) {
  const [name, setName] = useState(role?.name ?? '');
  const [color, setColor] = useState<string>(role?.color ?? TEAM_ROLE_COLORS[0][0]);
  const act = useAction();
  const next = name.trim();
  const same = !!role && next === role.name && color === role.color;
  return (
    <Dialog open title={role ? '팀 역할 고치기' : '팀 역할 만들기'} onClose={onClose}>
      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault();
          const body = { name: next, color };
          void act
            .run(() => (role ? api.patch(`/workspaces/${wid}/team-roles/${role.id}`, body) : api.post(`/workspaces/${wid}/team-roles`, body)))
            .then((ok) => {
              if (!ok) return;
              onSaved();
              onClose();
            });
        }}
      >
        <TeamChip role={{ id: '', name: next || '미리보기', color }} />
        <Field label="이름">
          {/* 20자는 BE 상한(코드포인트). 한글은 한 글자가 한 칸이라 maxLength로 충분하다 */}
          <input className="input" value={name} onChange={(e) => setName(e.target.value)} maxLength={20} required autoFocus />
        </Field>
        <fieldset className="team-colors">
          <legend className="field__label">색</legend>
          {TEAM_ROLE_COLORS.map(([c, label]) => (
            <label key={c} className="team-colors__swatch" style={{ '--team': c } as CSSProperties} data-tip={label}>
              <input type="radio" name="team-role-color" className="visually-hidden" checked={color === c} onChange={() => setColor(c)} aria-label={label} />
            </label>
          ))}
        </fieldset>
        {act.error && <ErrorLine text={act.error} />}
        <div className="actions">
          <button type="button" className="btn btn--quiet" onClick={onClose}>
            취소
          </button>
          <button type="submit" className="btn" disabled={act.busy || !next || same}>
            <Icon d={role ? I.save : I.plus} />
            {role ? '저장' : '만들기'}
          </button>
        </div>
      </form>
    </Dialog>
  );
}

