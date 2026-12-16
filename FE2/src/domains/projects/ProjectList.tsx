import { useCallback, useEffect, useRef, useState } from 'react';
import { api, type Me, type Project, type Ws } from '../../core/api';
import { CLIENT_TURN, STEPS, day, dueIn, stepName, stepOf, tintOf } from '../../core/labels';
import { Link, go, setQuery, useLocation } from '../../core/router';
import { Avatar, ConfirmDialog, Empty, ErrorLine, I, Icon, Loaded, Menu, Tabs, useAction, useLoad, type ConfirmAsk, type MenuItem, PageHead } from '../../core/ui';
import { useRefreshOnFocus } from '../../core/useRefreshOnFocus';
import { PeopleDialog } from './tabs/People';
import { CreateProject, CreateWorkspace } from './CreateForms';
import { copyText, webOrigin } from '../../core/platform';
import { deleteAsk } from './deleteAsk';
import { leaveAsk } from './leaveAsk';

type View = 'now' | 'late' | 'archived';
// 보기 탭도 아이콘 + 글자 (프로젝트 안 탭과 같은 짜임). 마감 지남은 시계, 보관함은 프로젝트 ⋯ 메뉴의 '보관하기'와 같은 상자
const VIEWS: { key: View; label: string; icon: string }[] = [
  { key: 'now', label: '진행 중', icon: I.list },
  { key: 'late', label: '마감 지남', icon: I.clock },
  { key: 'archived', label: '보관함', icon: I.archive },
];

// 정렬은 BE의 sort 값을 그대로 주소(?sort=)에 둔다. 고르지 않았으면 보기마다 기본값(보관함은 최근에 보관한 것이 위로)
const SORTS = [
  { value: 'dueDate', label: '마감 가까운 순' },
  { value: '-updatedAt', label: '최근 바뀐 순' },
  { value: 'title', label: '이름 순' },
];
// 한 번에 받는 줄 수 (BE 최대). 넘으면 아래 '더 보기'로 다음 쪽을 이어 붙인다
const SIZE = 100;

/** 프로젝트 목록: 팀 프로젝트(진행 중·마감 지남·보관함, 찾기, 새로 만들기)와 광고주로 받은 프로젝트 */
// onListChanged: 목록에서 보관·담당을 바꾸면 사이드바·Wing도 다시 읽게 App의 fresh를 올린다 (본문만 바뀌면 둘이 어긋난다)
export default function ProjectList({ me, ws, onCreated, onListChanged }: { me: Me; ws: Ws | null; onCreated: () => Promise<void>; onListChanged: () => void }) {
  const clients = useLoad(() => api.get<Project[]>('/me/client-projects'), []);
  // 광고주 화면의 위치 줄('광고주로 받은 프로젝트')은 /projects#client-zone으로 온다. 라우터는 해시를 보지 않고(go가 맨 위로 올린다)
  // 칸은 목록을 받은 뒤에야 생기므로, 받은 다음 그 칸까지 내린다
  useEffect(() => {
    if (clients.data && location.hash === '#client-zone') document.getElementById('client-zone')?.scrollIntoView();
  }, [clients.data]);
  return (
    <div className="container stack-xl">
      {ws && <TeamProjects ws={ws} me={me} onListChanged={onListChanged} />}
      {/* 광고주로 참여한 프로젝트: 제작팀 화면과 섞이지 않게 멀리 떨어뜨린 다른 바탕 */}
      <Loaded state={clients} rows={1}>
        {(list) => {
          // 오래 쓴 광고주는 끝난·보관된 건이 쌓여 진행 중인 건을 찾기 어렵다. 진행 중만 위에 두고 나머지는 접는다.
          // 진행 중이 하나도 없으면 접은 칸을 펼쳐 둔다 (빈 칸만 보이지 않게)
          const active = list.filter((p) => !p.archivedAt && p.status !== 'CLOSED');
          const past = list.filter((p) => !active.includes(p));
          return list.length > 0 ? (
            <>
              <section id="client-zone" className={ws ? 'client-zone' : 'client-zone client-zone--only'} aria-labelledby="client-zone-title">
                <div className="section-head">
                  {ws ? <h2 data-en="As client" id="client-zone-title">광고주로 받은 프로젝트</h2> : <h1 data-en="As client" id="client-zone-title">광고주로 받은 프로젝트</h1>}
                  <p>다른 제작팀이 {me.name}님께 보여 주는 프로젝트예요. 시안을 고르고 결과물을 받아요.</p>
                </div>
                {active.length > 0 && <ProjectRows list={active} client onChanged={clients.reload} />}
                {past.length > 0 && (
                  <details className="disclosure" open={!active.length}>
                    <summary>지난 프로젝트 ({past.length})</summary>
                    <ProjectRows list={past} client onChanged={clients.reload} />
                  </details>
                )}
              </section>
              {/* 광고주로만 쓰는 사람의 작업실 만들기 입구는 사이드바 '작업실 만들기' 하나로 둔다 (본문에 또 두면 입구가 둘이 된다) */}
            </>
          ) : (
            !ws && <CreateWorkspace onDone={onCreated} />
          );
        }}
      </Loaded>
    </div>
  );
}

