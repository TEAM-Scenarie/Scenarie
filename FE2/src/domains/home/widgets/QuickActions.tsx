import { Suspense, lazy, useState } from 'react';
import type { Me, Project } from '../../../core/api';
import { go } from '../../../core/router';
import { Dialog, I, Icon, Menu, WsMark } from '../../../core/ui';
import { ROLE } from '../../../core/labels';
import { CreateProject, CreateWorkspace } from '../../projects/CreateForms';

// 광고주 초대 창은 프로젝트 사람 탭 조각에 들어 있어 홈 첫 화면 조각에서 뺀다. '광고주 초대'를 누를 때 미리 받기 시작해
// 프로젝트를 고르고 '초대하러 가기'를 누를 즈음에는 이미 받아 둔다 (창이 늦게 뜨며 빈 틈이 생기지 않게)
const loadPeople = () => import('../../projects/tabs/People');
const PeopleDialog = lazy(() => loadPeople().then((m) => ({ default: m.PeopleDialog })));

type TeamRow = { ws: Me['workspaces'][number]; list: Project[] | null };

/**
 * 홈의 '빠른 만들기': 자주 하는 시작 일(새 프로젝트·팀원 초대·광고주 초대·새 작업실)을 화면 이동 없이 한 자리에서 연다.
 * 프로젝트 목록·설정을 찾아 들어가지 않아도 되게 하되, 폼은 이미 있는 것(CreateProject·PeopleDialog·설정창 팀원 초대)을 그대로 띄운다.
 * teams는 홈이 이미 받은 작업실별 프로젝트 목록이다 (광고주 초대할 프로젝트를 고르려고 다시 요청하지 않게).
 * 권한 없는 단추는 숨긴다: BE도 프로젝트 만들기·팀원 초대는 MANAGER 이상, 광고주 초대는 MANAGER·담당자만 받는다.
 */
