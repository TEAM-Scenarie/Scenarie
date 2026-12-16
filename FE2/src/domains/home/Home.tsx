import { useMemo, useState, useSyncExternalStore } from 'react';
import { InviteCard } from '../invitations/Inbox';
import { todayKST } from '../../core/kstDate';
import { api, type Invitation, type Me, type Project } from '../../core/api';
import { CLIENT_TURN, STEPS, dayTime, dueIn, stepName, tintOf } from '../../core/labels';
import { Link, go } from '../../core/router';
import { Avatar, ConfirmDialog, I, Icon, IconButton, Loaded, Menu, Tabs, WsMark, useLoad, type ConfirmAsk } from '../../core/ui';
import { leaveAsk } from '../projects/leaveAsk';
import HomeNotices, { useHomeNotices } from './HomeNotices';
import { useNewDot } from '../../core/seen';
import { Said, sentence } from '../projects/logSay';
import { useRefreshOnFocus } from '../../core/useRefreshOnFocus';
import StartChecklist from './StartChecklist';
import { QuickActions } from './widgets/QuickActions';
import { NOTE_SIZE } from '../../shell/Bell';
import MonthStats from './widgets/MonthStats';
import UsageTrend from './widgets/UsageTrend';
import { SiteNotices } from './SiteNotices';

/**
 * 홈 (/): 작업실 하나가 아니라 "나"를 기준으로 모아 보는 화면 (디스코드의 홈처럼).
 * 한 사람이 여러 작업실을 운영하면서 다른 팀의 광고주이기도 하므로, 어느 작업실을 고르든 먼저 여기서 전체를 본다.
 * 본문은 자주 쓰는 것부터 (Linear·Notion 홈처럼 '지금 할 일'과 '바로 가기'를 위로):
 *   - 빠른 만들기: 프로젝트·초대·작업실을 화면 이동 없이 (새 작업실 입구는 여기 하나)
 *   - 내 차례: 지금 내가 답하거나 처리할 일 (날짜는 '다가오는 마감'에만)
 *   - 내 작업실: 작업실마다 진행 중·내 담당·마감 지남 수. 카드를 누르면 책갈피처럼 옆 목록이 그 작업실 프로젝트로 바뀐다 (› 단추 = 그 작업실 홈)
 *   - 다가오는 마감: 내가 맡은 작업실 일 + 광고주로 답할 차례인 일을 한 줄로 (2주 안·지난 것)
 *   - 광고주로 받은 프로젝트: 내 차례가 아닌 나머지 (내 차례인 것은 위 '내 차례'에 있어 두 번 보이지 않게)
 * 옆 칸은 훑어보는 것: 이번 달 요약, 이번 주, 최근 알림/공지.
 * 작업실 하나의 단계·달력·소식은 작업실 홈(Dashboard)에 그대로 있다.
 */
type TeamRow = { ws: Me['workspaces'][number]; list: Project[] | null };
/** GET /me/home 응답 (BE project.service.ts home) */
type HomeData = { teams: { workspaceId: string; projects: Project[]; cut: boolean }[]; clients: Project[] };

const SOON_DAYS = 14;
/** '내 작업실' 한 쪽에 보이는 작업실 카드 수: 넘치면 <>로 넘긴다 */
const WS_PAGE = 3;
/** 낮은 데스크톱 창(1366×768 등): 카드 3장 자리면 홈이 화면을 넘쳐 2장으로 */
const LOW_DESKTOP = '(min-width: 60.001rem) and (max-height: 900px)';
const useLowDesktop = () =>
  useSyncExternalStore(
    (cb) => {
      const m = matchMedia(LOW_DESKTOP);
      m.addEventListener('change', cb);
      return () => m.removeEventListener('change', cb);
    },
    () => matchMedia(LOW_DESKTOP).matches,
  );