function TeamProjects({ ws, me, onListChanged }: { ws: Ws; me: Me; onListChanged: () => void }) {
  const { query } = useLocation();
  // 모르는 ?view= 값은 진행 중으로 본다 (탭 하나는 늘 골라져 있어야 해서)
  const view: View = VIEWS.find((v) => v.key === query.get('view'))?.key ?? 'now';
  const q = query.get('q') ?? '';
  const sort = SORTS.find((s) => s.value === query.get('sort'))?.value ?? (view === 'archived' ? '-updatedAt' : 'dueDate');
  // MEMBER는 BE가 이미 내 담당만 주므로 '내 담당' 고르기는 관리자에게만 보인다
  const mine = ws.role !== 'MEMBER' && query.get('mine') === '1';
  const [creating, setCreating] = useState(false);
  const canCreate = ws.role !== 'MEMBER';

  // 찾기 칸은 글자마다 주소를 바꾸면 글자마다 요청이 나가므로(분당 120회 제한) 입력이 멈추고 250ms 뒤에 주소에 올린다.
  // 주소가 밖에서 바뀌면(상단 '프로젝트' 링크, Wing의 '마감 지남' 링크) 칸도 따라 맞춘다.
  // sent는 내가 마지막으로 올린 값이라, 디바운스를 기다리는 사이 더 친 글자를 이전 주소 값으로 덮지 않는다.
  // q만 보면 안 된다: 칸에 '캔'을 치고 250ms 안에 '마감 지남' 링크를 누르면 q는 ''→''로 그대로라 칸도 타이머도 남고,
  // 타이머가 새 주소에 옛 검색어를 다시 붙인다. 그래서 주소 전체가 바뀔 때마다 칸을 주소 값으로 되돌려 대기 중인 타이머를 버린다
  // (text가 sent와 같아지면 아래 effect의 정리 함수가 타이머를 지운다). 내가 올린 주소도 여기를 지나지만 그때는 text가 이미 q와 같다
  const search = query.toString();
  const [text, setText] = useState(q);
  const sent = useRef(q);
  useEffect(() => {
    sent.current = q;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- 주소가 바뀌면 검색 칸을 주소 값으로 되돌려 대기 중인 타이머를 버린다 (위 주석)
    setText(q);
    // q는 search에서 나온 값이라 search만 의존성에 둔다
  // eslint-disable-next-line react-hooks/exhaustive-deps -- q는 search에서 나온 값이라 search만 의존성에 둔다
  }, [search]);
  useEffect(() => {
    if (text === sent.current) return;
    const t = setTimeout(() => {
      sent.current = text;
      setQuery('q', text || null);
    }, 250);
    return () => clearTimeout(t);
  }, [text]);

  // size·sort 순서는 날개·왼쪽 목록의 주소와 맞춘다: 기본 보기에서 같은 주소가 되어 동시 요청이 하나로 합쳐진다 (api.ts)
  const params = new URLSearchParams({ size: String(SIZE), sort });
  if (view === 'archived') params.set('archived', 'true');
  if (view === 'late') params.set('overdue', 'true');
  if (mine) params.set('assigneeId', me.id);
  if (q.trim()) params.set('q', q.trim());
  const key = params.toString();
  const path = `/workspaces/${ws.id}/projects?${key}`;
  // api.list는 meta(total)까지 준다: 100개를 넘는 작업실에서 몇 개가 더 있는지 알아야 '더 보기'를 단다
  const projects = useLoad(() => api.list<Project>(path), [path]);
  // #client-zone으로 왔는데 광고주 칸이 먼저 받아져 내려간 뒤 이 목록이 늦게 오면, 위로 줄이 늘어 칸이 화면 밖으로 밀린다
  // (Safari처럼 스크롤 고정이 없는 브라우저). 이 목록을 처음 받았을 때 한 번 더 내린다. 다시 읽기(포커스·조건 바꿈)에서는
  // 사용자가 보던 자리를 뺏지 않게 처음 한 번만 한다. 광고주 칸이 아직 없으면 ProjectList 쪽 effect가 받은 뒤 내린다
  const jumped = useRef(false);
  useEffect(() => {
    if (!projects.data || jumped.current) return;
    jumped.current = true;
    if (location.hash === '#client-zone') document.getElementById('client-zone')?.scrollIntoView();
  }, [projects.data]);

  // 더 보기로 이어 받은 쪽들. 조건(key)이 바뀌면 버린다: 저장된 key가 지금 것과 다르면 없는 것으로 보므로 따로 지우는 effect가 필요 없다
  const [more, setMore] = useState<{ key: string; page: number; list: Project[] }>({ key: '', page: 1, list: [] });
  const extra = more.key === key ? more : { key, page: 1, list: [] as Project[] };
  // 다른 탭에서 돌아와 다시 읽을 때도 이어 받은 쪽을 버린다 (위 changed와 같은 이유)
  // useCallback: useRefreshOnFocus는 함수가 바뀔 때마다 감시를 다시 걸어 1초 묶음 타이머가 풀린다
  const reload = projects.reload;
  const refocus = useCallback(() => {
    setMore({ key: '', page: 1, list: [] });
    reload();
  }, [reload]);
  useRefreshOnFocus(refocus);
  // 보관·담당을 바꾸면 본문 목록과 사이드바·Wing을 같이 다시 읽는다
  // 이어 받은 쪽은 버리고 1쪽부터 다시: 1쪽만 다시 읽으면 2쪽 이후에 보관·삭제한 줄이 그대로 남거나,
  // 앞쪽이 줄어 다음 쪽 경계가 밀려 줄이 빠졌다 (#11-4)
  const changed = () => {
    setMore({ key: '', page: 1, list: [] });
    projects.reload();
    onListChanged();
  };
  // 방금 보관한 프로젝트: 줄이 말없이 사라지지 않게 '보관했어요 · 되돌리기'를 5초 띄운다.
  // 보관된 줄은 목록에서 빠져 그 줄의 ⋯ 메뉴도 사라지므로 상태는 여기(목록 쪽)에 둔다
  const [archived, setArchived] = useState<Project | null>(null);
  useEffect(() => {
    if (!archived) return;
    const t = setTimeout(() => setArchived(null), 5000);
    return () => clearTimeout(t);
  }, [archived]);
  const undoAct = useAction();
  const undo = (p: Project) =>
    undoAct.run(async () => {
      await api.post(`/projects/${p.id}/unarchive`);
      setArchived(null);
      changed();
    });
  const moreAct = useAction();
  const loadMore = () =>
    moreAct.run(async () => {
      const r = await api.list<Project>(`${path}&page=${extra.page + 1}`);
      setMore({ key, page: extra.page + 1, list: [...extra.list, ...r.data] });
    });

  return (
    <section className="stack-lg" aria-labelledby="projects-title">
      <PageHead level={1} eyebrow="Projects" id="projects-title" title="프로젝트" lead={ws.role === 'MEMBER' ? '내가 맡은 프로젝트만 보여요.' : `${ws.name}의 모든 프로젝트예요.`} />

      <div className="toolbar">
        <Tabs label="보기" items={VIEWS} value={view} onChange={(k) => setQuery('view', k === 'now' ? null : k)} idPrefix="view-tab" panelId="view-panel" />
        <div className="list-filters">
          <label className="search">
            <span className="visually-hidden">프로젝트 찾기</span>
            <input className="input" type="search" placeholder="이름이나 광고주로 찾기" value={text} onChange={(e) => setText(e.target.value)} />
          </label>
          {/* 담당·정렬은 찾기 칸 옆 작은 거르기 단추 하나에 접는다 (팀원 찾기와 같은 모양): 단추·드롭다운을 늘어놓으면 줄이 길고 눈이 흩어졌다.
              켜진 조건(내 담당 또는 기본이 아닌 정렬)이 있으면 단추를 칠하고 수를 붙인다 */}
          <Menu
            label="거르기·정렬"
            className={mine || sort !== SORTS[0].value ? 'icon-btn team-filter is-on' : 'icon-btn team-filter'}
            trigger={
              <>
                <Icon d={I.filter} />
                {(mine ? 1 : 0) + (sort !== SORTS[0].value ? 1 : 0) > 0 && <span className="filter-count">{(mine ? 1 : 0) + (sort !== SORTS[0].value ? 1 : 0)}</span>}
                <span className="visually-hidden">거르기·정렬</span>
              </>
            }
            items={[
              ...(ws.role !== 'MEMBER' ? [{ label: '내 담당만', icon: I.users, checked: mine, multi: true, onSelect: () => setQuery('mine', mine ? null : '1') }] : []),
              ...SORTS.map((o, i) => ({ label: o.label, checked: sort === o.value, divider: i === 0 && ws.role !== 'MEMBER', onSelect: () => setQuery('sort', o.value) })),
            ]}
          />
          {/* 새 프로젝트는 찾기·거르기 바로 옆: 제목 줄 끝에 따로 두면 탭 → 찾기 → 단추로 시선이 Z자로 움직였다 */}
          {canCreate && (
            <button type="button" className="btn" onClick={() => setCreating(true)}>
              <Icon d={I.plus} />
              새 프로젝트
            </button>
          )}
        </div>
      </div>

      {/* 알림 칸은 늘 붙어 있고 안의 내용만 바뀐다: 내용과 함께 새로 끼운 live 칸은 화면 읽기 프로그램이 자주 놓친다 */}
      <div role="status" aria-live="polite">
        {archived && (
          <p className="notice plist-undo">
            <span>«{archived.title}»을 보관했어요.</span>
            <button type="button" className="btn btn--quiet btn--small" disabled={undoAct.busy} aria-busy={undoAct.busy} onClick={() => void undo(archived)}>
              <Icon d={I.undo} />
              되돌리기
            </button>
          </p>
        )}
        {undoAct.error && <ErrorLine text={undoAct.error} />}
      </div>

      {/* 조건을 바꿔 다시 읽는 동안에는 이전 줄을 흐리게 두어, 결과가 아직 안 바뀐 것임을 알린다 */}
      <div
        role="tabpanel"
        id="view-panel"
        aria-labelledby={`view-tab-${view}`}
        aria-busy={projects.loading && !!projects.data}
        className={projects.loading && projects.data ? 'is-stale' : undefined}
      >
        <Loaded state={projects} rows={4}>
          {(r) => {
            // 이어 받는 사이 새 프로젝트가 생기면 쪽 경계가 밀려 같은 줄이 두 번 올 수 있어 id로 한 번만 둔다
            const seen = new Set(r.data.map((p) => p.id));
            const list = [...r.data, ...extra.list.filter((p) => !seen.has(p.id) && seen.add(p.id))];
            const total = r.meta?.total ?? list.length;
            // '진행 중'에도 BE는 끝난(CLOSED) 건을 같이 준다(status 거르기는 한 상태만 받는다). 끝난 건이 맨 위를 차지하고
            // 사이드바 '내 프로젝트' 수와도 어긋나므로 아래로 접는다. 보관하지 않고 끝낸 건을 찾을 곳이 없어지지 않게 빼지는 않는다
            const open = view === 'now' ? list.filter((p) => p.status !== 'CLOSED') : list;
            const closed = view === 'now' ? list.filter((p) => p.status === 'CLOSED') : [];
            const rowProps = { canManage: ws.role !== 'MEMBER', wid: ws.id, onChanged: changed, onArchived: setArchived };
            return list.length ? (
              <div className="stack">
                {open.length > 0 && <ProjectRows list={open} {...rowProps} />}
                {closed.length > 0 && (
                  <details className="disclosure" open={!open.length}>
                    <summary>끝난 프로젝트 ({closed.length})</summary>
                    <ProjectRows list={closed} {...rowProps} />
                  </details>
                )}
                {list.length < total && (
                  <div className="stack-sm">
                    <button type="button" className="btn btn--quiet" disabled={moreAct.busy} aria-busy={moreAct.busy} onClick={loadMore}>
                      <Icon d={I.chevronDown} />
                      더 보기 ({list.length}/{total})
                    </button>
                    {moreAct.error && <ErrorLine text={moreAct.error} />}
                  </div>
                )}
              </div>
            ) : q ? (
              <Empty title="찾는 프로젝트가 없어요" line={`'${q}'가 들어간 프로젝트가 없어요. 다른 검색어로 찾아보세요.`} />
            ) : mine ? (
              <Empty title="내가 맡은 프로젝트가 없어요" line="'내 담당'을 끄면 팀 전체 프로젝트가 보여요." />
            ) : view === 'archived' ? (
              <Empty title="보관한 프로젝트가 없어요" line="끝난 프로젝트를 보관하면 여기에 모여요." />
            ) : view === 'late' ? (
              <Empty title="마감이 지난 프로젝트가 없어요" line="진행 중인 프로젝트의 마감일을 확인해 보세요." />
            ) : (
              <Empty
                title="아직 프로젝트가 없어요"
                line={canCreate ? '프로젝트를 만들어 촬영 일정과 진행 상황을 관리해 보세요.' : '관리자가 프로젝트를 맡기면 여기에 보여요.'}
              >
                {canCreate && (
                  <button type="button" className="btn" onClick={() => setCreating(true)}>
                    <Icon d={I.plus} />
                    새 프로젝트
                  </button>
                )}
              </Empty>
            );
          }}
        </Loaded>
      </div>

      {creating && <CreateProject ws={ws} onClose={() => setCreating(false)} />}
    </section>
  );
}

