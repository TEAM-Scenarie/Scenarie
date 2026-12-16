import { Suspense, lazy, useEffect, useRef, useState } from "react";
import { listsChanged } from "../../core/realtime";
import {
  ApiError,
  api,
  type Me,
  type Project,
  type Status,
} from "../../core/api";
import { ROLE, STEPS, day, dueIn, stepName, stepOf, tintOf } from "../../core/labels";
import { Link, setQueries, setQuery, useLocation } from "../../core/router";
import {
  ConfirmButton,
  Empty,
  ErrorLine,
  I,
  Icon,
  Loaded,
  Tabs,
  useAction,
  useLoad,
} from "../../core/ui";
import { projectTabs } from "./projectTabs";
import { useShortcut } from "../../shell/Shortcuts";
import { movedTab } from "./settingsNav";
import Brief from "./tabs/Brief";
// 브리프 말고 다른 탭은 열 때 받는다 (#2 — 한 번에 하나만 보이는데 시안 42KB·납품 40KB 등 모든 탭을 처음에 받았다).
// 받아 두는 함수는 탭에 마우스를 올릴 때(아래 preloadTab)와 lazy가 같은 조각을 쓴다
const TAB_LOADERS = {
  files: () => import("./tabs/Files"),
  drafts: () => import("./tabs/Drafts"),
  deliveries: () => import("./tabs/Deliveries"),
  // 기록·견적서·사람·정보·알림·공유 링크·위험 구역은 설정 탭 한 조각 (tabs/Settings.tsx)
  settings: () => import("./tabs/Settings"),
} as const;
const Files = lazy(TAB_LOADERS.files);
const Drafts = lazy(TAB_LOADERS.drafts);
const Deliveries = lazy(TAB_LOADERS.deliveries);
const Settings = lazy(TAB_LOADERS.settings);
/** 탭 단추에 마우스·포커스가 오면 그 탭 조각을 미리 받는다 (누를 때 기다림을 없앤다) */
export const preloadTab = (key: string) => void (TAB_LOADERS as Record<string, (() => Promise<unknown>) | undefined>)[key]?.().catch(() => undefined);
import { useRefreshOnFocus } from "../../core/useRefreshOnFocus";
import { markClientSeen } from "../home/StartChecklist";

export type Ctx = {
  project: Project;
  me: Me;
  isClient: boolean;
  canWrite: boolean; // 수정·상태 변경 (보관·종료면 막힘)
  canManage: boolean; // 워크스페이스 MANAGER 이상
  reload: () => void;
};

/**
 * 프로젝트 A에서 B로 옮기면(사이드바·빠른 이동) 같은 컴포넌트가 다시 쓰여, B를 받는 동안 A의 제목·단계 단추·오류 문장이 B 주소에 남는다.
 * id를 key로 주어 프로젝트가 바뀌면 상태를 모두 버리고 뼈대부터 다시 그린다 (Slack·Discord의 채널 바꾸기와 같다)
 */
export default function ProjectPage({ id, me }: { id: string; me: Me }) {
  return <ProjectLoader key={id} id={id} me={me} />;
}

function ProjectLoader({ id, me }: { id: string; me: Me }) {
  // 없거나(지움·주소 잘못) 볼 수 없는(담당에서 빠짐) 프로젝트는 다시 불러와도 같으므로 null로 받아 빠져나갈 길을 보여 준다.
  // 그 밖의 오류(연결 끊김 등)만 Loaded의 '다시 불러오기'로 둔다
  // 처음 열 때만 미리 받는다: 다시 읽기(저장 뒤·포커스)에서도 보내면, 저장 직후 브리프를 다시 읽을 때 저장 전 응답을 받아 쓸 수 있다
  const prefetched = useRef<string | null>(null);
  const state = useLoad(
    () => {
      // 브리프 탭은 늘 붙어 있어 프로젝트가 오자마자 브리프·참여자·지난 버전을 부른다. 주소에 id가 있으니 프로젝트를 기다리지 않고 같이 보내 둔다
      // (#1 — 예전엔 프로젝트 → 브리프 → 버전 순서로 왕복 3번을 차례로 기다렸다). 쓰지 않으면 10초 뒤 버려진다 (api.prefetch)
      if (prefetched.current !== id) {
        prefetched.current = id;
        // 네 주소를 한 요청(GET /projects/:id/overview)으로 받아 나눠 넣는다 (#13 — 예전엔 같은 때 네 요청을 따로 보냈다)
        api.prefetchSplit(`/projects/${id}/overview`, {
          project: `/projects/${id}`,
          brief: `/projects/${id}/brief`,
          members: `/projects/${id}/members`,
          briefVersions: `/projects/${id}/brief/versions`,
        });
      }
      return api
        .get<Project>(`/projects/${id}`)
        .catch((e) =>
          e instanceof ApiError && (e.status === 404 || e.status === 403)
            ? null
            : Promise.reject(e),
        );
    },
    [id],
  );
  useRefreshOnFocus(state.reload, { projectId: id });
  // 이미 그린 뒤 다시 읽다 실패하면(돌아왔을 때 잠깐 연결이 끊김 등) 화면을 오류로 바꾸지 않고 보던 내용을 둔다.
  // 오류로 바꾸면 탭 내용이 내려가 쓰던 브리프가 사라진다
  const shown =
    state.data !== undefined ? { ...state, error: undefined } : state;
  return (
    <Loaded state={shown} rows={5}>
      {(p) =>
        p ? (
          <ProjectView project={p} me={me} reload={state.reload} />
        ) : (
          <div className="container">
            <Empty
              title="이 프로젝트를 볼 수 없어요"
              line="지웠거나, 담당에서 빠졌거나, 주소가 잘못됐을 수 있어요."
            >
              <Link to="/projects" className="btn btn--quiet">
                <Icon d={I.back} />
                프로젝트 목록으로
              </Link>
            </Empty>
          </div>
        )
      }
    </Loaded>
  );
}

