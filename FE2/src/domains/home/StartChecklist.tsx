import { useEffect, useState } from 'react';
import { api, type Me, type Project } from '../../core/api';
import { go, Link, settingsUrl } from '../../core/router';
import { I, Icon, IconButton, useLoad } from '../../core/ui';

/**
 * 홈 맨 위 '시작하기' 체크리스트 (처음 쓰는 사람용 안내).
 * 따로 "튜토리얼을 봤는지"를 서버에 두지 않고, 이미 받는 데이터(me·작업실 프로젝트·광고주 프로젝트·받은 초대)로 줄마다 끝났는지 판단한다.
 * 그래야 다른 기기에서 해 둔 일도 바로 체크되고, 안내와 실제 상태가 어긋나지 않는다.
 * 새 요청은 '초대를 보낸 적 있는지' 하나뿐이고(대표·관리자인 작업실만, 활동 기록 total만 보도록 size=1), 숨긴 뒤에는 그마저 보내지 않는다.
 * 모두 끝나거나 '숨기기'를 누르면 보이지 않는다.
 */

type Row = { ws: Me['workspaces'][number]; list: Project[] | null };
type Step = { key: string; icon: string; label: string; done: boolean; to?: string; onGo?: () => void };
/** 지난번에 그린 줄 (누를 곳 없이 모양만). 다시 열 때 다 받기 전까지 같은 자리에 미리 그려 둔다 */
type ShownStep = Pick<Step, 'key' | 'icon' | 'label' | 'done'>;
type Saved = {
  hidden?: boolean;
  seen?: boolean;
  // 보낸 초대가 있었는지: 활동 기록은 지워지지 않아 한 번 true면 같은 작업실들(ids)에서는 계속 true다. 그래서 다시 묻지 않는다
  sent?: { ids: string; team: boolean; client: boolean };
  last?: ShownStep[];
};

// 계정마다 따로 기억한다: 한 기기를 여러 계정이 번갈아 쓰면 한 사람이 숨긴 안내가 다른 사람에게서도 사라지면 안 되기 때문이다.
// 기기마다 따로여도 되는 편의라 서버 설정 대신 localStorage에 둔다. 사생활 창·막힌 저장소에서는 던지므로 try/catch로 감싸 늘 보이는 쪽으로 돌아간다
const keyOf = (id: string) => `scenarie.home.start.${id}`;
const readSaved = (id: string): Saved => {
  try {
    return JSON.parse(localStorage.getItem(keyOf(id)) ?? '{}') as Saved;
  } catch {
    return {};
  }
};
const writeSaved = (id: string, s: Saved) => {
  try {
    localStorage.setItem(keyOf(id), JSON.stringify(s));
  } catch {
    /* 기억하지 못해도 이번 화면에서는 바뀐다 */
  }
};
// 광고주가 시작 안내 줄을 거치지 않고(왼쪽 목록·알림으로) 프로젝트를 열어도 '열어 보기'가 끝난 것으로 남게, 프로젝트 화면이 부른다
export const markClientSeen = (id: string) => writeSaved(id, { ...readSaved(id), seen: true });