export function QuickActions({ me, teams, onCreatedWs }: { me: Me; teams: TeamRow[] | null; onCreatedWs: () => Promise<void> }) {
  // 처음 고른 작업실: 만들기·초대를 할 수 있는(관리자 이상) 곳을 먼저
  const [wid, setWid] = useState(() => (me.workspaces.find((w) => w.role !== 'MEMBER') ?? me.workspaces[0])?.id ?? '');
  const [dialog, setDialog] = useState<'project' | 'pick' | 'ws' | null>(null);
  const [pid, setPid] = useState('');
  const [workspaceDirty, setWorkspaceDirty] = useState(false);
  const [inviting, setInviting] = useState<string | null>(null);

  const ws = me.workspaces.find((w) => w.id === wid);
  const canManage = !!ws && ws.role !== 'MEMBER';
  // 팀원(MEMBER)에게 오는 목록은 이미 맡은 프로젝트뿐이라 그대로 광고주 초대 후보가 된다
  const projects = (teams?.find((t) => t.ws.id === wid)?.list ?? []).filter((p) => !p.archivedAt && p.status !== 'CLOSED');

  // 설정창 팀원 초대는 '지금 작업실'을 기준으로 열린다. App의 /workspaces/:id/members가 작업실만 바꾸고 홈 위에 설정창을 띄운다
  // (작업실 고르기(pickWs)는 작업실 홈으로 옮겨 가 화면이 바뀌므로 쓰지 않는다). 그 주소는 설정창 주소로 바뀌어 뒤로 가기가 홈으로 온다
  const inviteTeam = () => {
    if (ws) go(`/workspaces/${ws.id}/members?members=invite`);
  };

  // 작업실이 없어도 칸은 둔다: 아직 못 하는 일은 흐린 단추로 보여 준다
  const noWs = me.workspaces.length === 0;

  return (
    <section className="wing__box stack-sm home-w-quick" aria-labelledby="quick-title">
      <div className="home-w-quick__head">
        <h2 data-en="Shortcuts" id="quick-title">
          바로가기
        </h2>
        {/* 작업실이 여럿일 때만: 아래 단추가 어느 작업실 일인지 분명히 고르게 한다 */}
        {me.workspaces.length > 1 && ws && (
          // 브라우저 기본 고르기 대신 사이드바 작업실 카드와 같은 모양: 작업실 아이콘 + 이름 + ⌄, 펼치면 공용 메뉴(✓·권한)
          <Menu
            label="어느 작업실 일인가요"
            className="ws-pill"
            trigger={
              <>
                <span className="ws-tile ws-pill__tile" aria-hidden="true">
                  <WsMark ws={ws} />
                </span>
                <span className="ws-pill__name">{ws.name}</span>
                <Icon d={I.chevronDown} />
              </>
            }
            items={me.workspaces.map((w) => ({
              label: w.name,
              hint: ROLE[w.role],
              lead: (
                <span className="ws-tile ws-pill__tile">
                  <WsMark ws={w} />
                </span>
              ),
              checked: w.id === wid,
              onSelect: () => {
                setWid(w.id);
                setPid(''); // 다른 작업실의 프로젝트가 고른 채로 남지 않게
              },
            }))}
          />
        )}
      </div>
      {/* 얇은 테두리 단추 넷은 무엇을 하는지 한눈에 안 들어와, 아이콘 + 이름 + 한 줄 설명의 칸으로 (색은 단계 칩과 같은 tint) */}
      <div className="quick-tiles">
        {canManage && (
          <button type="button" className="quick-tile tint-honey" onClick={() => setDialog('project')}>
            <span className="quick-tile__icon"><Icon d={I.plus} /></span>
            <b>새 프로젝트</b>
            <span>브리프부터 시작</span>
          </button>
        )}
        {canManage && (
          <button type="button" className="quick-tile tint-olive" onClick={inviteTeam}>
            <span className="quick-tile__icon"><Icon d={I.userPlus} /></span>
            <b>팀원 초대</b>
            <span>UID·이메일로</span>
          </button>
        )}
        {projects.length > 0 && (
          <button type="button" className="quick-tile tint-clay" onClick={() => (setDialog('pick'), void loadPeople().catch(() => undefined))}>
            <span className="quick-tile__icon"><Icon d={I.mail} /></span>
            <b>광고주 초대</b>
            <span>프로젝트에 부르기</span>
          </button>
        )}
        {noWs && (
          <button type="button" className="quick-tile tint-honey" disabled>
            <span className="quick-tile__icon"><Icon d={I.plus} /></span>
            <b>새 프로젝트</b>
            <span>작업실을 만든 뒤에</span>
          </button>
        )}
        {noWs && (
          <button type="button" className="quick-tile tint-olive" disabled>
            <span className="quick-tile__icon"><Icon d={I.userPlus} /></span>
            <b>팀원 초대</b>
            <span>작업실을 만든 뒤에</span>
          </button>
        )}
        {noWs && (
          <button type="button" className="quick-tile tint-clay" disabled>
            <span className="quick-tile__icon"><Icon d={I.mail} /></span>
            <b>광고주 초대</b>
            <span>작업실을 만든 뒤에</span>
          </button>
        )}
        {/* 다른 단추처럼 페이지를 옮기지 않고 이 자리 창에서 만든다 (새 작업실 페이지로 가면 지금 작업실 칸이 옆에 섞여 보였다) */}
        <button type="button" className="quick-tile tint-stone" onClick={() => setDialog('ws')}>
          <span className="quick-tile__icon"><Icon d={I.home} /></span>
          <b>새 작업실</b>
          <span>새로운 팀 만들기</span>
        </button>
      </div>

      {dialog === 'project' && ws && <CreateProject ws={ws} onClose={() => setDialog(null)} />}
      <Dialog open={dialog === 'ws'} title="팀 작업실 만들기" onClose={() => setDialog(null)} dirty={workspaceDirty}>
        {/* onDone은 App의 created: 내 정보를 다시 받고 새 작업실 홈으로 옮긴다 (만든 뒤엔 그 작업실을 보는 게 다음 할 일) */}
        <CreateWorkspace inDialog onDone={onCreatedWs} onDirty={setWorkspaceDirty} />
      </Dialog>
      <Dialog open={dialog === 'pick'} title="어느 프로젝트에 광고주를 초대할까요" onClose={() => setDialog(null)}>
        <form
          className="stack"
          onSubmit={(e) => {
            e.preventDefault();
            if (!pid) return;
            // 프로젝트로 옮기지 않고 이 자리에서 광고주 초대 창으로 이어 간다
            setDialog(null);
            setInviting(pid);
          }}
        >
          <select className="input" aria-label="프로젝트" value={pid} onChange={(e) => setPid(e.target.value)} required>
            <option value="">프로젝트 고르기</option>
            {projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.title} · {p.clientName}
              </option>
            ))}
          </select>
          {/* 닫기는 창 제목 옆 공용 단추 하나로 (같은 글자 단추가 위아래 둘 보이지 않게) */}
          <div className="actions">
            <button type="submit" className="btn" disabled={!pid}>
              <Icon d={I.forward} />
              초대하러 가기
            </button>
          </div>
        </form>
      </Dialog>
      {inviting && (
        <Suspense fallback={null}>
        <PeopleDialog
          pid={inviting}
          mode="client"
          title={`${projects.find((p) => p.id === inviting)?.title ?? '프로젝트'} · 광고주 초대`}
          onClose={() => {
            setInviting(null);
            setPid('');
          }}
        />
        </Suspense>
      )}
    </section>
  );
}