function ProjectView({
  project,
  me,
  reload,
}: {
  project: Project;
  me: Me;
  reload: () => void;
}) {
  const { query } = useLocation();
  const access = project.myAccess!;
  const isClient =
    access.workspaceRole === null && access.projectRole === "CLIENT";
  // 홈 시작 안내의 '광고주로 받은 프로젝트 열어 보기'는 어디로 열든 열었으면 끝이다
  useEffect(() => {
    if (isClient) markClientSeen(me.id);
  }, [isClient, me.id]);
  const readOnly = !!project.archivedAt || project.status === "CLOSED";
  const ctx: Ctx = {
    project,
    me,
    isClient,
    canWrite: access.canEdit && !readOnly,
    canManage:
      access.workspaceRole === "OWNER" || access.workspaceRole === "MANAGER",
    reload,
  };

  const tabs = projectTabs(project.status);
  // 키보드: 1~5·Alt+1~5로 탭, e로 브리프 고치기 (core/shortcuts.ts). 잠긴 탭은 단추처럼 열지 않는다
  const pickTab = (i: number) => {
    const t = tabs[i];
    // 다른 탭의 칸(section) 표시는 지운다: 설정 탭의 ?section=이 브리프 탭 주소에 남지 않게
    if (t && !t.locked) setQueries({ tab: t.key, section: null });
  };
  useShortcut("tab.1", () => pickTab(0));
  useShortcut("tab.2", () => pickTab(1));
  useShortcut("tab.3", () => pickTab(2));
  useShortcut("tab.4", () => pickTab(3));
  useShortcut("tab.5", () => pickTab(4));
  useShortcut("brief.edit", () => {
    // 고칠 수 있는 사람에게만 (브리프 화면의 '고치기' 단추와 같은 조건)
    if (!ctx.canWrite) return;
    setQueries({ tab: "brief", edit: "1" });
  });
  // 옛 탭 주소(?tab=quote·people·activity: 메일·북마크·예전 알림)는 설정 탭의 그 칸으로 옮긴다 (뒤로 가기에 안 쌓이게 주소만 바꾼다)
  const moved = movedTab(query.get("tab"));
  useEffect(() => {
    if (moved) setQueries(moved);
  }, [moved?.section]); // eslint-disable-line react-hooks/exhaustive-deps -- 옮길 칸이 바뀔 때만
  // 메일 링크(?draft=…, ?delivery=…)로 들어오면 그 탭을 연다
  const asked =
    query.get("tab") ??
    (query.get("draft")
      ? "drafts"
      : query.get("delivery")
        ? "deliveries"
        : "brief");
  // 없는 탭 이름이면 브리프로: 고른 탭이 하나는 있어야 Tab 키로 탭 줄에 들어올 수 있다.
  // 잠긴 탭(예: 메일 링크로 온 납품)은 브리프로 몰래 바꾸지 않고 그 탭에 '몇 단계부터 열려요' 안내를 보인다:
  // 예전엔 아무 말 없이 브리프가 떠서 링크가 고장 난 줄 알았고, 사이드바의 지금 탭 표시도 사라졌다
  const askedTab = tabs.find((t) => t.key === asked);
  const tab = askedTab ? asked : "brief";
  const lockedNote = askedTab?.locked;
  // 단계가 바뀌면(브리프 확정 → 시안, 시안 승인 뒤 촬영·제작 → 납품 …) 다음에 할 일이 있는 탭으로 바로 옮긴다.
  // 끝낸 탭에 그대로 남아 '이제 어디로 가지?' 하고 찾지 않게. 처음 열 때는 옮기지 않는다(주소의 탭·메일 링크를 존중).
  // 무언가 입력하는 중이거나 보내지 않은 글이 남아 있으면 옮기지 않는다: 다른 사람이 단계를 바꿔 실시간으로 들어와도 쓰던 글이 사라지지 않게
  // 지금 단계의 일이 있는 탭은 열고 1.5초 뒤 미리 받아 둔다 (단계 상자의 '할 일' 단추가 그 탭을 연다)
  useEffect(() => {
    const t = setTimeout(() => preloadTab(NEXT_TAB[project.status] ?? ""), 1500);
    return () => clearTimeout(t);
  }, [project.status]);
  const lastStatus = useRef(project.status);
  useEffect(() => {
    if (lastStatus.current === project.status) return;
    lastStatus.current = project.status;
    const next = NEXT_TAB[project.status];
    const active = document.activeElement?.matches("input, textarea, select, [contenteditable]");
    // 포커스가 빠져도(사진 크게 보기 등) 보이는 탭에 쓰다 만 글이 있으면 옮기지 않는다. 브리프는 숨겨 둘 뿐 남아 있어 빼도 된다.
    // 화면에 그려진 칸만 센다(getClientRects): 숨겨 둔 브리프의 채운 칸이나 닫힌 창의 미리 채운 칸까지 세면 늘 옮기지 못한다
    const dirty =
      tab !== "brief" &&
      [...document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(
        "#tab-panel textarea, #tab-panel input:not([type=checkbox]):not([type=radio]):not([type=file]):not([type=hidden])",
      )].some((el) => el.getClientRects().length > 0 && el.value.trim() !== "");
    // 파일 칸이 막혀 있으면 올리는 중이다(자료·납품 탭은 act.busy일 때만 막는다): 이때 탭을 옮기면 진행·중간 실패 안내가 사라진다
    const typing = active || dirty || !!document.querySelector("#tab-panel input[type=file]:disabled");
    if (next && next !== tab && !typing && tabs.some((t) => t.key === next && !t.locked)) setQuery("tab", next);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- 단계가 바뀐 순간에만 본다 (tabs는 매 렌더 새 배열, 그때의 tab·tabs 값을 쓰면 된다)
  }, [project.status]);
  const moves = useMoves(ctx);
  // 탭에서 부르는 ctx.reload(회차를 보내거나 답한 뒤 등)는 단계 상자의 회차도 같이 다시 읽는다.
  // 회차는 이제 프로젝트 객체가 아니라 id·단계에만 묶여 있어, 프로젝트만 다시 읽으면 '할 일' 단추가 낡은 회차에 머문다.
  // 납품 탭은 자기 목록과 ctx.reload를 한꺼번에 부르므로 같은 주소 요청이 api.ts에서 하나로 합쳐진다
  // eslint-disable-next-line react-hooks/immutability -- 탭이 부르는 ctx.reload가 단계 상자의 회차도 함께 다시 읽게 덮어쓴다 (위 주석)
  ctx.reload = () => {
    reload();
    moves.reloadRounds();
  };
  // 납품까지 끝난 건(DELIVERED·CLOSED)은 늦은 것이 아니라 날짜만 둔다. BE의 overdue, 목록의 '지남'과 같은 기준
  // 보관한 건도 멈춘 일이라 '40일 지남'을 빨갛게 재촉하지 않는다
  const left =
    project.dueDate &&
    !project.archivedAt &&
    project.status !== "CLOSED" &&
    project.status !== "DELIVERED"
      ? dueIn(project.dueDate)
      : null;

  // 위에 붙은 탭 줄 위 띠에 작은 제목을 띄울 때: 단계 상자가 그 띠 위로 다 올라가 가려졌을 때만 띄운다.
  // 그 전에 띄우면 작은 제목이 단계 상자 아래쪽을 덮는다. 띠는 탭 줄 위 빈칸(--strip)이라 제목이 나타나도 아래 내용이 밀리지 않는다
  const bar = useRef<HTMLDivElement>(null);
  const [stuck, setStuck] = useState(false);
  useEffect(() => {
    const journey = document.getElementById("journey");
    if (!bar.current || !journey) return;
    // 탭 줄이 붙는 높이(좁은 화면 막대 + 띠)는 화면 폭·데스크톱 앱마다 달라 CSS가 정한 값을 그대로 읽는다
    const top = parseFloat(getComputedStyle(bar.current).top) || 0;
    const io = new IntersectionObserver(
      ([e]) =>
        setStuck(!e.isIntersecting && e.boundingClientRect.bottom <= top),
      { rootMargin: `-${top}px 0px 0px 0px` },
    );
    io.observe(journey);
    return () => io.disconnect();
  }, []);

  return (
    <div className={isClient ? "proj client-view" : "proj"}>
      <div className="container proj__body">
        <nav aria-label="위치" className="crumbs">
          {/* 광고주 칸은 팀 목록 아래 멀리 있어, 작업실도 있는 사람이 '광고주로 받은 프로젝트'를 누르고 팀 목록 맨 위에 떨어지지 않게
              그 칸으로 바로 내린다 (ProjectList가 #client-zone을 보고 스크롤한다) */}
          <Link to={isClient ? "/projects#client-zone" : "/projects"}>
            {isClient ? "광고주로 받은 프로젝트" : "프로젝트"}
          </Link>
          <span aria-hidden="true">/</span>
          <span aria-current="page">{project.title}</span>
        </nav>

        {isClient && (
          // 내 작업실이 따로 있어도 사이드바 'Workspace'와 헷갈리지 않게: 이 화면은 광고주 권한이고 어느 팀 것인지 맨 위에 한 줄로
          <p className="client-flag">
            <Icon d={I.camera} />
            광고주로 보는 중 · {project.workspace?.name}
          </p>
        )}
        {/* 머리는 한 줄 제목 + 작은 정보 줄: 휴대폰 첫 화면에서 제목·마감이 단계 상자와 탭을 밀어내지 않게 큰 제목·긴 문장을 뺐다.
            긴 제목은 말줄임하고 전체는 title 말풍선과 위 위치 줄(crumbs)에 남는다 */}
        <header className="project-head">
          <div className="project-head__main">
            <h1 className="project-head__title" title={project.title}>
              {project.title}
            </h1>
            <p className="project-head__meta">
              <span>
                {/* 광고주에게는 맡긴 제작팀(사진기), 팀에게는 광고주(깃발) */}
                <Icon d={isClient ? I.camera : I.flag} />
                {isClient ? project.workspace?.name : project.clientName}
              </span>
              {/* 팀에게는 이 프로젝트가 든 작업실(디스코드의 서버처럼)과 거기서 내 역할을 보여 준다.
                  여러 작업실을 오갈 때 지금 어느 작업실 일인지, 무엇까지 할 수 있는지 머리에서 바로 알게 한다 */}
              {!isClient && project.workspace?.name && (
                <span>
                  <Icon d={I.home} />
                  {project.workspace.name}
                </span>
              )}
              <span className="chip chip--small">
                {ROLE[access.workspaceRole ?? (access.projectRole === "CLIENT" ? "CLIENT" : "ASSIGNEE")]}
              </span>
              {project.dueDate && (
                <span
                  className={left?.endsWith("지남") ? "is-late" : undefined}
                >
                  <Icon d={I.calendar} />
                  {day(project.dueDate)}
                  {left && ` · ${left}`}
                </span>
              )}
              <span
                className={`chip chip--small tint-${tintOf(project.status)}`}
              >
                {stepName(project.status)}
              </span>
            </p>
          </div>
          {/* 보관·삭제·나가기는 머리글 ⋯ 메뉴 대신 설정 탭 > 위험 구역 한 곳에서 한다 (tabs/Settings.tsx) */}
        </header>

        {/* 보관을 풀 수 있는 사람(관리자)에게만 '풀어 주세요'와 단추를 준다. 팀원·광고주에게 할 수 없는 일을 시키지 않는다 */}
        {project.archivedAt && (
          <div className="notice proj-notice" role="status">
            <p>
              {isClient
                ? "제작팀이 보관한 프로젝트예요."
                : ctx.canManage
                  ? "보관한 프로젝트예요. 보기만 할 수 있어요."
                  : "보관한 프로젝트예요. 보기만 할 수 있어요. 관리자가 보관을 해제하면 다시 쓸 수 있어요."}
            </p>
            {ctx.canManage && !isClient && (
              <UnarchiveButton project={project} reload={reload} />
            )}
          </div>
        )}

        <Journey ctx={ctx} moves={moves} />

        {/* 탭 줄은 스크롤해도 화면 맨 위(좁은 화면은 얇은 막대 아래)에 붙는다: 긴 브리프·자료 목록 끝에서도 다른 탭으로 바로 간다.
            작은 제목은 화면 읽기에 h1과 겹치므로 숨긴다 (보이는 사람에게 '어느 프로젝트인지'만 알린다) */}
        <div ref={bar} className={stuck ? "proj-bar is-stuck" : "proj-bar"}>
          <p className="proj-bar__title" aria-hidden="true">
            {project.title}
          </p>
          {/* 탭 단추에 마우스·포커스가 오면 그 탭 조각을 미리 받는다 (Tabs의 단추 id = tab-<key>) */}
          <div
            onPointerOver={(e) => preloadTab((e.target as HTMLElement).closest("[id^='tab-']")?.id.slice(4) ?? "")}
            onFocus={(e) => preloadTab((e.target as HTMLElement).id.slice(4))}
          >
            <Tabs
              label="프로젝트 내용"
              items={tabs}
              value={tab}
              onChange={(k) => setQuery("tab", k)}
            />
          </div>
        </div>
        <section
          id="tab-panel"
          role="tabpanel"
          aria-labelledby={`tab-${tab}`}
          className="tab-panel"
        >
          {/* 브리프만은 다른 탭에 가 있는 동안에도 숨겨 둔 채 살려 둔다: 고치던 브리프를 두고 '자료' 탭에서 사진을 보고 돌아와도
              쓰던 내용이 그대로 있다 (Slack·Discord가 채널을 옮겨도 쓰던 초안을 지키는 것과 같다). 처음 들어올 때 한 번 더 읽는 값은 작다 */}
          <div hidden={tab !== "brief"}>
            <Brief ctx={ctx} />
          </div>
          {/* 탭 조각을 받는 동안은 탭 내용과 같은 자리 뼈대(Loaded의 .skeleton)를 보인다 */}
          <Suspense
            fallback={
              <div className="skeleton" aria-busy="true" aria-label="불러오는 중">
                <span />
                <span />
                <span />
              </div>
            }
          >
            {lockedNote && (
              <div className="empty">
                <Icon d={I.lock} />
                <h3>{lockedNote}</h3>
                <p>지금 단계의 일을 마치면 이 탭이 열려요.</p>
              </div>
            )}
            {!lockedNote && tab === "files" && <Files ctx={ctx} />}
            {!lockedNote && tab === "drafts" && <Drafts ctx={ctx} />}
            {!lockedNote && tab === "deliveries" && <Deliveries ctx={ctx} />}
            {!lockedNote && tab === "settings" && <Settings ctx={ctx} />}
          </Suspense>
        </section>
        {/* 휴대폰: 단계 이동 단추는 화면 아래 막대로 (엄지가 닿는 곳). 넓은 화면에서는 CSS가 숨기고 단계 상자 안 단추를 쓴다.
            본문 맨 끝 형제로 두어야 sticky가 본문 전체를 따라 내려온다 (단계 상자 안에 두면 상자가 지나가면 같이 사라진다) */}
        {moves.any && (
          <div className="dock" role="group" aria-label="단계 이동">
            <StepButtons moves={moves} dock />
            {/* 휴대폰에서는 단계 상자가 화면 위로 지나가 있을 수 있어 실패 문장을 누른 자리 옆에 둔다.
                단계 상자 안 같은 문장은 CSS가 휴대폰에서 숨겨(display:none) 화면 읽기가 두 번 알리지 않는다 */}
            {moves.act.error && <ErrorLine text={moves.act.error} />}
          </div>
        )}
      </div>
    </div>
  );
}