/** 프로젝트 줄: 이름, 광고주, 지금 단계(여덟 칸 중 몇 번째), 마감 */
function ProjectRows({
  list,
  client,
  canManage = false,
  wid,
  onChanged,
  onArchived,
}: {
  list: Project[];
  client?: boolean;
  canManage?: boolean;
  wid?: string;
  onChanged?: () => void;
  onArchived?: (p: Project) => void;
}) {
  return (
    <ul className="rows project-rows" role="list" data-keylist>
      {list.map((p) => {
        const at = stepOf(p.status);
        const left = dueIn(p.dueDate);
        return (
          <li key={p.id} className="row-wrap">
            <Link to={`/projects/${p.id}`} className={`row tint-${tintOf(p.status)}`}>
              <span className="row__main">
                <span className="row__title">{p.title}</span>
                {/* 광고주로 받은 줄은 맡긴 제작팀 이름을 적는다 ("~의 프로젝트"로 내 작업실 것과 구분) */}
                <span className="row__sub">
                  {client ? (
                    <>
                      {p.workspace?.name}의 프로젝트
                    </>
                  ) : (
                    p.clientName
                  )}
                </span>
              </span>
              <span className="row__step">
                <span className="mini-track" aria-hidden="true">
                  {STEPS.map((s, i) => (
                    <i key={s.status} className={i < at ? 'is-past' : i === at ? 'is-now' : ''} />
                  ))}
                </span>
                <span className="plist-chips">
                  <span className="chip">
                    {at + 1}단계 {stepName(p.status)}
                  </span>
                  {/* 보관은 사람이 아니라 상태라 담당자 칸이 아닌 단계 칩 옆에 둔다 */}
                  {p.archivedAt ? (
                    <span className="plist-tag">보관됨</span>
                  ) : (
                    CLIENT_TURN.includes(p.status) &&
                    (client ? (
                      <span className="plist-tag plist-tag--mine">내 차례</span>
                    ) : (
                      <span className="plist-tag plist-tag--wait">광고주 답 기다림</span>
                    ))
                  )}
                </span>
              </span>
              <span className="row__due">
                <span>{day(p.dueDate)}</span>
                {/* 납품까지 끝난 건(DELIVERED·CLOSED)은 늦은 것이 아니다. BE의 overdue, Wing의 '마감 지남' 수와 같은 기준 */}
                {left && p.status !== 'CLOSED' && p.status !== 'DELIVERED' && <span className={left.endsWith('지남') ? 'is-late' : ''}>{left}</span>}
              </span>
              {/* 광고주 줄에는 담당 칸이 없다: 빈 칸이 폭을 차지하면 제목이 잘리고 단계 칩이 마감에 겹친다 (칸 폭은 app.css .client-zone .row) */}
              {!client && (
                <span className="row__people">
                  <Assignees list={p.assignees ?? []} />
                </span>
              )}
            </Link>
            {/* 링크 안에 단추를 둘 수 없어 줄 옆에 따로 둔다. 프로젝트 화면 머리의 ⋯와 같은 일을 목록에서 바로 */}
            <RowMenu p={p} client={client} canManage={canManage} wid={wid} onChanged={onChanged} onArchived={onArchived} />
          </li>
        );
      })}
    </ul>
  );
}