export default function StartChecklist({
  me,
  teams,
  clients,
  wsInviteCount,
  onOpenWs,
}: {
  me: Me;
  teams: Row[] | undefined;
  clients: Project[] | undefined;
  wsInviteCount: number;
  onOpenWs: (workspaceId: string) => void;
}) {
  const [saved, setSaved] = useState(() => readSaved(me.id));
  // 저장된 값에 덧붙인다: 아래 effect가 화면 state를 거치지 않고 기억해 둔 값(sent·last)을 지우지 않게
  const save = (patch: Saved) => {
    // 화면 state도 함께 깐다: 저장소가 막혀 readSaved가 빈 값이면 이번 방문에 바꾼 hidden·seen을 잃지 않게
    const next = { ...saved, ...readSaved(me.id), ...patch };
    setSaved(next);
    writeSaved(me.id, next);
  };
  const managed = me.workspaces.filter((w) => w.role === 'OWNER' || w.role === 'MANAGER');
  const managedIds = managed.map((w) => w.id).join();
  // 같은 작업실들에서 이미 true로 확인한 쪽만 기억 값을 쓴다 (작업실을 나가면 ids가 달라져 다시 묻는다)
  const known = saved.sent?.ids === managedIds ? saved.sent : undefined;

  // 보낸 초대: 작업실 초대(scope=workspace)와 광고주 초대(scope=project)를 활동 기록 invitation.created로 확인한다.
  // 대기 중 초대 목록만 보면 수락·만료된 초대를 놓쳐 '팀원 초대'가 다시 안 한 일처럼 보이므로, 지난 기록까지 남는 활동 기록을 쓴다.
  // 팀원은 초대로만 들어오므로 '팀원 2명 이상'도 이 기록으로 함께 덮인다 (다른 관리자가 보낸 초대도 작업실 기록에 남는다).
  // 홈을 열 때마다 '작업실 수 × 2'번 묻던 것을, 이미 true로 확인한 쪽은 건너뛴다 (true는 다시 false가 되지 않는다)
  const sent = useLoad(() => {
    if (saved.hidden || managed.length === 0) return Promise.resolve({ team: false, client: false });
    const ask = (scope: 'workspace' | 'project') =>
      Promise.all(
        managed.map((ws) =>
          api.list<unknown>(`/workspaces/${ws.id}/activities?action=invitation.created&scope=${scope}&size=1`).then(
            (r) => (r.meta?.total ?? r.data.length) > 0,
            () => false,
          ),
        ),
      ).then((rs) => rs.some(Boolean));
    return Promise.all([known?.team || ask('workspace'), known?.client || ask('project')]).then(([team, client]) => ({ team, client }));
  }, [me.id, saved.hidden, managedIds]);

  // 아직 다 받지 못했으면 실제 줄을 그리지 않는다. 덜 받은 채로 그리면 끝낸 일이 잠깐 안 한 일로 깜빡이기 때문이다.
  // 어느 작업실 프로젝트 목록이 실패(list:null)해도 마찬가지다: 0개로 셈하면 이미 만든 '첫 프로젝트'를 다시 하라고 잘못 안내한다.
  // 그 경우 사진 등 다른 줄만 보여 주기보다 이번에는 카드를 통째로 숨긴다(다음 새로 읽기에서 다시 판단)
  const got = sent.data;
  const failed = !!teams?.some((t) => t.list === null);
  const ready = !!clients && (me.workspaces.length === 0 || !!teams) && !failed && !!got;
  // 줄은 받은 값으로 만든다. 받는 중에는 아래에서 쓰지 않으므로 빈 값으로 미리 셈해 둔다 (훅 순서를 지키려고 return보다 앞에서)
  const cl = clients ?? [];
  const g = got ?? { team: false, client: false };
  const projects = (teams ?? []).flatMap((t) => t.list ?? []);
  // 프로젝트를 만들 수 있는 곳(관리자 이상)을 먼저, 없으면 첫 작업실
  const target = managed[0] ?? me.workspaces[0];
  // 작업실을 고르면 App이 그 작업실 홈(/workspace)으로 보낸다. 그 기록을 목적지로 바꿔 뒤로 가기가 홈으로 돌아오게 한다
  const openIn = (wid: string, to: () => string) => {
    onOpenWs(wid);
    go(to(), true);
  };
  const photo: Step = { key: 'photo', icon: I.camera, label: '프로필 사진 넣기', done: !!me.avatar, to: settingsUrl('profile') };

  const clientOnly = me.workspaces.length === 0 && cl.length > 0;
  const steps: Step[] = clientOnly
    ? [
        photo,
        {
          // 광고주는 받은 프로젝트를 열어 보는 것이 첫 일이다. 열어 봤는지는 서버에 없으므로 이 줄을 눌렀을 때 끝난 것으로 기억한다
          key: 'client-view',
          icon: I.eye,
          label: '광고주로 받은 프로젝트 열어 보기',
          done: !!saved.seen,
          onGo: () => {
            save({ seen: true });
            go(`/projects/${cl[0].id}`);
          },
        },
      ]
    : [
        photo,
        {
          key: 'ws',
          icon: I.home,
          label: '작업실 만들기 또는 초대 수락',
          done: me.workspaces.length > 0,
          // 작업실 초대만 센다: 광고주(PROJECT_CLIENT) 초대를 받아들여도 작업실에 들어가지 않아 이 줄이 끝나지 않기 때문이다
          to: wsInviteCount > 0 ? settingsUrl('inbox') : '/workspaces/new',
        },
        {
          key: 'project',
          icon: I.plus,
          label: '첫 프로젝트 만들기',
          done: projects.length > 0,
          ...(target ? { onGo: () => openIn(target.id, () => '/projects') } : { to: '/workspaces/new' }),
        },
        // 팀원 초대는 대표·관리자만 할 수 있으므로 그때만 보인다
        ...(managed.length > 0
          ? [{ key: 'team', icon: I.userPlus, label: '팀원 초대하기', done: g.team, onGo: () => openIn(managed[0].id, () => settingsUrl('members')) }]
          : []),
        {
          // shortcut: 팀원(MEMBER)만인 사람은 작업실 활동 기록을 볼 수 없어 광고주 초대를 보냈는지 알 수 없다. 받은 광고주 프로젝트가 없으면 숨기기 전까지 남는다. 필요해지면 BE에 '내가 보낸 초대 있음' 값을 둔다
          key: 'client',
          icon: I.send,
          label: cl.length > 0 ? '광고주로 받은 프로젝트 보기' : '광고주 초대하기',
          done: g.client || cl.length > 0,
          // 받은 광고주 프로젝트가 있으면 줄 이름대로 그 프로젝트로 간다(내 작업실 프로젝트로 보내면 이름과 목적지가 어긋난다).
          // 없으면 광고주 초대는 프로젝트 안에서 보내므로 내 프로젝트가 있으면 그 프로젝트로, 없으면 프로젝트 목록으로
          ...(cl[0]
            ? { to: `/projects/${cl[0].id}` }
            : projects[0]
            ? { to: `/projects/${projects[0].id}` }
            : target
              ? { onGo: () => openIn(target.id, () => '/projects') }
              : { to: '/workspaces/new' }),
        },
      ];
  const allDone = steps.every((s) => s.done);
  // 다 받은 뒤 결과(보낸 초대·보인 줄의 모양)를 기억한다. 다음에 열 때 받는 동안 같은 카드를 미리 그려, 카드가 늦게 끼어들며
  // 아래 칸 전체를 밀어내지 않게 한다 (홈 첫 화면의 레이아웃 이동이 이 카드 하나에서 거의 다 나왔다)
  const last = ready && !allDone ? steps.map(({ key, icon, label, done }) => ({ key, icon, label, done })) : undefined;
  const lastKey = JSON.stringify(last ?? null);
  useEffect(() => {
    if (!ready || !got) return;
    const cur = readSaved(me.id);
    const next: Saved = { ...cur, sent: { ids: managedIds, team: got.team, client: got.client }, last };
    if (JSON.stringify(next) !== JSON.stringify(cur)) writeSaved(me.id, next);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- last는 매 렌더 새 배열이라 내용(lastKey)으로 비교한다. me.id는 화면이 사는 동안 그대로다
  }, [ready, lastKey, got, managedIds]);

  if (saved.hidden || failed) return null;
  // 받는 중: 지난번에 보인 카드를 누를 곳 없이 같은 모양으로 그려 자리를 지킨다 (지난번에 없었으면 비워 둔다).
  // 받은 결과가 같으면 그대로 실제 카드로 바뀌어 움직임이 없다
  const hide = () => save({ hidden: true });
  if (!ready) return saved.last ? <Card steps={saved.last} onHide={hide} busy /> : null;
  if (allDone) return null;
  return <Card steps={steps} onHide={hide} />;
}