/** 자동으로만 넘어가는 단계 (시안 검토 요청 → REVIEW, 납품 보내기 → DELIVERED). 수동 단추를 그리지 않는다 */
const AUTO_ONLY: Status[] = ["REVIEW", "DELIVERED"];

/** 단계마다 팀이 할 일이 있는 탭. '지금 할 일' 옆 주 단추가 이 탭을 연다 (탭 잠금과 같은 단계라 열 때 잠겨 있지 않다) */
const STEP_TAB: Partial<
  Record<Status, { tab: string; label: string; icon: string }>
> = {
  BRIEFING: { tab: "brief", label: "브리프 쓰기", icon: I.edit },
  DRAFTING: { tab: "drafts", label: "시안 만들기", icon: I.sparkles },
  PRODUCTION: { tab: "deliveries", label: "납품 올리기", icon: I.upload },
};

/** 단계가 바뀐 순간 옮겨 갈 탭 (팀·광고주 공통: 그 단계의 일이 있는 곳). 승인·끝은 머무른다 */
const NEXT_TAB: Partial<Record<Status, string>> = {
  BRIEFING: "brief",
  DRAFTING: "drafts",
  REVIEW: "drafts",
  PRODUCTION: "deliveries",
  DELIVERED: "deliveries",
};

type DStatus = "PREPARING" | "SENT" | "ACCEPTED" | "REVISION_REQUESTED";