/** 카드 하나 높이에 들어가는 프로젝트 줄 수: 옆 목록 줄 수 = 카드 수 × 이 값 (카드와 목록 높이를 맞춘다) */
const ROWS_PER_CARD = 2;
/** 지역 날짜 YYYY-MM-DD. 마감일 칸과 같은 눈앞 날짜로 비교한다 (toISOString은 UTC라 한국 아침 9시 전엔 하루 앞 날짜가 된다) */
const isoOf = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const live = (p: Project) => !p.archivedAt && p.status !== 'CLOSED';
const late = (p: Project, today: string) => live(p) && !!p.dueDate && p.dueDate < today && p.status !== 'DELIVERED';

export default function Home({ me, onOpenWs, onCreatedWs }: { me: Me; onOpenWs: (workspaceId: string) => void; onCreatedWs: () => Promise<void> }) {
  // 팀 프로젝트(작업실마다)와 광고주 프로젝트를 한 번에 받는다 (BE GET /me/home, #13).
  // 예전에는 작업실마다 목록을 따로(최대 10쪽씩) 받고 광고주 목록을 또 받아, 작업실이 늘수록 요청이 늘었다.
  // 다시 받는 때는 '내가 속한 작업실(id·역할)'이 바뀔 때뿐이다 (#12-3). me 통째로 두면 설정창에서 이름·사진을 저장할 때마다(loadMe가 새 me를 내림)
  // 다시 받았다.
  // shortcut: 작업실 이름만 바꾸면 '어느 작업실' 글자는 다음 다시 읽기(탭 복귀·실시간)까지 예전 이름이 남는다. 거슬리면 ws를 me.workspaces에서 다시 찾아 쓴다
  const wsKey = me.workspaces.map((w) => `${w.id}:${w.role}`).join(',');
  const home = useLoad(() => api.get<HomeData>('/me/home'), [wsKey]);
  const [leaveQ, setLeaveQ] = useState<ConfirmAsk | null>(null); // 광고주 카드 ⋯ '프로젝트 나가기' 확인 창
  const [wsPage, setWsPage] = useState(0); // '내 작업실' 카드 쪽
  const [wsPick, setWsPick] = useState<string | null>(null); // 책갈피로 고른 작업실 (없으면 그 쪽 첫 카드)
  const [projPage, setProjPage] = useState(0); // 고른 작업실 프로젝트 목록 쪽
  // 아래 화면 조각들은 예전처럼 teams·clients 두 상태를 받는다. 같은 응답에서 나눠 만들고, 응답이 그대로면 같은 객체를 둔다 (다시 그리기 줄이기)
  const teams = useMemo(
    () => ({
      ...home,
      // 응답에 없는 작업실(그 사이 새로 들어간 곳)은 list null = '못 받음'으로 둔다 (예전 작업실별 실패와 같은 표시)
      data: home.data && me.workspaces.map((ws): TeamRow => ({ ws, list: home.data!.teams.find((t) => t.workspaceId === ws.id)?.projects ?? null })),
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 작업실 목록은 wsKey로 본다 (me 통째로 두면 이름 저장마다 새로 만든다)
    [home, wsKey],
  );
  const clients = useMemo(() => ({ ...home, data: home.data?.clients }), [home]);
  const invites = useLoad(() => api.get<Invitation[]>('/me/invitations'), [me]);
  useRefreshOnFocus(home.reload);
  useRefreshOnFocus(invites.reload);
  // '내 차례'와 옆 칸 '최근 알림'이 같은 /me/notifications를 따로 받으면 열 때·돌아올 때마다 두 번 부르므로, 큰 쪽(50개) 한 번만 받아 나눠 쓴다
  const notes = useLoad(() => api.list<Note>(`/me/notifications?page=1&size=${NOTE_SIZE}`).then((r) => r.data), []);
  useRefreshOnFocus(notes.reload);

  const now = new Date();
  const today = todayKST(now); // 마감 지남은 한국 날짜로 (서버·행과 같은 기준, core/kstDate.ts)
  const teamActive = (teams.data ?? []).flatMap((t) => (t.list ?? []).filter(live));
  const shownName = me.nickname ?? me.name;
  const mine = (p: Project) => !!p.assignees?.some((a) => a.userId === me.id);
  const clientActive = (clients.data ?? []).filter(live);
  const clientTurn = (p: Project) => CLIENT_TURN.includes(p.status);

  // 다가오는 마감: 내가 맡은 작업실 일 + 광고주로 답할 차례인 일. 지난 것도 넣어 놓치지 않게 맨 앞에 둔다
  const limit = isoOf(new Date(now.getFullYear(), now.getMonth(), now.getDate() + SOON_DAYS));
  const soon = [
    ...(teams.data ?? []).flatMap((t) => (t.list ?? []).filter((p) => live(p) && mine(p) && p.status !== 'DELIVERED').map((p) => ({ p, where: t.ws.name, client: false }))),
    ...clientActive.filter(clientTurn).map((p) => ({ p, where: '광고주', client: true })),
  ]
    .filter(({ p }) => p.dueDate && p.dueDate <= limit)
    .sort((a, b) => (a.p.dueDate! < b.p.dueDate! ? -1 : 1));

  // '내 작업실': 카드는 한 쪽 WS_PAGE개. 고른 카드(책갈피)의 진행 중 프로젝트만 옆 목록에, 마감 빠른 순 (마감 없는 건 맨 뒤).
  // 예전에는 모든 작업실 프로젝트를 한 목록에 섞어 어느 카드 옆 줄이 어느 작업실 것인지 헷갈렸다.
  // 광고주로 받은 프로젝트는 아래 '광고주로 받은 프로젝트' 칸에 따로 있다
  const allRows = teams.data ?? [];
  const wsPer = useLowDesktop() ? WS_PAGE - 1 : WS_PAGE;
  const wsPages = Math.max(1, Math.ceil(allRows.length / wsPer));
  const wsAt = Math.min(wsPage, wsPages - 1); // 작업실이 줄어 쪽이 사라지면 남은 마지막 쪽
  const shownWs = allRows.slice(wsAt * wsPer, (wsAt + 1) * wsPer);
  const picked = shownWs.find((r) => r.ws.id === wsPick) ?? shownWs[0];
  const projects = (picked?.list ?? []).filter(live).sort((a, b) => (a.dueDate ?? '9999').localeCompare(b.dueDate ?? '9999'));
  // 작업실이 적어도 칸은 늘 WS_PAGE장 자리만큼: 작업실이 늘어 칸이 커지며 아래가 밀리지 않게 (빈 자리는 빈 카드 틀)
  const rowsN = wsPer * ROWS_PER_CARD;
  // 마지막 줄은 늘 쪽 넘김 줄 (넘길 쪽이 없어도 자리를 둔다: 프로젝트가 늘어 갑자기 생기며 줄이 밀리지 않게, 넘길 게 없으면 흐린 단추)
  const perPage = rowsN - 1;
  const projPages = Math.max(1, Math.ceil(projects.length / perPage));
  const projAt = Math.min(projPage, projPages - 1);
  const pageRows = projects.slice(projAt * perPage, (projAt + 1) * perPage);
  const pickWs = (id: string) => {
    setWsPick(id);
    setProjPage(0);
  };

  return (
    <div className="container stack-xl my-home">
      {/* 작업실 홈과 같은 잉크색 띠: 화면의 무게 중심. 숫자는 모든 작업실과 받은 프로젝트를 합친 것 (읽기 전용) */}
      <header className="board" aria-labelledby="home-title">
        <div className="board__hello">
          <p className="board__date">
            <span className="board__tag">Home</span>
            {now.getMonth() + 1}월 {now.getDate()}일 {'일월화수목금토'[now.getDay()]}요일
          </p>
          <h1 id="home-title">안녕하세요, {shownName}님</h1>
          <p className="board__lead">모든 작업실과 광고주로 받은 프로젝트를 한곳에서 봐요.</p>
        </div>
        <dl className="board__counts">
          {[
            // 작업실이 없는 사람(광고주)에게 '진행 중 0 · 내 담당 0'은 늘 0이라 뜻이 없어 뺀다
            ...(me.workspaces.length > 0
              ? [
                  ['진행 중', teamActive.length],
                  ['내 담당', teamActive.filter(mine).length],
                ]
              : []),
            // 작업실 홈 띠·옆 목록의 'N일 지남'과 같은 기준(내 담당 여부 없이 볼 수 있는 진행 중 전부)으로 센다
            ['마감 지남', teamActive.filter((p) => late(p, today)).length + clientActive.filter((p) => late(p, today)).length],
            ['받은 프로젝트', clientActive.length],
          ].map(([k, n]) => (
            <div key={k}>
              <dt>{k}</dt>
              <dd className="figure">{teams.data && clients.data ? n : '-'}</dd>
            </div>
          ))}
        </dl>
      </header>

      {/* 관리자가 띄운 사이트 공지: 머리 바로 아래 띠, 창 공지는 들어올 때 하나씩 (SiteNotices.tsx) */}
      <SiteNotices />

      {/* 넓은 화면은 두 열: 왼쪽 할 일·작업실·마감·받은 프로젝트, 오른쪽 이번 주 달력과 최근 알림.
          한 열만 두면 큰 모니터에서 가운데만 쓰고 양옆이 비어, 자주 보는 '이번 주'와 '누가 뭘 했나'를 옆 칸에 둔다 */}
      <div className="my-home__grid">
      <div className="stack-xl my-home__main">

      <StartChecklist me={me} teams={teams.data} clients={clients.data} wsInviteCount={invites.data?.filter((i) => i.type === 'WORKSPACE').length ?? 0} onOpenWs={onOpenWs} />

      {/* 받은 초대는 홈에서 바로 수락·거절한다: 예전엔 '받은 초대가 있어요' 한 줄만 있고 답은 설정창 깊숙이에서만 할 수 있어
          초대받은 사람이 어디서 수락하는지 찾지 못했다. 카드는 설정의 받은 초대와 같은 것(InviteCard)을 쓴다 */}
      {invites.data && invites.data.length > 0 && (
        <section className="stack-sm" aria-labelledby="home-invites">
          <h2 data-en="Invitations" id="home-invites">
            받은 초대 <span className="figure">{invites.data.length}</span>
          </h2>
          <ul className="invites" role="list">
            {invites.data.map((i) => (
              <InviteCard
                key={i.id}
                i={i}
                onDone={async (result) => {
                  await onCreatedWs();
                  if (result?.projectId) go(`/projects/${result.projectId}`);
                  else if (result?.workspaceId) onOpenWs(result.workspaceId);
                  else invites.reload();
                }}
                onStale={invites.reload}
              />
            ))}
          </ul>
        </section>
      )}

      <QuickActions me={me} teams={teams.data ?? null} onCreatedWs={onCreatedWs} />

      {/* 내 작업실과 광고주로 받은 프로젝트는 한 줄에 반씩 (둘 다 있을 때). 하나뿐이면 그 칸이 줄을 다 쓴다 */}
      <div className="my-home__pair">
      {/* 새 작업실 입구는 위 '빠른 만들기' 하나로 둔다 (같은 일을 두 곳에 두지 않게) */}
      {/* 작업실이 없어도 칸은 둔다: 숨기면 새 계정의 홈이 텅 빈다. 첫 자리는 만들기 카드 */}
      <section className="stack" aria-labelledby="my-ws">
        <div className="bar">
          <h2 data-en="Workspaces" id="my-ws">내 작업실</h2>
          {/* 작업실 카드 쪽 넘김 (한 쪽 WS_PAGE개): 넘길 쪽이 없어도 자리를 둔다 (작업실이 늘어 갑자기 생기며 줄이 밀리지 않게) */}
          <span className="pager">
            <IconButton icon={I.chevronLeft} label="이전 작업실" disabled={wsAt === 0} onClick={() => setWsPage(wsAt - 1)} />
            <span className="muted">
              {wsAt + 1} / {wsPages}
            </span>
            <IconButton icon={I.chevronRight} label="다음 작업실" disabled={wsAt >= wsPages - 1} onClick={() => setWsPage(wsAt + 1)} />
          </span>
        </div>
        {(
          <Loaded state={teams} rows={2}>
            {() => (
              <div className="my-home__wsrow" style={{ '--rows': rowsN } as React.CSSProperties}>
              <ul className="my-home__ws" role="list">
                {shownWs.map(({ ws, list }) => {
                  const active = list?.filter(live) ?? [];
                  const on = ws.id === picked?.ws.id;
                  return (
                    <li key={ws.id} className={on ? 'my-home__cardwrap is-picked' : 'my-home__cardwrap'}>
                      {/* 카드 = 책갈피: 누르면 옆 목록이 이 작업실 프로젝트로 바뀐다. 작업실 홈으로 가는 건 › 단추 (단추 안에 단추를 둘 수 없어 형제로 겹친다) */}
                      <button type="button" className="my-home__card" aria-pressed={on} onClick={() => pickWs(ws.id)}>
                        <span className="ws-tile my-home__mark">
                          <WsMark ws={ws} />
                        </span>
                        <span className="my-home__name">
                          <b>{ws.name}</b>
                          <span className="muted">{{ OWNER: '대표', MANAGER: '관리자', MEMBER: '팀원' }[ws.role]}</span>
                        </span>
                        {/* 진행 중이 없어도 빈 막대를 두어 카드 높이가 같게 */}
                        {list && <StageBar list={active} />}
                        {list ? (
                          <span className="my-home__counts">
                            <span>
                              <b>{active.length}</b> 진행 중
                            </span>
                            <span>
                              <b>{active.filter(mine).length}</b> 내 담당
                            </span>
                            <span className={active.some((p) => late(p, today)) ? 'is-late' : undefined}>
                              <b>{active.filter((p) => late(p, today)).length}</b> 마감 지남
                            </span>
                          </span>
                        ) : (
                          <span className="muted">숫자를 불러오지 못했어요</span>
                        )}
                      </button>
                      <IconButton icon={I.chevronRight} label={`${ws.name} 작업실 열기`} className="my-home__open" onClick={() => onOpenWs(ws.id)} />
                    </li>
                  );
                })}
                {allRows.length === 0 && (
                  <li className="my-home__cardwrap">
                    <Link to="/workspaces/new" className="my-home__card my-home__card--create">
                      <Icon d={I.plus} />
                      <b>작업실 만들기</b>
                    </Link>
                  </li>
                )}
                {Array.from({ length: wsPer - Math.max(1, shownWs.length) }, (_, i) => (
                  <li key={`ws-blank-${i}`} className="my-home__wsblank" aria-hidden="true" />
                ))}
              </ul>
              {/* 프로젝트가 줄 수보다 적거나 없어도 줄 수만큼 칸을 두고 분리선을 그린다: 목록 칸 높이·선이 늘 같아 옆 작업실 카드와 맞는다 */}
              {(
                <ol className="my-home__list" role="list" aria-label={`${picked?.ws.name ?? ''} 프로젝트 ${projAt + 1}/${projPages}쪽`}>
                  {projects.length === 0 && (
                    <li className="my-home__empty">
                      <span className="my-home__row muted">
                        <Icon d={I.calendar} />
                        진행 중인 프로젝트가 없어요.
                      </span>
                    </li>
                  )}
                  {pageRows.map((p) => {
                    const at = STEPS.findIndex((x) => x.status === p.status);
                    return (
                      <li key={p.id}>
                        <Link to={`/projects/${p.id}`} className={`my-home__row tint-${tintOf(p.status)}`}>
                          <span className="my-home__title">{p.title}</span>
                          {p.clientName && <span className="muted">{p.clientName}</span>}
                          {/* 지금 단계: 작업실 홈 '지금 할 일'과 같은 여덟 칸 막대 + 'N단계 이름' 칩 */}
                          <span className="my-home__step">
                            <span className="mini-track" aria-hidden="true">
                              {STEPS.map((x, i) => (
                                <i key={x.status} className={i < at ? 'is-past' : i === at ? 'is-now' : ''} />
                              ))}
                            </span>
                            <span className="chip chip--small">
                              {at + 1}단계 {stepName(p.status)}
                            </span>
                          </span>
                          <span className={late(p, today) ? 'my-home__due is-late' : 'my-home__due'}>{dueIn(p.dueDate) ?? '마감 없음'}</span>
                        </Link>
                      </li>
                    );
                  })}
                  {Array.from({ length: perPage - Math.max(1, pageRows.length) }, (_, i) => (
                    <li key={`blank-${i}`} className="my-home__blank" aria-hidden="true" />
                  ))}
                  {(
                    <li className="my-home__more">
                      <span className="pager">
                        <IconButton icon={I.chevronLeft} label="이전 프로젝트" disabled={projAt === 0} onClick={() => setProjPage(projAt - 1)} />
                        <span className="muted">
                          {projAt + 1} / {projPages}
                        </span>
                        <IconButton icon={I.chevronRight} label="다음 프로젝트" disabled={projAt >= projPages - 1} onClick={() => setProjPage(projAt + 1)} />
                      </span>
                    </li>
                  )}
                </ol>
              )}
              </div>
            )}
          </Loaded>
        )}
      </section>

      {/* 광고주로 받은 프로젝트: '내 작업실'과 같은 카드 모양(제목 + 맡긴 제작팀, 단계·마감 줄, 아래 여덟 단계 진행 막대).
          내가 답할 차례인 건 글자 대신 사이드바와 같은 빨간 그라데이션으로 (예전 '내 차례' 칸은 없앴다) */}
      {clientActive.length > 0 && <section className="stack" aria-labelledby="my-client">
        <h2 data-en="As client" id="my-client">광고주로 받은 프로젝트</h2>
        <ul className="my-home__ws" role="list">
          {clientActive.map((p) => {
            const at = STEPS.findIndex((s) => s.status === p.status);
            return (
              <li key={p.id} className="my-home__cardwrap">
                {/* 카드 전체가 링크라 ⋯ 메뉴는 링크 밖 형제로 겹쳐 둔다 (링크 안 단추는 HTML에서 허용되지 않는다) */}
                <span className="my-home__cardmenu">
                  <Menu label={`${p.title} 메뉴`} items={[{ label: '프로젝트 나가기', icon: I.logout, danger: true, onSelect: () => setLeaveQ(leaveAsk(p, home.reload)) }]} />
                </span>
                <Link to={`/projects/${p.id}`} className={clientTurn(p) ? 'my-home__card my-home__card--urgent' : 'my-home__card'}>
                  <span className="ws-tile my-home__mark" aria-hidden="true">
                    <Icon d={I.camera} />
                  </span>
                  <span className="my-home__name">
                    <b>{p.title}</b>
                    <span className="muted">{p.workspace?.name ?? '제작팀'}</span>
                  </span>
                  <span className="mini-track my-home__track" aria-hidden="true">
                    {STEPS.map((s, i) => (
                      <i key={s.status} className={i < at ? 'is-past' : i === at ? 'is-now' : ''} />
                    ))}
                  </span>
                  <span className="my-home__counts">
                    <span className="chip chip--small">{at + 1}단계 {stepName(p.status)}</span>
                    <span className={late(p, today) ? 'is-late' : undefined}>{dueIn(p.dueDate) ?? '마감 없음'}</span>
                    {clientTurn(p) && <span className="visually-hidden">내가 답할 차례</span>}
                  </span>
                  <Icon d={I.chevronRight} />
                </Link>
              </li>
            );
          })}
        </ul>
        <ConfirmDialog ask={leaveQ} onClose={() => setLeaveQ(null)} />
      </section>}
      </div>

      {/* 이번 달 사용량 추이: 왼쪽 열의 남은 높이를 채운다 (위에 칸이 늘면 그래프 높이만 줄어든다) */}
      <UsageTrend me={me} />
      </div>
      <aside className="stack-lg my-home__side" aria-label="이번 달 요약, 이번 주와 최근 알림">
        <MonthStats me={me} teams={teams.data} />
        <WeekStrip items={soon.map((x) => x.p)} today={today} />
        <RecentNotes notes={notes} />
      </aside>
      </div>
    </div>
  );
}

/** 이번 주(오늘부터 7일) 달력 띠: 날마다 내 마감 수를 점으로. 오늘은 강조. 어느 날이 몰렸는지 한눈에 */
function WeekStrip({ items, today }: { items: Project[]; today: string }) {
  const days = Array.from({ length: 7 }, (_, i) => {
    const d = new Date();
    d.setDate(d.getDate() + i);
    const iso = isoOf(d);
    return { iso, d, list: items.filter((p) => p.dueDate === iso) };
  });
  // 보드 '마감 지남'과 같은 기준(모듈 late: 납품한 것은 빼고)으로 센다. 따로 세면 같은 화면에서 두 숫자가 엇갈린다
  const lateN = items.filter((p) => late(p, today)).length;
  return (
    <section className="wing__box stack-sm" aria-labelledby="week-title">
      <h2 data-en="This week" id="week-title" className="wing__title">
        이번 주
      </h2>
      <ol className="week-strip" role="list">
        {days.map(({ iso, d, list }) => (
          <li key={iso} className={iso === today ? 'is-today' : undefined} aria-label={`${d.getMonth() + 1}월 ${d.getDate()}일, 마감 ${list.length}개`}>
            <span className="week-strip__day" aria-hidden="true">
              {'일월화수목금토'[d.getDay()]}
            </span>
            <b aria-hidden="true">{d.getDate()}</b>
            <span className="week-strip__dots" aria-hidden="true">
              {list.slice(0, 3).map((p) => (
                <i key={p.id} className={`tint-${tintOf(p.status)}`} title={p.title} />
              ))}
            </span>
          </li>
        ))}
      </ol>
      {lateN > 0 && <p className="week-strip__late">마감 지난 일 {lateN}개가 있어요</p>}
    </section>
  );
}

type Note = { id: string; type: string; actor: { userId: string; name: string; avatar: string | null } | null; project: { id: string; title: string } | null; payload: Record<string, unknown> | null; readAt: string | null; createdAt: string };

/**
 * 옆 칸 소식: [최근 알림 | 공지] 탭.
 * 최근 알림 = 벨과 같은 /me/notifications 최근 8개 (줄을 누르면 그 프로젝트로). 공지 = 운영팀이 관리자 화면에서 '홈 공지 탭'으로 쓴 공지 (HomeNotices.tsx, 작업실 홈과 같은 목록)
 * 알림은 Home이 '내 차례'와 함께 한 번 받은 것에서 앞 8개만 쓴다
 */
function RecentNotes({ notes: all }: { notes: ReturnType<typeof useLoad<Note[]>> }) {
  const [tab, setTab] = useState<'notes' | 'notices'>('notices'); // 공지를 맨 왼쪽·처음 탭으로: 들어오면 운영팀 공지부터 읽게
  const notes = { ...all, data: all.data?.slice(0, 8) };
  // 새 알림·새 공지가 있으면 그 탭 이름 옆 빨간 점 (열면 본 것으로 적어 사라진다, core/seen.ts)
  const notices = useHomeNotices();
  const noteDot = useNewDot('home-notes', notes.data?.map((n) => n.id), tab === 'notes');
  const noticeDot = useNewDot('home-notices', notices.data?.map((n) => n.id), tab === 'notices');
  return (
    <section className="wing__box stack-sm" aria-label="최근 알림과 공지">
      <Tabs
        label="소식"
        idPrefix="home-feed-tab"
        panelId="home-feed-panel"
        value={tab}
        onChange={setTab}
        items={[
          { key: 'notices', label: '공지', icon: I.flag, dot: noticeDot },
          { key: 'notes', label: '최근 알림', icon: I.bell, dot: noteDot },
        ]}
      />
      {/* 두 탭 내용을 같은 칸에 겹쳐 두고 안 보이는 쪽은 visibility로만 숨긴다: 상자 높이가 늘 둘 중 큰 쪽(공지)에 맞춰져
          탭을 바꿀 때 카드가 줄었다 늘었다 하지 않는다 (공지 높이로 고정) */}
      <div role="tabpanel" id="home-feed-panel" aria-labelledby={`home-feed-tab-${tab}`} className="feed-stack">
      <div className="feed-stack__pane" data-on={tab === 'notices' || undefined} inert={tab !== 'notices'}>
        <HomeNotices />
      </div>
      <div className="feed-stack__pane feed-stack__pane--fill" data-on={tab === 'notes' || undefined} inert={tab !== 'notes'}>
      <Loaded state={notes} rows={3}>
        {(list) =>
          list.length === 0 ? (
            <p className="muted">아직 알림이 없어요.</p>
          ) : (
            <ol className="my-home__notes" role="list">
              {list.map((n) => {
                const body = (
                  <>
                    {n.actor ? <Avatar name={n.actor.name} src={n.actor.avatar} size={24} person={n.actor.userId} /> : <span className="home-feed__blank" aria-hidden="true" />}
                    <span className="my-home__note-text">
                      {/* 두 줄 넘게 줄어든 문장도 올리면 전체가 보이게 */}
                      <span title={sentence({ id: n.id, action: n.type, actor: n.actor, payload: n.payload, createdAt: n.createdAt })}>
                        <Said l={{ id: n.id, action: n.type, actor: n.actor, payload: n.payload, createdAt: n.createdAt }} inLink={!!n.project} />
                      </span>
                      <span className="feed__meta">
                        {n.project ? `${n.project.title} · ` : ''}
                        {dayTime(n.createdAt)}
                      </span>
                    </span>
                  </>
                );
                return (
                  <li key={n.id} className={n.readAt ? undefined : 'is-unread'}>
                    {n.project ? (
                      <Link to={`/projects/${n.project.id}`} className="my-home__note">
                        {body}
                      </Link>
                    ) : (
                      <div className="my-home__note">{body}</div>
                    )}
                  </li>
                );
              })}
            </ol>
          )
        }
      </Loaded>
      </div>
      </div>
    </section>
  );
}

/**
 * 작업실 카드의 단계 막대: 진행 중 프로젝트가 여덟 단계 중 어디에 몰려 있는지 한 줄 색 띠로 (칸 폭 = 그 단계 프로젝트 수).
 * 숫자만 있던 카드에서 작업실마다 '지금 어느 쪽이 바쁜지'가 바로 보이게. 색은 단계 칩과 같은 tint
 */
function StageBar({ list }: { list: Project[] }) {
  const parts = STEPS.map((s) => ({ s, n: list.filter((p) => p.status === s.status).length })).filter((x) => x.n > 0);
  return (
    <span className="stage-bar" role="img" aria-label={parts.length ? parts.map((x) => `${x.s.name} ${x.n}개`).join(', ') : '진행 중인 프로젝트 없음'}>
      {parts.map(({ s, n }) => (
        <span key={s.status} className={`tint-${tintOf(s.status)}`} style={{ flexGrow: n }} title={`${s.name} ${n}`} />
      ))}
    </span>
  );
}