/** 카드 모양. busy면 받는 중의 자리 지킴이다: 줄은 누를 수 없고 aria-busy로 아직 읽는 중임을 알린다 (숨기기는 받기 전에도 된다) */
function Card({ steps, onHide, busy }: { steps: (ShownStep & Pick<Step, 'to' | 'onGo'>)[]; onHide: () => void; busy?: boolean }) {
  const doneCount = steps.filter((s) => s.done).length;
  return (
    <section className="start-list" aria-labelledby="start-title" aria-busy={busy || undefined}>
      <div className="start-list__head">
        <h2 data-en="Get started" id="start-title">시작하기</h2>
        <span className="start-list__count">
          {doneCount}/{steps.length}
        </span>
        <IconButton icon={I.close} label="숨기기" onClick={onHide} />
      </div>
      <progress className="start-list__bar" value={doneCount} max={steps.length} aria-label={`시작하기 ${steps.length}개 중 ${doneCount}개 완료`} />
      <ol className="start-list__steps" role="list">
        {steps.map((s) => {
          const body = (
            <>
              <span className="start-list__mark" aria-hidden="true">
                <Icon d={s.done ? I.check : s.icon} />
              </span>
              <span className="start-list__label">{s.label}</span>
              {s.done && <span className="start-list__sr"> (완료)</span>}
              <Icon d={I.chevronRight} />
            </>
          );
          const cls = `start-list__step${s.done ? ' is-done' : ''}`;
          return (
            <li key={s.key}>
              {busy ? (
                <span className={cls}>{body}</span>
              ) : s.to ? (
                <Link to={s.to} className={cls}>
                  {body}
                </Link>
              ) : (
                <button type="button" className={cls} onClick={s.onGo}>
                  {body}
                </button>
              )}
            </li>
          );
        })}
      </ol>
    </section>
  );
}