/** 납품 단계의 할 일은 단계만으로 알 수 없다: 마지막 회차가 보냄·받음·고침 요청 중 어디인지에 따라 갈린다.
 *  없으면(회차를 아직 못 읽음) undefined라 STEPS의 일반 문장을 쓴다 */
const DELIVERED_TODO: Record<DStatus, { team: string; client: string }> = {
  PREPARING: {
    team: "다음 회차를 준비하고 있어요. 파일을 올려 광고주에게 보내 주세요.",
    client: "제작팀이 다음 결과물을 준비하고 있어요.",
  },
  SENT: {
    team: "광고주에게 보냈어요. 답을 기다려요.",
    client: "결과물을 보고 받을지 고칠지 알려 주세요.",
  },
  REVISION_REQUESTED: {
    team: "광고주가 수정을 요청했어요. 다음 회차를 만들어 주세요.",
    client: "제작팀이 다음 결과물을 준비하고 있어요.",
  },
  ACCEPTED: {
    team: "광고주가 결과물을 받았어요. 프로젝트를 끝내도 돼요.",
    client: "결과물을 받았어요.",
  },
};

/**
 * 단계 이동에 필요한 것 한 묶음. 단추가 두 곳(넓은 화면: 단계 상자 안, 휴대폰: 화면 아래 막대)에 그려지므로
 * 진행 중·오류 상태(act)를 하나로 모아, 어느 쪽에서 눌러도 같은 '보내는 중'과 같은 오류 줄을 본다
 */