/**
 * 목록 줄의 담당자: 얼굴 겹침(최대 3) + '첫 이름 외 n명'. 이름을 쉼표로 다 이으면 줄이 넘치고, 사람 탭(Avatar)과 표시도 달라진다.
 * 목록 응답의 담당자에는 사진이 없어(Person) 첫 글자 얼굴로 그린다
 */
function Assignees({ list }: { list: { userId: string; name: string }[] }) {
  if (!list.length) return <>담당자 없음</>;
  return (
    <span className="plist-people">
      <span className="plist-faces">
        {list.slice(0, 3).map((a) => (
          <Avatar key={a.userId} name={a.name} size={24} person={a.userId} />
        ))}
      </span>
      {/* 글자를 span에 담아야 flex 안에서 줄어들며 '…'로 잘린다 (맨 글자는 줄지 않는 익명 칸이 되어 '외 n명'째 뚝 잘린다) */}
      <span className="plist-names">{list[0].name}</span>
      {/* '외 n명'은 따로 두어 줄지 않게: 이름만 '…'로 줄고 인원 수는 늘 보인다 */}
      {list.length > 1 && <span className="plist-more"> 외 {list.length - 1}명</span>}
    </span>
  );
}

/**
 * 목록 줄의 ⋯ 메뉴: 프로젝트를 열지 않고 자주 하는 일을 바로. 탭으로 가는 항목은 그 탭 주소로 연다.
 * 보관하기·보관 풀기는 관리자 이상(BE도 MANAGER)만, 광고주로 받은 줄에는 열기·링크 복사만 둔다
 */
