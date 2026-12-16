import { useEffect, useRef, useState } from 'react';
import { api, type Invitation, type Me, type Project, type Status, type Ws } from '../../core/api';
import { CLIENT_TURN, STEPS, dayTime, dueIn, day, stepName, stepOf, tintOf } from '../../core/labels';
import HomeNotices, { useHomeNotices } from './HomeNotices';
import { useNewDot } from '../../core/seen';
import { getPrefs } from '../../core/prefs';
import { Link, setQuery, settingsUrl, useLocation } from '../../core/router';
import { Avatar, I, Icon, IconButton, Loaded, Tabs, useLoad } from '../../core/ui';
import { Said, sentence, type Log } from '../projects/logSay';
import { teamProjects } from './teamProjects';
import { InviteBox } from './InviteBox';
import { CreateProject } from '../projects/CreateForms';

type SideTab = 'help' | 'feed' | 'notice';
type FeedLog = Log & { project: { id: string; title: string } | null };

// 광고주가 답할 차례인 단계는 core/labels CLIENT_TURN 하나만 쓴다. 여기 따로 두면(예전엔 BRIEFING 포함) 홈만 '내 차례'이고
// 사이드바·목록은 아닌 어긋남이 생겼다. 할 일 목록과 띠의 '답할 것' 숫자도 같은 기준이라 숫자와 목록이 어긋나지 않는다


// '프로젝트는 이렇게 흘러가요' 띠를 접었는지 이 기기에 기억한다. 한 번 익히면 매번 큰 띠가 화면 아래를 차지해 거슬리기 때문이다.
// 기기마다 따로여도 되는 편의라 서버 설정(prefs) 대신 localStorage에 둔다. 사생활 창·막힌 저장소에서는 던지므로 try/catch로 감싸 늘 펼침으로 돌아간다
const FLOW_KEY = 'scenarie.home.flowClosed';
const flowClosed = () => {
  try {
    return localStorage.getItem(FLOW_KEY) === '1';
  } catch {
    return false;
  }
};
const saveFlowClosed = (closed: boolean) => {
  try {
    if (closed) localStorage.setItem(FLOW_KEY, '1');
    else localStorage.removeItem(FLOW_KEY);
  } catch {
    /* 기억 못 해도 지금 화면의 접힘은 그대로라 알릴 것 없다 */
  }
};

// '지금 할 일' 칸 높이를 작업실마다 이 기기에 기억한다. 받는 동안의 뼈대(3줄)가 실제 목록(최대 5줄 + 광고주 건)으로 자라며
// 옆 칸과 아래 달력을 밀어내던 레이아웃 이동(CLS)을 막으려고, 다음에 열 때 받는 동안만 지난번 높이를 자리로 잡아 둔다 (다 받으면 풀어 모양은 그대로)
const TODO_H_KEY = 'scenarie.home.todoH.';
const todoH = (key: string) => {
  try {
    return Number(localStorage.getItem(TODO_H_KEY + key)) || undefined;
  } catch {
    return undefined; // 저장소가 막혀 있으면 자리 잡기 없이 예전처럼
  }
};
const saveTodoH = (key: string, h: number) => {
  try {
    localStorage.setItem(TODO_H_KEY + key, String(Math.round(h)));
  } catch {
    /* 기억 못 해도 다음에 한 번 밀릴 뿐이다 */
  }
};

// 최근 소식은 처음 5개만 보이고 '더 보기'로 늘린다. 서버 한 쪽 최대가 100이라 거기서 멈춘다
const FEED_MAX = 100;

/** 읽기가 끝났는지(받았거나 실패했거나) */
const settled = (s: { data?: unknown; error?: string }) => s.data !== undefined || !!s.error;