function useMoves(ctx: Ctx) {
  const { project, isClient, canWrite } = ctx;
  const at = stepOf(project.status);
  const act = useAction();
  const show = canWrite && !isClient;
  // 광고주 검토(REVIEW)와 납품(DELIVERED)은 시안 '검토 요청'과 납품 '보내기'가 자동으로 넘기는 단계라 수동 단추를 두지 않는다.
  // 손으로 넘기면 시안 없이 광고주에게 '승인해 주세요'가, 결과물 없이 '받아 보세요'가 뜬다. 대신 아래 '할 일' 단추로 그 탭을 연다
  const next = (project.nextStatuses ?? []).filter(
    (s) => stepOf(s) > at && !AUTO_ONLY.includes(s),
  );
  const back = (project.nextStatuses ?? []).filter((s) => stepOf(s) < at);
  // 납품 단계면 마지막 회차(버린 회차 제외)를 읽어 할 일을 정한다. id·단계만 의존값으로 둔다:
  // project 객체 통째로 두면 프로젝트를 다시 읽을 때마다(탭으로 돌아옴·다른 탭의 저장) 프로젝트가 온 뒤에 회차를 또 따로 읽어,
  // 같은 때 나간 납품 탭의 목록 요청과 합쳐지지 못하고 두 번 나간다. 대신 ctx.reload(ProjectView)와 아래 포커스·실시간 다시 읽기가 함께 부른다
  const rounds = useLoad(
    () =>
      project.status === "DELIVERED"
        ? api.get<{ round: number; status: DStatus | "DISCARDED" }[]>(
            `/projects/${project.id}/deliveries`,
          )
        : Promise.resolve([]),
    [project.id, project.status],
  );
  useRefreshOnFocus(rounds.reload, { projectId: project.id });
  const last = (rounds.data ?? [])
    .filter((d) => d.status !== "DISCARDED")
    .sort((a, b) => b.round - a.round)[0]?.status as DStatus | undefined;
  const delivered =
    project.status === "DELIVERED" && last ? DELIVERED_TODO[last] : undefined;
  // 고침 요청이면 '다음 회차', 준비 중이면 '납품 올리기'가 주 단추다. 보낸 뒤(답 기다림)·받은 뒤에는 할 일 단추가 없다
  const todo = !show
    ? undefined
    : project.status !== "DELIVERED"
      ? STEP_TAB[project.status]
      : last === "REVISION_REQUESTED"
        ? { tab: "deliveries", label: "다음 회차", icon: I.plus }
        : last === "PREPARING"
          ? STEP_TAB.PRODUCTION
          : undefined;
  // '프로젝트 끝내기'는 광고주가 받은 뒤(자동 확정·팀 닫기 포함 = ACCEPTED)에만 채운 주 단추로 둔다.
  // 답을 기다리거나 고침 요청 중에 금색 '끝내기'만 보이면 끝낼 때로 오해한다: 그때는 흐린 단추로 두고 휴대폰 아래 막대에서는 뺀다
  const quietClose = project.status === "DELIVERED" && last !== "ACCEPTED";
  const dockNext = quietClose ? next.filter((s) => s !== "CLOSED") : next;
  // 실패해도 다시 읽는다: 그사이 광고주가 시안을 골라 APPROVED로 넘어갔으면 409가 나는데,
  // 다시 읽지 않으면 낡은 단계와 단추가 남아 같은 단추를 눌러도 계속 실패한다 (API 문서: allowed로 단추를 다시 그린다)
  const move = (status: Status) =>
    act.run(async () => {
      try {
        await api.post(`/projects/${project.id}/status`, { status });
      } finally {
        ctx.reload();
        // 사이드바·날개의 단계 표시도 같이 맞춘다 (#5 — 예전엔 예전 단계가 그대로 남았다)
        listsChanged();
      }
    });
  // any: 휴대폰 아래 막대를 그릴지. 누를 단추가 하나도 없으면 빈 막대가 화면 아래를 가리기만 한다
  return {
    act,
    show,
    next,
    back,
    todo,
    move,
    delivered,
    quietClose,
    dockNext,
    any: show && (!!todo || dockNext.length + back.length > 0),
    reloadRounds: rounds.reload,
  };
}
type Moves = ReturnType<typeof useMoves>;

