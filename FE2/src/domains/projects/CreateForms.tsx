// 새 프로젝트·새 작업실 만들기 폼. 프로젝트 목록뿐 아니라 홈 '빠른 만들기'와 새 작업실 화면(/workspaces/new)이 함께 띄운다.
// 왜 따로: 목록 파일에서 가져다 쓰면 홈(첫 화면) 조각에 목록 화면 전체가 묶여, 목록을 열 때 받게 나눌 수 없다
import { useEffect, useState } from 'react';
import { api, type Member, type Project, type Role, type Ws } from '../../core/api';
import { ROLE } from '../../core/labels';
import { DateSelect } from '../../core/DateSelect';
import { go } from '../../core/router';
import { UpgradeButton } from '../workspaces/LicenseBadge';
import { useProjectLimit, useWorkspaceLimit } from '../workspaces/planLimits';
import { askDiscard, Avatar, Dialog, ErrorLine, Field, I, Icon, Loaded, useAction, useLoad, PageHead } from '../../core/ui';

export function CreateProject({ ws, onClose }: { ws: Ws; onClose: () => void }) {
  const [title, setTitle] = useState('');
  const [clientName, setClientName] = useState('');
  const [dueDate, setDueDate] = useState('');
  const [assigneeIds, setAssigneeIds] = useState<string[]>([]);
  const members = useLoad(() => api.get<Member[]>(`/workspaces/${ws.id}/members`), [ws.id]);
  const act = useAction();
  // 쓰던 내용이 있으면 바깥 누르기·Esc·닫기에서 Dialog가 한 번 묻는다 (Linear의 'Discard draft?').
  // 만드는 중도 묻는다: 닫아도 요청은 계속되어, 끝나면 새 프로젝트로 갑자기 옮겨 가기 때문이다
  const dirty = act.busy || !!(title.trim() || clientName.trim() || dueDate || assigneeIds.length);

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    act.run(async () => {
      const p = await api.post<Project>(`/workspaces/${ws.id}/projects`, {
        title,
        clientName,
        assigneeIds,
        ...(dueDate && { dueDate }),
      });
      go(`/projects/${p.id}`);
    });
  };

  // 한도에 이미 닿았으면 폼을 채우기 전에 바로 알린다 (서버 403을 '만들기' 뒤에야 보던 문제)
  const full = useProjectLimit(ws.id);
  if (full)
    return (
      <Dialog open title="새 프로젝트" onClose={onClose}>
        <LimitNotice line={full.line} canUpgrade={full.edition === 'FREE' && ws.role === 'OWNER'} />
      </Dialog>
    );

  return (
    <Dialog open title="새 프로젝트" onClose={onClose} dirty={dirty}>
      <form className="stack" onSubmit={submit}>
        <Field label="무엇을 찍나요" help="예: 캔들 상세페이지 촬영">
          <input className="input" value={title} onChange={(e) => setTitle(e.target.value)} maxLength={200} required autoFocus />
        </Field>
        <Field label="광고주 회사 이름" help="이 프로젝트를 의뢰한 회사·브랜드 이름이에요.">
          <input className="input" value={clientName} onChange={(e) => setClientName(e.target.value)} maxLength={100} required />
        </Field>
        <DateSelect label="마감일 (선택)" value={dueDate} onChange={setDueDate} />
        <fieldset className="field">
          <legend className="field__label">누가 맡나요 (나중에 정해도 돼요)</legend>
          <Loaded state={members} rows={2}>
            {(list) => (
              // 사람 고르기 카드: 얼굴·이름·역할이 든 둥근 칸을 눌러 고른다 (체크박스는 숨기고 칸 전체가 눌리는 자리, 고르면 테두리·바탕·✓로 표시)
              <div className="pick-people">
                {list.map((m) => (
                  <label key={m.userId} className="pick-person">
                    <input
                      type="checkbox"
                      checked={assigneeIds.includes(m.userId)}
                      onChange={(e) =>
                        setAssigneeIds(e.target.checked ? [...assigneeIds, m.userId] : assigneeIds.filter((x) => x !== m.userId))
                      }
                    />
                    {/* 이름이 같거나 별명으로 부르는 팀원을 구별하게 얼굴·별명(이름)·역할을 사람 탭과 같은 모양으로 보인다 */}
                    <Avatar name={m.displayName ?? m.name} src={m.avatar} size={36} person={m.userId} />
                    <span className="pick-person__text">
                      <b>{m.displayName ?? m.name}</b>
                      <span className="plist-role">
                        {m.displayName && m.displayName !== m.name ? `${m.name} · ` : ''}
                        {ROLE[m.role as Role] ?? m.role}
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
          <button type="button" className="btn btn--quiet" disabled={act.busy} onClick={() => (dirty ? askDiscard(onClose) : onClose())}>
            취소
          </button>
          <button type="submit" className="btn" disabled={act.busy || !title.trim() || !clientName.trim()} aria-busy={act.busy}>
            <Icon d={I.plus} />
            만들기
          </button>
        </div>
      </form>
    </Dialog>
  );
}

const KINDS = [
  { value: 'FREELANCER', label: '혼자 일해요' },
  { value: 'STUDIO', label: '스튜디오예요' },
  { value: 'AGENCY', label: '대행사예요' },
];

/** inDialog: 홈 '빠른 만들기'처럼 Dialog 안에 띄울 때. 제목은 Dialog가 달아 주므로 페이지 제목(h1·안내)을 빼 두 번 보이지 않게 */
export function CreateWorkspace({ onDone, inDialog, onDirty }: { onDone: () => Promise<void>; inDialog?: boolean; onDirty?: (dirty: boolean) => void }) {
  const [name, setName] = useState('');
  const [kind, setKind] = useState('STUDIO');
  const act = useAction();
  const full = useWorkspaceLimit();
  useEffect(() => { onDirty?.(!!name.trim() || kind !== 'STUDIO' || act.busy); }, [name, kind, act.busy, onDirty]);
  useEffect(() => () => onDirty?.(false), [onDirty]);
  return (
    <section className={inDialog ? 'stack-lg' : 'stack-lg ws-create'} aria-labelledby={inDialog ? undefined : 'ws-title'}>
      {!inDialog && (
        <PageHead level={1} id="ws-title" title="팀 작업실 만들기" lead="작업실을 만들면 프로젝트를 생성하고 팀원을 초대할 수 있어요." />
      )}
      {/* 내 판의 작업실 수 한도에 닿았으면 폼 대신 바로 안내와 업그레이드 (빈 화면·헛 입력 없이) */}
      {full ? (
        <LimitNotice line={full.line} canUpgrade={full.edition === 'FREE'} />
      ) : (
      <form
        className="panel stack narrow"
        onSubmit={(e) => {
          e.preventDefault();
          act.run(async () => {
            await api.post('/workspaces', { name, businessType: kind });
            await onDone();
          });
        }}
      >
        <Field label="작업실 이름" help="예: 빛솔 스튜디오">
          <input className="input" value={name} onChange={(e) => setName(e.target.value)} maxLength={100} required />
        </Field>
        <fieldset className="field">
          <legend className="field__label">어떻게 일하나요</legend>
          <div className="seg">
            {KINDS.map((k) => (
              <label key={k.value} className="seg__item">
                <input type="radio" name="kind" value={k.value} checked={kind === k.value} onChange={() => setKind(k.value)} />
                {k.label}
              </label>
            ))}
          </div>
        </fieldset>
        {act.error && <ErrorLine text={act.error} />}
        <button type="submit" className="btn" disabled={act.busy || !name.trim()}>
          <Icon d={I.plus} />
          작업실 만들기
        </button>
      </form>
      )}
    </section>
  );
}

/** 만들기 한도 안내: 지금 판의 한도 + (올릴 수 있으면) 업그레이드. 업그레이드는 결제하는 계정 주인만 할 수 있다 */
function LimitNotice({ line, canUpgrade }: { line: string; canUpgrade: boolean }) {
  return (
    <div className="notice stack-sm" role="status">
      <p>{line}</p>
      {canUpgrade ? <UpgradeButton label="PRO로 올리기" /> : <p className="muted">더 만들려면 작업실 대표에게 요금제를 올려 달라고 해 주세요.</p>}
    </div>
  );
}