/** 로고를 누르면 오는 홈: 잉크색 띠(인사와 숫자), 지금 할 일, 이번 주, 공지, 흐름 */
export default function Dashboard({ me, ws }: { me: Me; ws: Ws | null }) {
  const projects = useLoad(() => (ws ? teamProjects(ws.id) : Promise.resolve({ list: [], cut: false })), [ws?.id]);
  // me가 deps인 까닭: 설정창(?settings=inbox)에서 초대를 수락·거절하면 loadMe가 새 me를 내려 준다.
  // 그때 다시 불러와야 초대 알림이 사라지고, 수락한 광고주 프로젝트가 할 일·달력에 바로 나온다
  const clients = useLoad(() => api.get<Project[]>('/me/client-projects'), [me]);
  const invites = useLoad(() => api.get<Invitation[]>('/me/invitations'), [me]);
  const [feedSize, setFeedSize] = useState(20); // 처음부터 카드를 채울 만큼: 넘쳐야 스크롤이 생겨 다음 묶음을 부를 수 있다
  const feed = useLoad(
    () =>
      ws && ws.role !== 'MEMBER'
        ? api.list<FeedLog>(`/workspaces/${ws.id}/activities?feed=1&size=${feedSize}`)
        : Promise.resolve({ data: [] as FeedLog[], meta: undefined }),
    [ws?.id, feedSize],
  );

  // 홈은 탭에 오래 켜 두는 첫 화면이라, 창으로 돌아오면 새로 불러온다 (광고주 승인·새 소식, 자정을 넘긴 날짜).
  // reload는 useLoad가 deps가 바뀔 때만 새로 만드므로 그것들을 deps로 두면 늘 지금 것을 부른다 (렌더마다 붙였다 떼지 않게). 같은 주소 요청은 api.ts가 합쳐 준다
  const { reload: reloadProjects } = projects;
  const { reload: reloadClients } = clients;
  const { reload: reloadInvites } = invites;
  const { reload: reloadFeed } = feed;
  useEffect(() => {
    const back = () => {
      if (document.visibilityState !== 'visible') return;
      reloadProjects();
      reloadClients();
      reloadInvites();
      reloadFeed();
    };
    document.addEventListener('visibilitychange', back);
    return () => document.removeEventListener('visibilitychange', back);
  }, [reloadProjects, reloadClients, reloadInvites, reloadFeed]);

  const now = new Date();
  const live = (projects.data?.list ?? []).filter((p) => p.status !== 'CLOSED' && !p.archivedAt);
  // 보관된 광고주 프로젝트는 쓰기가 막혀(409 PROJECT_ARCHIVED) 답할 수 없으니 할 일·달력·진행 숫자에서 뺀다
  const shown = clients.data?.filter((p) => !p.archivedAt);

  // 할 일·달력은 팀과 광고주 두 목록을 함께 쓴다. 한쪽만 실패해도 받은 쪽으로 그리고, 오류는 한 번만 알린다
  const both = {
    loading: projects.loading || clients.loading,
    data:
      settled(projects) && settled(clients) && (projects.data || shown)
        ? { team: projects.data?.list ?? [], client: shown ?? [] }
        : undefined,
    error: projects.error && clients.error ? projects.error : undefined,
    reload: () => {
      projects.reload();
      clients.reload();
    },
  };
  const partial = !both.error && (projects.error || clients.error);

  // 옆 칸의 공지·최근 소식·광고주 안내는 탭 하나로 겹쳐 쌓임을 줄인다 (첫 탭은 지금 보는 사람에게 가장 쓸모 있는 것)
  // 탭은 아이콘 + 글자 (앱 전체 탭과 같은 짜임). 글자를 남기는 까닭: 세 탭 그림만으로는 무엇인지 바로 알기 어렵다
  // 공지는 늘 맨 왼쪽·처음 탭: 들어오면 공지부터 읽게
  const sideTabs: { key: SideTab; label: string; icon: string }[] = [
    { key: 'notice', label: '공지', icon: I.bell },
    ...(!ws ? [{ key: 'help' as const, label: '광고주가 하는 일', icon: I.list }] : []),
    ...(ws && ws.role !== 'MEMBER' ? [{ key: 'feed' as const, label: '최근 소식', icon: I.clock }] : []),
  ];
  const [picked, setPicked] = useState<SideTab | null>(null);
  const side = sideTabs.find((t) => t.key === picked)?.key ?? sideTabs[0].key;
  // 새 공지·새 소식이 있으면 그 탭 이름 옆 빨간 점 (열면 본 것으로 적어 사라진다, core/seen.ts). 작업실마다 따로 센다
  const notices = useHomeNotices();
  const dots: Partial<Record<SideTab, boolean>> = {
    notice: useNewDot('home-notices', notices.data?.map((n) => n.id), side === 'notice'),
    feed: useNewDot(`ws-feed:${ws?.id ?? ''}`, feed.data?.data.map((l) => l.id), side === 'feed'),
  };

  // 관리자·대표는 작업실의 모든 프로젝트를 받으므로 '지금 할 일'에 남이 맡은 건이 섞인다. 그래서 내 담당만 보는 토글을 둔다.
  // 기본은 전체: 관리자는 팀 전체 흐름을 챙기는 사람이라, 처음부터 거르면 남의 급한 건을 놓친다.
  // MEMBER는 서버가 이미 맡은 프로젝트만 주므로 토글이 헛단추라 두지 않는다
  const canFilter = !!ws && ws.role !== 'MEMBER';
  const [mineOnly, setMineOnly] = useState(false);
  // 지금 할 일 쪽 넘김: 한 쪽 TODO_PAGE개. 목록이 줄어 쪽이 사라지면 남은 마지막 쪽을 보인다
  const [todoPage, setTodoPage] = useState(0);
  const todoTeam = (both.data?.team ?? []).filter((p) => !mineOnly || p.assignees?.some((a) => a.userId === me.id));
  const todoPages = Math.max(1, Math.ceil(teamTodo(todoTeam).length / TODO_PAGE));
  const todoAt = Math.min(todoPage, todoPages - 1);
  const [creating, setCreating] = useState(false); // 홈 '지금 할 일' 머리의 새 프로젝트 창
  // 위 TODO_H_KEY: 받는 동안만 지난번 높이를 최소 높이로, 다 그린 뒤 지금 높이를 적어 둔다
  const todoBox = useRef<HTMLElement>(null);
  const todoKey = ws?.id ?? 'client';
  const todoWait = both.data === undefined && !both.error;
  useEffect(() => {
    if (!todoWait && todoBox.current) saveTodoH(todoKey, todoBox.current.offsetHeight);
  }, [todoWait, todoKey, projects.data, clients.data, mineOnly]);
  const [flowOpen, setFlowOpen] = useState(() => !flowClosed());

  return (
    <div className="container stack-xl ws-dash">
      {/* 인사·숫자 상자는 두지 않는다: 같은 숫자가 홈과 프로젝트 목록 '한눈에 보기'에 있어, 여기서는 할 일과 달력이 맨 위에 오게 한다 */}
      {/* 흐름 안내는 맨 위 공지 띠: 처음 쓰는 사람에겐 길잡이라 먼저 보이고, 익힌 뒤엔 ×로 닫으면 다시 뜨지 않는다 (이 기기에 기억) */}
      {flowOpen && (
        <section className="flow home-flow home-flow--notice" aria-labelledby="flow-title">
          <h2 id="flow-title" className="home-flow__title">프로젝트는 이렇게 흘러가요</h2>
          <ol className="flow__steps">
            {STEPS.map((s, i) => (
              <li key={s.status} className={`tint-${tintOf(s.status)}`} title={ws ? s.todo : s.clientTodo}>
                <span className="flow__n">{i + 1}</span>
                <span className="flow__name">{s.name}</span>
                {/* 광고주 전용 화면(작업실 없음)에는 제작팀용 지시 대신 광고주 관점 문구를 보인다 */}
                <span className="flow__line">{ws ? s.todo : s.clientTodo}</span>
              </li>
            ))}
          </ol>
          <IconButton
            icon={I.close}
            label="흐름 안내 닫기"
            onClick={() => {
              setFlowOpen(false);
              saveFlowClosed(true);
            }}
          />
        </section>
      )}

      <div className="dash">
        <div className="stack-xl">
          <section ref={todoBox} className="stack" aria-labelledby="todo-title" style={todoWait ? { minHeight: todoH(todoKey) } : undefined}>
            <div className="bar">
              <h2 data-en="To do" id="todo-title">지금 할 일</h2>
              {ws && (
                <div className="actions actions--start dash-tools">
                  {/* 할 일 쪽 넘김 < 1/3 >: 한 쪽(TODO_PAGE)을 넘지 않아도 늘 자리를 둔다 (넘칠 때 단추가 갑자기 생겨 줄이 밀리지 않게, 넘길 게 없으면 흐린 단추) */}
                  <span className="pager">
                    <IconButton icon={I.chevronLeft} label="이전 할 일" disabled={todoAt === 0} onClick={() => setTodoPage(todoAt - 1)} />
                    <span className="muted">
                      {todoAt + 1} / {todoPages}
                    </span>
                    <IconButton icon={I.chevronRight} label="다음 할 일" disabled={todoAt >= todoPages - 1} onClick={() => setTodoPage(todoAt + 1)} />
                  </span>
                  {/* 세 단추는 아이콘만: 이름은 말풍선(data-tip)·화면 읽기(aria-label)로 */}
                  {/* 홈에서 바로 새 프로젝트: 목록 화면으로 가지 않고 같은 창(CreateProject)을 띄운다. 만들 수 있는 역할(대표·매니저)만 */}
                  {canFilter && (
                    <button type="button" className="btn btn--small dash-tools__btn" aria-label="새 프로젝트" data-tip="새 프로젝트" onClick={() => setCreating(true)}>
                      <Icon d={I.plus} />
                    </button>
                  )}
                  {/* 켜고 끄는 거르기라 프로젝트 목록의 '내 담당'과 같은 누름 단추(aria-pressed)·같은 모양으로 둔다 */}
                  {canFilter && (
                    <button
                      type="button"
                      className="btn btn--quiet btn--small plist-mine dash-tools__btn"
                      aria-pressed={mineOnly}
                      aria-label="내 담당만 보기"
                      data-tip="내 담당"
                      onClick={() => {
                        setMineOnly((v) => !v);
                        setTodoPage(0);
                      }}
                    >
                      <Icon d={I.users} />
                    </button>
                  )}
                  {/* '내 담당'을 켠 채 넘어가면 목록도 같은 거르기(?mine=1)로 열어야 본 것과 같은 묶음이 이어진다 */}
                  <Link to={mineOnly ? '/projects?mine=1' : '/projects'} className="btn btn--quiet btn--small dash-tools__btn" aria-label="프로젝트 모두 보기" data-tip="프로젝트 모두 보기">
                    <Icon d={I.list} />
                  </Link>
                </div>
              )}
            </div>
            {creating && ws && <CreateProject ws={ws} onClose={() => setCreating(false)} />}
            {partial && (
              <div className="notice notice--error" role="alert">
                <p>
                  {projects.error ? '팀 프로젝트' : '광고주로 받은 프로젝트'}를 불러오지 못했어요. {partial}
                </p>
                {/* 오류 문장 옆 보조 동작이라 아이콘만 (이름은 툴팁·화면 읽기로) */}
                <IconButton icon={I.refresh} label="다시 불러오기" onClick={both.reload} />
              </div>
            )}
            <Loaded state={both} rows={3}>
              {({ team, client }) => (
                <Todo
                  team={mineOnly ? team.filter((p) => p.assignees?.some((a) => a.userId === me.id)) : team}
                  client={client}
                  clientOnly={!ws}
                  canCreate={canFilter}
                  teamFailed={!!projects.error}
                  mineOnly={mineOnly}
                  showFaces={canFilter}
                  page={todoAt}
                />
              )}
            </Loaded>
          </section>

          {/* 둘 다 실패했을 때 오류는 위 할 일 칸에서 한 번만 알린다. 그래서 여기엔 error를 넘기지 않는다.
              다만 창으로 돌아와 다시 부르다 실패해도 useLoad는 앞서 받은 목록을 지니므로,
              받아 둔 게 있으면 달력은 그대로 두고 받은 게 하나도 없을 때만 숨긴다 (숨기지 않으면 뼈대만 끝없이 돈다) */}
          {(!both.error || both.data) && (
            <Loaded state={{ ...both, error: undefined }} rows={1}>
              {({ team, client }) => <MonthCalendar list={[...team, ...client]} clientIds={new Set(client.map((p) => p.id))} today={now} />}
            </Loaded>
          )}
        </div>

        <aside className="stack-lg">
          {/* 위 묶음(받은 초대·초대하기)과 아래 최근 소식 둘로 나눠, 왼쪽 '지금 할 일'·'달력'과 같은 줄을 나눠 쓴다 (app.css .dash subgrid: 윗선이 맞게) */}
          <div className="stack-lg">
          {/* 받는 동안 뼈대를 두지 않는다: 받은 초대는 대개 없어 뼈대 한 줄이 곧 사라지며 아래 '초대하기'·소식 칸을 끌어올렸다 (레이아웃 이동).
              실패하면 Loaded가 그대로 오류와 다시 불러오기를 보인다 */}
          {(invites.data !== undefined || invites.error) && <Loaded state={invites} rows={1}>
            {(is) =>
              is.length > 0 && (
                <Link to={settingsUrl('inbox')} className="invite-nudge">
                  <span className="figure">{is.length}</span>
                  <span>받은 초대가 있어요. 눌러서 답해 주세요.</span>
                </Link>
              )
            }
          </Loaded>}

          {/* 받는 중·실패를 그대로 넘긴다: 못 받은 목록(live = [])을 넘기면 '진행 중인 프로젝트가 없어요'로 보였다 */}
          {/* 작업실마다 새로 띄운다: 앞 작업실에서 고른 프로젝트·받는 쪽이 남아 다른 팀 프로젝트로 초대가 가지 않게 */}
          {ws && <InviteBox key={ws.id} ws={ws} meUid={me.uid} projects={{ list: projects.data && live, error: projects.error, reload: projects.reload }} />}
          </div>

          <section
            className="wing__box"
            aria-labelledby={sideTabs.length > 1 ? undefined : 'notice-title'}
            aria-label={sideTabs.length > 1 ? '공지와 소식' : undefined}
          >
            {sideTabs.length > 1 ? (
              <Tabs label="공지와 소식" items={sideTabs.map((t) => ({ ...t, dot: dots[t.key] }))} value={side} onChange={setPicked} idPrefix="home-tab" panelId="home-panel" />
            ) : (
              <h2 data-en="Notice" id="notice-title" className="wing__title">
                공지
              </h2>
            )}
            <div role={sideTabs.length > 1 ? 'tabpanel' : undefined} id="home-panel" aria-labelledby={sideTabs.length > 1 ? `home-tab-${side}` : undefined}>
              {side === 'notice' && (
                <HomeNotices />
              )}
              {side === 'help' && (
                <ol className="client-help__list">
                  <li>
                    <strong>브리프 확인</strong>
                    <span>제작팀이 쓴 브리프가 맞으면 확인을 눌러요.</span>
                  </li>
                  <li>
                    <strong>시안 고르기</strong>
                    <span>마음에 드는 시안을 골라 승인하거나 고칠 점을 알려요.</span>
                  </li>
                  <li>
                    <strong>결과물 받기</strong>
                    <span>받은 결과물이 괜찮으면 받았다고 눌러요.</span>
                  </li>
                </ol>
              )}
              {side === 'feed' && (
                <Loaded state={feed} rows={3}>
                  {({ data, meta }) => (
                    // 무한 스크롤: 목록(카드 안 스크롤 칸)이 끝 가까이 내려오면 20건씩 더 받는다 (따로 '더 보기' 단추 없이).
                    // scroll은 거품이 안 올라와 capture로 받는다. 다시 받는 동안에도 useLoad가 앞 목록을 그대로 둬 스크롤 자리가 유지된다
                    <div
                      className="stack"
                      onScrollCapture={(e) => {
                        const el = e.target as HTMLElement;
                        if (feed.loading || !meta || feedSize >= meta.total || feedSize >= FEED_MAX) return;
                        if (el.scrollHeight - el.scrollTop - el.clientHeight < 80) setFeedSize((n) => Math.min(FEED_MAX, n + 20));
                      }}
                    >
                      <HomeFeed logs={data} wid={ws?.id ?? ''} onChange={feed.reload} />
                    </div>
                  )}
                </Loaded>
              )}
            </div>
          </section>
        </aside>
      </div>

    </div>
  );
}