/**
 * 이 앱의 얼굴: 여덟 칸 막대 위에서 지금 어디에 있고, 다음에 무엇을 누르면 되는지.
 * 넓은 화면: 위에 [얇은 8칸 막대 + 단계 이름], 아래에 [지금 할 일] [단추]인 낮은 상자.
 * 휴대폰: '4/8 · 광고주 검토' + 막대 + 할 일 한 줄. 여덟 이름은 '단계 보기'로 펼친다 (단추는 화면 아래 막대 .dock)
 */
function Journey({ ctx, moves }: { ctx: Ctx; moves: Moves }) {
  const { project, isClient } = ctx;
  const at = stepOf(project.status);
  const step = STEPS[at];
  // 휴대폰에서 단계 이름 펼침. details 대신 단추 + 같은 목록 한 벌을 쓴다: 막대와 이름 목록을 따로 그리면
  // 화면 읽기가 같은 여덟 단계를 두 번 읽는다. 넓은 화면에서는 단추가 숨고 이름이 늘 보인다
  const [open, setOpen] = useState(false);

  return (
    <section
      id="journey"
      className={`journey stock tint-${tintOf(project.status)}`}
      aria-labelledby="journey-title"
    >
      <h2 id="journey-title" className="visually-hidden">
        진행 단계
      </h2>
      <div className="journey__head">
        <p className="journey__where">
          <b>
            {at + 1}/{STEPS.length}
          </b>{" "}
          · {step.name}
        </p>
        <button
          type="button"
          className="text-btn journey__more"
          aria-expanded={open}
          aria-controls="journey-steps"
          onClick={() => setOpen(!open)}
        >
          {open ? "단계 접기" : "단계 보기"}
          <Icon d={I.chevronDown} />
        </button>
      </div>
      {/* list-style을 지운 ol은 Safari가 목록으로 읽지 않아 role="list"를 다시 단다.
          칸마다 '3단계 시안 만들기, 지금'처럼 한 문장으로 읽히게 aria-label을 주고, 그림·글자는 겹쳐 읽지 않게 숨긴다 */}
      <ol
        id="journey-steps"
        role="list"
        className={open ? "track is-open" : "track"}
      >
        {STEPS.map((s, i) => (
          <li
            key={s.status}
            className={i < at ? "is-past" : i === at ? "is-now" : undefined}
            aria-current={i === at ? "step" : undefined}
            aria-label={`${i + 1}단계 ${s.name}, ${i < at ? "지남" : i === at ? "지금" : "남음"}`}
          >
            <span className="track__bar" aria-hidden="true" />
            <span className="track__name" aria-hidden="true">
              {s.name}
            </span>
          </li>
        ))}
      </ol>
      {/* 보관 중에는 할 수 있는 일이 없다: '적어 주세요' 같은 할 일 대신 위 보관 안내 상자가 사정을 알린다 */}
      {!project.archivedAt && (
        <div className="now">
          <p className="now__label">지금 할 일</p>
          <p className="now__text">
            {isClient
              ? (moves.delivered?.client ?? step.clientTodo)
              : (moves.delivered?.team ?? step.todo)}
          </p>
        </div>
      )}
      {moves.show && (
        <div className="now__actions">
          <StepButtons moves={moves} />
        </div>
      )}
      {/* 오류는 늘 남아 있는 이 상자에 둔다: 아래 막대에서 누른 실패도 여기서 읽힌다 (role="alert"라 화면 읽기는 바로 알린다) */}
      {moves.act.error && <ErrorLine text={moves.act.error} />}
    </section>
  );
}