function RowMenu({
  p,
  client,
  canManage,
  wid,
  onChanged,
  onArchived,
}: {
  p: Project;
  client?: boolean;
  canManage: boolean;
  wid?: string;
  onChanged?: () => void;
  onArchived?: (p: Project) => void;
}) {
  const act = useAction();
  // 담당 정하기·광고주 초대는 화면을 옮기지 않고 떠 있는 창에서 (보던 목록·위치를 잃지 않게)
  const [dialog, setDialog] = useState<'assign' | 'client' | null>(null);
  // 링크 복사 결과를 2초 보여 준다 (팀원 UID 복사와 같은 방식). 아무 표시가 없으면 됐는지 몰라 다시 누르게 된다
  const [ask, setAsk] = useState<ConfirmAsk | null>(null);
  const [copied, setCopied] = useState<'idle' | 'done' | 'failed'>('idle');
  useEffect(() => {
    if (copied === 'idle') return;
    const t = setTimeout(() => setCopied('idle'), 2000);
    return () => clearTimeout(t);
  }, [copied]);
  const copy = () =>
    // clipboard가 아예 없는 환경(TypeError)도 같은 실패로 다루려고 then 안에서 부른다
    void Promise.resolve()
      // 웹 주소로 복사: 데스크톱 앱의 location.origin(app://)은 남이 열 수 없다
      .then(() => copyText(`${webOrigin()}/projects/${p.id}`))
      .then(
        () => setCopied('done'),
        () => setCopied('failed'),
      );
  const items: MenuItem[] = client
    ? [
        { label: '열기', icon: I.forward, onSelect: () => go(`/projects/${p.id}`) },
        { label: '링크 복사', icon: I.link, onSelect: copy },
        // 광고주는 받은 프로젝트에서 스스로 나갈 수 있다 (머리글·홈 카드와 같은 확인 창)
        { label: '프로젝트 나가기', icon: I.logout, danger: true, divider: true, onSelect: () => setAsk(leaveAsk(p, () => onChanged?.())) },
      ]
    : [
        { label: '열기', icon: I.forward, onSelect: () => go(`/projects/${p.id}`) },
        ...(canManage && wid ? [{ label: '담당 정하기', icon: I.users, onSelect: () => setDialog('assign') }] : []),
        { label: '광고주 초대', icon: I.mail, onSelect: () => setDialog('client') },
        { label: '링크 복사', icon: I.link, onSelect: copy },
        ...(canManage
          ? [
              p.archivedAt
                ? { label: '보관 풀기', icon: I.undo, disabled: act.busy, onSelect: () => void act.run(() => api.post(`/projects/${p.id}/unarchive`).then(onChanged)) }
                : {
                    label: '보관하기',
                    icon: I.archive,
                    disabled: act.busy,
                    onSelect: () =>
                      void act.run(() =>
                        api.post(`/projects/${p.id}/archive`).then(() => {
                          onArchived?.(p);
                          onChanged?.();
                        }),
                      ),
                  },
              { label: '삭제', icon: I.trash, onSelect: () => setAsk(deleteAsk(p, () => onChanged?.())) },
            ]
          : []),
      ];
  return (
    <div className="row-menu">
      <Menu label={`${p.title} 메뉴`} items={items} />
      {act.error && <ErrorLine text={act.error} />}
      <span role="status" className={copied === 'failed' ? 'row-menu__note is-failed' : 'row-menu__note'}>
        {copied === 'done' ? '링크를 복사했어요' : copied === 'failed' ? '복사하지 못했어요' : ''}
      </span>
      <ConfirmDialog ask={ask} onClose={() => setAsk(null)} />
      {dialog && <PeopleDialog pid={p.id} wid={wid} mode={dialog} title={`${p.title} · ${dialog === 'assign' ? '담당 정하기' : '광고주 초대'}`} onClose={() => setDialog(null)} onDone={onChanged} />}
    </div>
  );
}