/** 홈 옆 칸의 최근 소식. 프로젝트 기록 탭의 RecentList와 달리 줄을 누르면 그 프로젝트로 가고, 누가 했는지 얼굴을 붙인다.
 *  홈에서는 소식을 보고 바로 그 프로젝트로 가는 일이 잦아서다 (목록에서 다시 찾지 않게).
 *  '더 보기'로 100줄까지 늘어나도 옆 칸이 끝없이 길어지지 않게 목록만 스크롤 상자에 넣는다 */
function HomeFeed({ logs, wid, onChange }: { logs: FeedLog[]; wid: string; onChange: () => void }) {
  // 지우기는 나에게만 숨긴다 (서버에 사람별로 저장, 기록 자체는 팀이 같이 보는 것이라 남는다). 목록은 ?feed=1로 숨긴 것을 빼고 받는다.
  // 누르면 바로 화면에서 빼고(gone), 서버에 알린 뒤 다시 받는다. 실패하면 다시 받은 목록에 그대로 돌아온다
  const [gone, setGone] = useState<Set<string> | 'all'>(new Set());
  const hide = (id: string) => {
    setGone((g) => (g === 'all' ? g : new Set(g).add(id)));
    void api.del(`/workspaces/${wid}/activities/${id}`).finally(onChange);
  };
  const clearAll = () => {
    setGone('all');
    void api.del(`/workspaces/${wid}/activities`).finally(() => (setGone(new Set()), onChange()));
  };
  const shown = gone === 'all' ? [] : logs.filter((l) => !gone.has(l.id));
  if (!shown.length) return <p className="muted">새 소식이 없어요.</p>;
  return (
    <>
    <div className="home-feed__tools">
      <button type="button" className="text-btn" onClick={clearAll}>
        모두 지우기
      </button>
    </div>
    <ol className="feed home-feed">
      {shown.map((l) => {
        const body = (
          <>
            {/* 자동 기록(actor 없음)은 얼굴 대신 빈 자리를 둬 글 머리가 줄마다 같은 곳에서 시작하게 한다 */}
            {l.actor ? <Avatar name={l.actor.name} size={20} person={l.actor.userId} /> : <span className="home-feed__blank" aria-hidden="true" />}
            <span className="home-feed__text">
              <span title={sentence(l)}>{/* 두 줄 넘게 줄어든 문장도 올리면 전체가 보이게 */}
                <Said l={l} inLink={!!l.project} />
              </span>
              <span className="feed__meta">
                {l.project ? `${l.project.title}, ` : ''}
                {dayTime(l.createdAt)}
              </span>
            </span>
          </>
        );
        return (
          <li key={l.id}>
            {/* 멤버 초대·역할 바꿈처럼 프로젝트 밖 기록은 갈 곳이 없어 글로만 둔다 */}
            {l.project ? (
              <Link to={`/projects/${l.project.id}`} className="home-feed__row">
                {body}
              </Link>
            ) : (
              <div className="home-feed__row">{body}</div>
            )}
            <button type="button" className="icon-btn home-feed__del" aria-label="이 소식 지우기" title="지우기" onClick={() => hide(l.id)}>
              <Icon d={I.close} />
            </button>
          </li>
        );
      })}
    </ol>
    </>
  );
}