/** 할 일 · 돌아가기 · 넘어가기 단추. 단계 상자 안과 휴대폰 아래 막대가 같은 것을 그린다 (dock = 아래 막대: 흐린 '끝내기'는 뺀다) */
function StepButtons({ moves, dock = false }: { moves: Moves; dock?: boolean }) {
  const { act, todo, back, move, quietClose } = moves;
  const next = dock ? moves.dockNext : moves.next;
  return (
    <>
      {/* 이 단계의 실제 일(브리프 쓰기·시안 만들기·납품 올리기)이 있으면 그것이 주 단추다. 안내 문장만 두면 탭을 찾아 헤맨다 */}
      {todo && (
        // 탭만 바꾸면, 이미 그 탭(기본인 브리프)일 때 아무 일도 안 일어나고 편집 칸은 화면 아래에 그대로 있다.
        // 그래서 늘 탭 칸까지 내려 '눌렀더니 할 일이 보인다'가 되게 한다 (칸은 탭과 상관없이 같은 자리에 있다).
        // 위에 붙은 탭 줄에 가리지 않게 칸의 scroll-margin-top이 그만큼 띄운다 (app.css .tab-panel)
        <button
          type="button"
          className="btn"
          onClick={() => {
            setQuery("tab", todo.tab);
            // 브리프가 이미 있으면 브리프 탭은 보기 화면이고 편집 단추는 휴대폰에서 본문 아래에 있다. '쓰기'를 눌렀으면 바로 편집 칸을 연다
            // (이 화면은 브리프 유무를 모르므로 라벨은 그대로 두고, Brief.tsx가 ?edit=1을 보고 편집을 연 뒤 지운다)
            if (todo.tab === "brief") setQuery("edit", "1");
            document
              .getElementById("tab-panel")
              ?.scrollIntoView({ block: "start" });
          }}
        >
          <Icon d={todo.icon} />
          {todo.label}
        </button>
      )}
      {back.map((s) => (
        <button
          key={s}
          type="button"
          className="btn btn--quiet"
          disabled={act.busy}
          aria-busy={act.busy}
          onClick={() => move(s)}
        >
          <Icon d={I.back} />
          {stepName(s)}로 돌아가기
        </button>
      ))}
      {next.map((s) => (
        // BE 전이표에서 뒤로 가는 길은 검토→시안 만들기 하나뿐이라, 여기 남은 앞 단계 이동은 모두 되돌릴 수 없다.
        // '다음 단계'를 이어 누르다 실수로 넘기지 않게 모두 한 번 더 묻는다. 특히 승인은 광고주가 고르지 않은 시안을 합의로 남긴다.
        // 할 일 단추가 있으면 그것이 주 단추이고, 없으면 넘어가기가 앞으로 가는 기본 행동이라 채운 단추로 둔다
        <ConfirmButton
          key={s}
          className={todo || (s === "CLOSED" && quietClose) ? "btn btn--quiet" : "btn"}
          disabled={act.busy}
          label={
            s === "CLOSED"
              ? "프로젝트 끝내기"
              : `${stepName(s)} 단계로 넘어가기`
          }
          question={
            s === "CLOSED"
              ? "끝내면 다시 열 수 없고 읽기만 할 수 있어요. 광고주가 수정을 요청해도 새 납품을 만들 수 없어요."
              : s === "APPROVED"
                ? "광고주 승인 없이 넘겨요. 되돌릴 수 없어요."
                : `${stepName(s)} 단계로 넘기면 되돌릴 수 없어요.`
          }
          confirmLabel={s === "CLOSED" ? "끝내기" : "넘어가기"}
          // move(공용 act)로 보낸다: 실패 뒤 다시 읽어 s가 nextStatuses에서 빠지면 이 단추가 대화 상자째 사라져,
          // 단추 안에 띄운 오류도 같이 사라진다. 오류는 늘 남아 있는 Journey 상자 아래 줄에 둔다 (move는 실패해도 false로 끝나 대화 상자는 닫힌다)
          onConfirm={() => move(s)}
        />
      ))}
    </>
  );
}

/** 보관 안내 상자 안의 '보관 풀기'. 머리글 ⋯ 메뉴까지 찾아가지 않아도 안내를 읽은 자리에서 바로 푼다 */
function UnarchiveButton({
  project,
  reload,
}: {
  project: Project;
  reload: () => void;
}) {
  const act = useAction();
  return (
    <div className="stack-sm">
      <button
        type="button"
        className="btn btn--quiet unarchive-btn"
        data-tip="보관 풀기"
        disabled={act.busy}
        aria-busy={act.busy}
        onClick={() =>
          act.run(async () => {
            await api.post(`/projects/${project.id}/unarchive`);
            reload();
          })
        }
      >
        <Icon d={I.undo} />
        {/* 휴대폰 폭에서는 글자를 눈에서만 감춰 아이콘 단추가 된다 (이름은 화면 읽기에 남고 말풍선으로도 뜬다) */}
        <span className="unarchive-btn__text">보관 풀기</span>
      </button>
      {act.error && <ErrorLine text={act.error} />}
    </div>
  );
}