/** 할 일이 있는 프로젝트: 광고주로서 답할 것 먼저, 그다음 제작팀 것 (마감이 이른 것부터, 마감 없는 것은 뒤) */
/** 지금 할 일 한 쪽에 보이는 팀 프로젝트 수 */
const TODO_PAGE = 3;
/**
 * 팀 프로젝트 중 '지금 할 일'. 검토(REVIEW)·납품(DELIVERED)은 제작팀이 광고주 답을 기다리는 단계라 뺀다.
 * 서버의 마감 오름차순은 마감 없는 건을 맨 앞에 두므로, 여기서 다시 줄 세워 급한 건이 밀려나지 않게 한다
 */
function teamTodo(team: Project[]) {
  const waiting: Status[] = ['CLOSED', 'REVIEW', 'DELIVERED'];
  return team
    .filter((p) => !waiting.includes(p.status) && !p.archivedAt)
    // 대체값 '~'는 localeCompare에서 숫자보다 앞에 놓여 마감 없는 건이 위로 올라왔다. '9999'는 어떤 날짜보다 뒤라 맨 뒤로 간다
    .sort((a, b) => (a.dueDate ?? '9999').localeCompare(b.dueDate ?? '9999'));
}

function Todo({
  team,
  client,
  clientOnly,
  canCreate,
  teamFailed,
  mineOnly,
  showFaces,
  page,
}: {
  team: Project[];
  client: Project[];
  clientOnly: boolean;
  canCreate: boolean;
  /** 팀 목록만 못 받았을 때. team=[]가 '없음'이 아니라 '모름'이라 '없어요'·만들기를 보이면 위 오류 띠와 어긋난다 */
  teamFailed: boolean;
  /** '내 담당'만 보는 중. 이때 team은 이미 걸러져 와서, 비었다고 '진행할 프로젝트가 없어요'·만들기를 보이면 틀린 말이 된다 */
  mineOnly: boolean;
  /** 관리자·대표에게만 담당 얼굴을 붙인다: 남이 맡은 건이 섞여 보이는 사람이라 누구 건지 한눈에 가려야 한다 */
  showFaces: boolean;
  /** 보고 있는 쪽 (0부터, 머리의 < > 가 바꾼다) */
  page: number;
}) {
  const mine = teamTodo(team).slice(page * TODO_PAGE, (page + 1) * TODO_PAGE).map((p) => ({ p, text: STEPS[stepOf(p.status)].short }));
  const theirs = client.filter((p) => CLIENT_TURN.includes(p.status)).map((p) => ({ p, text: STEPS[stepOf(p.status)].clientShort }));
  const items = [...theirs, ...mine];
  // 빈 상태에도 다음 행동 하나를 둔다: 만들 수 있는 사람은 프로젝트 목록(만들기 단추가 있는 곳)으로.
  // 광고주 전용은 옆 칸 첫 탭이 이미 '광고주가 하는 일'이라 단추를 두지 않는다 (눌러도 화면이 그대로라 헛단추가 된다).
  // MEMBER는 만들 수 없어 안내 글만 둔다. 팀 목록을 못 받았으면 위 오류 띠가 이미 말하므로 '없어요'·만들기를 보이지 않는다
  if (!items.length && teamFailed) return null;
  if (!items.length && mineOnly)
    return (
      <div className="empty">
        <h3>내가 맡은 할 일이 없어요</h3>
        <p>'내 담당'을 끄면 팀 전체 할 일을 볼 수 있어요.</p>
      </div>
    );
  if (!items.length)
    return (
      <div className="empty">
        <h3>지금 할 일이 없어요</h3>
        <p>
          {clientOnly
            ? '제작팀이 브리프나 시안, 결과물을 보내면 여기에 나와요.'
            : team.some((p) => p.status !== 'CLOSED' && !p.archivedAt)
              ? '진행 중인 프로젝트는 모두 광고주 답을 기다리고 있어요.'
              : canCreate
                ? '진행할 프로젝트가 없어요.'
                : '관리자가 프로젝트를 맡기면 여기에 보여요.'}
        </p>
        {!clientOnly && canCreate && (
          <Link to="/projects" className="btn btn--small">
            <Icon d={I.plus} />
            프로젝트
          </Link>
        )}
      </div>
    );
  // 광고주로 받은 일과 우리 작업실 일을 한 목록에 섞으면, 위 머리의 '판사스튜디오에서 오늘 할 일'과 맞지 않아
  // 남의 작업실 프로젝트를 내 팀 일로 착각했다. 둘 다 있으면 작은 제목으로 나누고, 광고주 쪽 줄에는 '광고주' 칩과 제작팀 이름을 붙인다
  const split = theirs.length > 0 && mine.length > 0;
  const rows = (list: typeof items, asClient: boolean) => (
      <ul className="todo" role="list">
        {list.map(({ p, text }) => {
          const at = stepOf(p.status);
          // 납품한 건은 마감이 지나도 늦은 게 아니다 (API의 overdue 정의와 같게)
          const left = p.status === 'DELIVERED' ? '납품함' : dueIn(p.dueDate);
          // 광고주 건(assignees 없음)은 내가 답할 건이라 얼굴을 달지 않는다. 얼굴은 3개까지 겹쳐 놓아 줄 높이를 지킨다
          const faces = showFaces ? (p.assignees ?? []) : [];
          return (
            <li key={p.id}>
              <Link to={`/projects/${p.id}`} className={`todo__item tint-${tintOf(p.status)}`}>
                <span className="todo__main">
                  <span className="todo__title">
                    {p.title}
                    {asClient && p.workspace?.name && <span className="muted todo__studio">{p.workspace.name}</span>}
                  </span>
                  <span className="todo__text">{text}</span>
                  {faces.length > 0 && (
                    <span className="home-todo__faces">
                      {/* Avatar는 aria-hidden이라 이름은 숨김 글로 읽게 한다 */}
                      {faces.slice(0, 3).map((a) => (
                        <Avatar key={a.userId} name={a.name} size={22} person={a.userId} />
                      ))}
                      <span className="visually-hidden">담당 {faces.map((a) => a.name).join(', ')}</span>
                    </span>
                  )}
                </span>
                <span className="todo__step">
                  <span className="mini-track" aria-hidden="true">
                    {STEPS.map((s, i) => (
                      <i key={s.status} className={i < at ? 'is-past' : i === at ? 'is-now' : ''} />
                    ))}
                  </span>
                  <span className="chip">
                    {at + 1}단계 {stepName(p.status)}
                  </span>
                </span>
                <span className={left?.endsWith('지남') ? 'todo__due is-late' : 'todo__due'}>{left ?? '마감 없음'}</span>
              </Link>
            </li>
          );
        })}
      </ul>
  );
  return (
    <>
      {split ? (
        <>
          <h3 className="todo__group">광고주로 받은 일</h3>
          {rows(theirs, true)}
          <h3 className="todo__group">우리 작업실</h3>
          {rows(mine, false)}
        </>
      ) : (
        rows(items, theirs.length > 0)
      )}
    </>
  );
}

const iso = (d: Date) =>`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
/** 마감일 칸(YYYY-MM-DD)이 오늘 전이고 아직 납품 전이면 마감 지남 */
const lateOn = (p: Project, key: string, todayIso: string) => key < todayIso && p.status !== 'DELIVERED';

/** 한 달 달력: 마감일 칸에 프로젝트를 놓는다. 보는 달은 주소(?month=2026-11)에 남는다 */
function MonthCalendar({ list, clientIds, today }: { list: Project[]; clientIds: Set<string>; today: Date }) {
  // 팀 프로젝트와 광고주로 받은 프로젝트가 한 달력에 섞이면 단계 색만으로는 '내가 만드는 건'과 '내가 답할 건'이 구별되지 않는다.
  // 그래서 광고주 건 칸 앞에 작은 '광' 표시(CSS)를 달고, 화면 읽기·툴팁에는 글로 알린다
  // 광고주 전용이면 모든 칸이 광고주 건이라 표시가 소음일 뿐이므로, 팀 건과 섞일 때만 단다
  const mixed = list.some((p) => !clientIds.has(p.id));
  const isClient = (p: Project) => mixed && clientIds.has(p.id);
  const named = (p: Project, late: boolean) => `${p.title}${isClient(p) ? ' (광고주로 받음)' : ''}${late ? ' (마감 지남)' : ''}`;
  const clientCls = (p: Project) => (isClient(p) ? ' home-cal--client' : '');
  const { query } = useLocation();
  const m = /^(\d{4})-(\d{2})$/.exec(query.get('month') ?? '');
  const first = m ? new Date(Number(m[1]), Number(m[2]) - 1, 1) : new Date(today.getFullYear(), today.getMonth(), 1);
  const ym = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
  const shift = (n: number) => setQuery('month', ym(new Date(first.getFullYear(), first.getMonth() + n, 1)));
  const start = new Date(first);
  // 설정의 시작 요일(월·일)부터. lead = 1일 앞에 채울 지난달 칸 수
  const sun = getPrefs().weekStart === 'sun';
  const lead = sun ? first.getDay() : (first.getDay() + 6) % 7;
  start.setDate(1 - lead);
  const weeks = Math.ceil((lead + new Date(first.getFullYear(), first.getMonth() + 1, 0).getDate()) / 7);
  const todayIso = iso(today);
  const open = list.filter((p) => p.dueDate && p.status !== 'CLOSED');
  const monthDue = open.filter((p) => p.dueDate!.startsWith(ym(first))).sort((a, b) => a.dueDate!.localeCompare(b.dueDate!));
  // '외 N개'를 눌러 펼친 날짜 칸. 한 번에 한 칸만 펼친다
  const [expanded, setExpanded] = useState<string | null>(null);

  return (
    <section className="stack" aria-labelledby="cal-title">
      <div className="bar">
        <h2 data-en="Calendar" id="cal-title">
          {first.getFullYear()}년 {first.getMonth() + 1}월
          <span className="count"> 마감 {monthDue.length}개</span>
        </h2>
        <div className="actions actions--start">
          {/* 공용 아이콘 단추: 앱 다른 곳의 '이전·다음'과 같은 꺾쇠 그림을 써야 한눈에 알아본다. 이름은 툴팁·화면 읽기(label)로 */}
          <IconButton icon={I.chevronLeft} label="지난달" onClick={() => shift(-1)} />
          <IconButton icon={I.calendar} label="이번 달" onClick={() => setQuery('month', null)} />
          <IconButton icon={I.chevronRight} label="다음 달" onClick={() => shift(1)} />
        </div>
      </div>
      <div className="cal" role="table" aria-label={`${first.getFullYear()}년 ${first.getMonth() + 1}월 마감 달력`}>
        <div className="cal__head" role="row">
          {(sun ? '일월화수목금토' : '월화수목금토일').split('').map((d) => (
            <span key={d} role="columnheader" className={d === '토' || d === '일' ? 'is-weekend' : undefined}>
              {d}
            </span>
          ))}
        </div>
        {Array.from({ length: weeks }, (_, w) => (
          <div key={w} className="cal__week" role="row">
            {Array.from({ length: 7 }, (_, i) => {
              const d = new Date(start);
              d.setDate(start.getDate() + w * 7 + i);
              const key = iso(d);
              const due = open.filter((p) => p.dueDate === key);
              const cls = ['cal__day', d.getMonth() !== first.getMonth() && 'is-out', key === todayIso && 'is-today'].filter(Boolean).join(' ');
              return (
                <div key={key} className={cls} role="cell" aria-current={key === todayIso ? 'date' : undefined}>
                  <span className="cal__date">{d.getDate()}</span>
                  {(expanded === key ? due : due.slice(0, 2)).map((p) => {
                    // 오늘 전 칸에 남은 건은 마감을 넘긴 것이다 (납품한 건은 늦은 게 아니다: 할 일 목록·API overdue와 같은 기준).
                    // 단계 색만으로는 지난 건과 올 건이 똑같아 보여 빨간 테두리와 '(마감 지남)'을 붙인다
                    const late = lateOn(p, key, todayIso);
                    const name = named(p, late);
                    // 칸이 좁아 제목이 말줄임으로 잘리므로 마우스를 올리면 전체 제목이 보이게 한다
                    return (
                      <Link
                        key={p.id}
                        to={`/projects/${p.id}`}
                        className={`cal__item tint-${tintOf(p.status)}${late ? ' is-late' : ''}${clientCls(p)}`}
                        title={name}
                        aria-label={name}
                      >
                        {p.title}
                      </Link>
                    );
                  })}
                  {due.length > 2 && (
                    <button type="button" className="cal__more" aria-expanded={expanded === key} onClick={() => setExpanded(expanded === key ? null : key)}>
                      {expanded === key ? '접기' : `외 ${due.length - 2}개`}
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        ))}
      </div>
      {/* '광' 표시가 무엇인지 처음 보는 사람도 알게, 이번 달에 광고주 건이 있을 때만 한 줄 풀이를 단다 */}
      {monthDue.some(isClient) && (
        <p className="muted home-cal__legend">
          <span className="home-cal--client" aria-hidden="true" />
          광고주로 받은 프로젝트
        </p>
      )}
      {/* 좁은 화면에서는 칸 안 제목이 색 막대로만 보이므로, 이번 달 마감을 날짜 순 목록으로 아래에 함께 보인다 (넓은 화면에서는 CSS로 숨김) */}
      {monthDue.length > 0 && (
        <ol className="cal__agenda" aria-label={`${first.getMonth() + 1}월 마감 목록`}>
          {monthDue.map((p) => {
            const late = lateOn(p, p.dueDate!, todayIso);
            return (
              <li key={p.id} className={`tint-${tintOf(p.status)}${late ? ' is-late' : ''}`}>
                <time dateTime={p.dueDate!}>{day(p.dueDate)}</time>
                {/* CSS가 붙이는 '광' 글자도 화면 읽기가 읽어 '광 제목 (광고주로 받음)'이 되므로, 달력 칸처럼 이름을 aria-label로 못박는다 */}
                <Link to={`/projects/${p.id}`} className={clientCls(p).trim() || undefined} aria-label={named(p, late)}>
                  {named(p, late)}
                </Link>
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );
}
