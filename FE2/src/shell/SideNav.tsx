// 앱 틀의 유일한 메뉴 "사이드바": 한 칸짜리 목록 | 본문. 화면 배치를 고르게 하던 위 막대는 없앴다(배치 하나로 통일).
// 맨 위 작업실 카드(누르면 작업실 바꾸기 드롭다운), 빠른 이동(Ctrl K), 화면 메뉴,
// 프로젝트 두 묶음(내 프로젝트·광고주로 받음), 맨 아래 나·알림·밝게 어둡게·접기.
// 작업실을 동그라미 줄로 늘어놓지 않는다: 디스코드처럼 보였고, 같은 일(작업실 바꾸기)의 입구는 카드 하나면 된다.
// 넓은 화면에서는 접기 단추로 아이콘만 남는 좁은 칸이 되고(이 기기에 기억), 좁은 화면(60rem 이하)에서는 위 얇은 막대의 ☰로 서랍처럼 꺼낸다.
import { memo, useEffect, useMemo, useRef, useState } from "react";
import { api, type Me, type Project, type Ws } from "../core/api";
import logo from "../assets/logo.svg";
import { CLIENT_TURN, ROLE, daysLeft, tintOf } from "../core/labels";
import { Link, go, goAfterCommit, settingsUrl, useLocation } from "../core/router";
import {
  Avatar,
  ConfirmDialog,
  GearIcon,
  I,
  Icon,
  IconButton,
  Menu,
  WsMark,
  useLoad,
  type ConfirmAsk,
} from "../core/ui";
import { copyText, reloadNow, webOrigin } from "../core/platform";
import { leaveWs } from "../domains/workspaces/leaveWs";
import { leaveAsk } from "../domains/projects/leaveAsk";
import { Jump, ModeToggle, useRoleName } from "./NavTools";
import { PlanPill } from "../domains/workspaces/LicenseBadge";
import Bell, { useBell } from "./Bell";
import Messages from "./Messages";
import MyStatus from "./MyStatus";
import {
  groupUnreadByTab,
  placeOf,
  type UnreadNote,
} from "../core/notifyTabs";

const NARROW = "(max-width: 60rem)"; // app.css의 서랍 전환 폭과 같다
const MINI_KEY = "scenarie.side.mini"; // 접은 상태: 기기마다 화면 폭이 달라 계정 설정이 아니라 이 기기에만 둔다

const readMini = () => {
  try {
    return localStorage.getItem(MINI_KEY) === "1";
  } catch {
    return false; // 저장소를 막은 브라우저: 늘 펼친 채로 시작
  }
};

export default function SideNav({
  me,
  ws,
  path,
  fresh,
  inviteCount,
  onPick,
}: {
  me: Me;
  ws: Ws | null;
  path: string;
  fresh: number;
  inviteCount: number;
  onPick: (id: string) => void;
}) {
  const [drawer, setDrawer] = useState(false);
  // eslint-disable-next-line react-hooks/set-state-in-effect -- 화면이 바뀌면 서랍을 닫는다
  useEffect(() => setDrawer(false), [path]); // 뒤로 가기 등으로 화면이 바뀌어도 서랍을 닫는다 (고를 때는 아래 onClick이 바로 닫는다)
  const [narrow, setNarrow] = useState(() => matchMedia(NARROW).matches);
  // 알림 목록·숫자는 여기서 한 번만 받는다: 벨은 폭에 따라 위 막대 ↔ 아래 도구 줄로 자리를 옮겨 새로 그려지지만, 받은 것은 그대로 이어 쓴다 (Bell.tsx useBell)
  const bell = useBell();
  const [mini, setMini] = useState(readMini);
  const [switching, setSwitching] = useState(false); // 작업실 바꾸기 드롭다운
  const [wsLeave, setWsLeave] = useState<ConfirmAsk | null>(null); // 작업실 ⋯ → 나가기 확인 창
  const wsDrop = useRef<HTMLDivElement>(null);
  const wsBtn = useRef<HTMLButtonElement>(null);
  const closeSwitch = () => {
    setSwitching(false);
    wsBtn.current?.focus(); // 닫으면 ⌄ 단추로 돌아간다
  };
  // 열리면 첫 작업실에 포커스, 바깥을 누르면 닫는다
  useEffect(() => {
    if (!switching) return;
    wsDrop.current?.querySelector<HTMLElement>("[role=menuitem]")?.focus();
    const onDown = (e: PointerEvent) =>
      !wsDrop.current?.contains(e.target as Node) && setSwitching(false);
    addEventListener("pointerdown", onDown);
    return () => removeEventListener("pointerdown", onDown);
  }, [switching]);
  const compact = mini && !narrow; // 서랍은 늘 펼친 모양 (접기는 넓은 화면에서만)
  // 접기·펼치기 동안만 잠깐 켜는 표시: 폭이 움직이는 사이 글자가 넘쳐 보이지 않게 가리고, 글자를 서서히 띄운다 (app.css .side[data-anim])
  const [anim, setAnim] = useState(false);
  const animTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(animTimer.current), []);
  const toggleMini = () => {
    setAnim(true);
    // 잇달아 누르면 앞 타이머가 새 움직임 도중에 표시를 끄지 않게 지우고 다시 건다
    clearTimeout(animTimer.current);
    animTimer.current = setTimeout(() => setAnim(false), 320);
    setMini(!mini);
    try {
      localStorage.setItem(MINI_KEY, mini ? "0" : "1");
    } catch {
      /* 기억만 못 할 뿐 지금 화면은 바뀐다 */
    }
  };
  const menuBtn = useRef<HTMLButtonElement>(null);
  const bar = useRef<HTMLElement>(null);
  const panes = useRef<HTMLElement>(null);
  useEffect(() => {
    const mq = matchMedia(NARROW);
    const on = () => {
      setNarrow(mq.matches);
      if (!mq.matches) setDrawer(false); // 넓어지면 서랍이 아니라 늘 보이는 목록이 된다
    };
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, []);
  /** 서랍을 닫고 ☰ 단추로 포커스를 돌려준다. 단추가 든 막대는 열린 동안 inert라 먼저 풀어야 포커스가 간다 */
  const closeDrawer = () => {
    setDrawer(false);
    if (bar.current) bar.current.inert = false;
    menuBtn.current?.focus();
  };
  // 좁은 화면의 서랍 (MUI·Radix Drawer처럼): 닫혀 있으면 화면 밖으로 밀어 둔 목록을 inert로 Tab 순서·읽기에서 빼고,
  // 열리면 본문과 좁은 화면 막대를 inert로 막아 포커스를 서랍 안에 가두고 첫 단추(맨 위 로고 = Home)로 옮긴다. Esc로 닫으면 ☰로 돌아간다
  useEffect(() => {
    const main = document.getElementById("main");
    const lock = narrow && drawer;
    if (panes.current) panes.current.inert = narrow && !drawer;
    if (main) main.inert = lock;
    // 정리할 때 다시 읽지 않고 이때의 막대를 쥔다: 그 사이 막대가 다시 그려지면 새 막대가 아니라 잠갔던 막대를 푼다
    const top = bar.current;
    if (top) top.inert = lock;
    if (!lock) return;
    panes.current?.querySelector<HTMLElement>("a, button")?.focus();
    const onKey = (e: KeyboardEvent) => {
      // 서랍 안에서 연 빠른 이동·작업실 바꾸기 창의 Esc는 그 창만 닫는다
      if (e.key === "Escape" && !document.querySelector("dialog[open]"))
        closeDrawer();
    };
    addEventListener("keydown", onKey);
    return () => {
      removeEventListener("keydown", onKey);
      if (main) main.inert = false;
      if (top) top.inert = false;
    };
  }, [narrow, drawer]);
  const shown =
    me.workspaces.find((w) => w.id === ws?.id)?.nickname ??
    me.nickname ??
    me.name; // 보이는 이름 (BE users/profile.ts displayName과 같은 순서)
  const roleName = useRoleName(ws, path); // 작업실도 받은 프로젝트도 없으면 '새 계정'
  // 지금 연 프로젝트가 광고주로 받은 것인지 (아래 SideProjects와 같은 주소라 동시 요청은 api.ts가 하나로 합친다)
  const inProject = path.startsWith("/projects/");
  // 프로젝트 화면 안에서 다른 프로젝트로 옮길 때는 다시 받지 않는다 (#1): 받는 목록은 같고, 들어가고 나올 때만 바뀐다
  const clientList = useLoad(
    () =>
      ws && inProject
        ? api.get<Project[]>("/me/client-projects")
        : Promise.resolve([]),
    [ws?.id, inProject],
  );
  const viewing = clientList.data?.find((p) => path === `/projects/${p.id}`);
  const atHome = path === "/"; // 좁은 막대 제목을 'Home'으로
  // 내 설정의 입구: 내 얼굴 하나 (톱니 단추를 따로 두지 않는다. 작업실 설정은 작업실 바꾸기 창 아래에서).
  // 좁은 막대·목록 아래 두 얼굴과 Ctrl+,가 모두 'menu'로 연다 (넓은 화면은 첫 항목을 함께 연다): 창 폭에 따라 착지가 달라지지 않게.
  // 받은 초대가 있으면 숫자를 달고 받은 초대 칸으로 바로 연다 (디스코드·슬랙처럼: 점만 보고 눌렀는데 프로필이 열리면 초대를 다시 찾아야 했다)
  const meLabel = `내 설정: ${shown}, ${roleName}${inviteCount ? `, 받은 초대 ${inviteCount}개` : ""}`;
  const meTo = settingsUrl(inviteCount > 0 ? "inbox" : "menu");
  const badge = inviteCount > 0 && (
    <span className="count-badge shell-count" aria-hidden="true">
      {inviteCount > 99 ? "99+" : inviteCount}
    </span>
  );
  // 접힌 칸에서는 글자가 숨으니 말풍선으로 이름을 보인다 (펼쳤을 때는 같은 말을 두 번 띄우지 않는다)
  const tip = (t: string) => (compact ? t : undefined);

  return (
    <div className="sidenav" data-drawer={drawer ? "open" : undefined}>
      {/* 좁은 화면의 얇은 막대: 서랍 열기, 지금 작업실, 설정 */}
      <header className="mobilebar" ref={bar}>
        <button
          ref={menuBtn}
          type="button"
          className="icon-btn"
          onClick={() => setDrawer(true)}
          aria-label="메뉴 열기"
          data-tip="메뉴 열기"
          aria-expanded={drawer}
          aria-controls="side-menu"
        >
          <Icon d={I.menu} />
        </button>
        {/* 제목은 지금 화면에 맞춘다 (Home이면 Home). 막대에서 가장 넓은 칸이라 눌러도 서랍이 열린다.
            화면 읽기·Tab에서는 ☰ 하나만 남기려고 숨긴다 */}
        <button
          type="button"
          className="mobilebar__title"
          onClick={() => setDrawer(true)}
          tabIndex={-1}
          aria-hidden="true"
        >
          {atHome ? "Home" : (ws?.name ?? "Scenarié")}
        </button>
        {/* 알림 벨은 화면 폭마다 한 곳만: 좁은 화면은 이 막대(서랍이 닫혀 있어도 숫자가 보이게), 넓은 화면은 아래 내 얼굴 줄 */}
        {narrow && <Bell me={me} bell={bell} />}
        {narrow && <Messages />}
        <Link
          to={meTo}
          className="icon-btn"
          aria-label={meLabel}
          aria-keyshortcuts="Control+Comma Meta+Comma"
          data-tip="내 설정"
        >
          <Avatar name={shown} src={me.avatar} size={28} />
          {badge}
        </Link>
      </header>
      <button
        type="button"
        className="scrim"
        onClick={closeDrawer}
        aria-label="메뉴 닫기"
        tabIndex={drawer ? 0 : -1}
      />

      {/* 링크나 작업실을 고르면 지금 보고 있는 화면이어도 서랍을 바로 닫는다 (경로가 안 바뀌면 위 path effect가 돌지 않는다).
          닫으면 포커스가 든 이 목록이 곧 inert가 되어 포커스가 body로 빠지고, 라우터는 화면이 바뀌어도 포커스를 옮기지 않는다:
          그래서 늘 ☰로 돌려준다 (설정 링크면 곧 열리는 설정창이 포커스를 가져가고, 닫으면 다시 ☰로 돌아온다) */}
      <aside
        id="side-menu"
        className="side"
        aria-label="메뉴"
        data-mini={compact ? "" : undefined}
        data-anim={anim ? "" : undefined}
        ref={panes}
        onClick={(e) => {
          if (drawer && (e.target as Element).closest("a, .ws-pick"))
            closeDrawer();
        }}
      >
        {/* 맨 위 서비스 로고 → 나눔선 → 작업실 드롭다운 (사용자 요청 배치). 로고를 누르면 홈으로 (대부분의 서비스처럼, 사용자 요청) */}
        <Link
          to="/"
          className="side__home"
          aria-label="홈"
          data-tip={tip("홈")}
        >
          <img
            src={logo}
            alt=""
            width={112}
            height={22}
            className="side__logo"
          />
          <span className="side__logomark" aria-hidden="true">
            S
          </span>
        </Link>
        <hr className="side__rule" />
        {!ws && (
          // 작업실이 없는 사람(광고주로만 받았거나 막 가입): 바꿀 작업실 대신 만들기 하나
          <div className="side__brand">
            <Link
              to="/workspaces/new"
              className="side__item"
              data-tip={tip("작업실 만들기")}
            >
              <Icon d={I.plus} />
              <span className="side__label">작업실 만들기</span>
            </Link>
          </div>
        )}
        <div className="side__jump">
          <Jump ws={ws} path={path} />
        </div>
        <nav className="side__list" aria-label="화면" data-keylist>
          <Link
            to="/"
            className="side__item"
            data-tip={tip("Home")}
            aria-current={path === "/" ? "page" : undefined}
            aria-label="Home, 홈"
          >
            <Icon d={I.home} />
            <span className="side__label">Home</span>
          </Link>
          {ws && (
            // 지금 작업실은 이 줄 하나가 맡는다: 작업실 아이콘 + 'Workspace' + 작은 둘째 줄(이름 · 내 권한).
            // 펼친 칸: 줄 = 작업실 홈, 톱니 = 작업실 설정, ⌄ = 바꾸기(줄 아래 떠 있는 메뉴). 접힌 칸: 아이콘 단추 하나가 바꾸기 메뉴를 연다
            <div className="ws-drop side__wsrow" ref={wsDrop}>
              {compact ? (
                <button
                  ref={wsBtn}
                  type="button"
                  className="side__item side__wsitem"
                  aria-haspopup="menu"
                  aria-expanded={switching}
                  aria-current={path === "/workspace" ? "page" : undefined}
                  aria-label={`작업실 바꾸기: ${ws.name}`}
                  data-tip={ws.name}
                  onClick={() => setSwitching((o) => !o)}
                >
                  <span className="ws-tile" aria-hidden="true">
                    <WsMark ws={ws} />
                  </span>
                </button>
              ) : (
                <>
                  <Link
                    to="/workspace"
                    className="side__item side__wsitem"
                    aria-current={path === "/workspace" ? "page" : undefined}
                    aria-label={`Workspace, 작업실 홈: ${ws.name}`}
                  >
                    <span className="ws-tile" aria-hidden="true">
                      <WsMark ws={ws} />
                    </span>
                    <span
                      className="side__label side__wslabel"
                      aria-hidden="true"
                    >
                      <span>Workspace</span>
                      <small>
                        {ws.name} · {ROLE[ws.role]}
                      </small>
                    </span>
                  </Link>
                  {/* 작업실 ⋯ 메뉴 (디스코드 서버 이름 메뉴처럼): 초대·설정·알림·나가기를 한 곳에. 프로젝트 줄 ⋯ 메뉴와 같은 Menu.
                      ⋯를 누르면 작업실 바꾸기 목록은 닫는다: 둘이 같은 자리에 겹쳐 펼쳐져 꼬였다 */}
                  <span
                    onPointerDownCapture={() => setSwitching(false)}
                    style={{ display: "contents" }}
                  >
                    <Menu
                      label={`${ws.name} 메뉴`}
                      className="icon-btn side__wsbtn"
                      items={[
                        ...(ws.role !== "MEMBER"
                          ? [
                              {
                                label: "초대하기",
                                icon: I.userPlus,
                                onSelect: () =>
                                  go(
                                    `${settingsUrl("members")}&members=invite`,
                                  ),
                              },
                            ]
                          : []),
                        {
                          label: "작업실 설정",
                          icon: I.settings,
                          onSelect: () => go(settingsUrl("workspace")),
                        },
                        {
                          label: "알림 설정",
                          icon: I.bell,
                          onSelect: () => go(settingsUrl("workspace")),
                        },
                        ...(ws.role !== "OWNER"
                          ? [
                              {
                                label: "작업실 나가기",
                                icon: I.logout,
                                danger: true,
                                divider: true,
                                onSelect: () =>
                                  setWsLeave({
                                    title: "작업실 나가기",
                                    question: `${ws.name}에서 나갈까요? 맡은 프로젝트에서도 빠지고, 다시 들어오려면 초대를 받아야 해요.`,
                                    confirmLabel: "나가기",
                                    onConfirm: () =>
                                      leaveWs(ws)
                                        .then(() => goAfterCommit("/", true))
                                        .then(() => reloadNow()),
                                  }),
                              },
                            ]
                          : []),
                      ]}
                    />
                  </span>
                  <ConfirmDialog
                    ask={wsLeave}
                    onClose={() => setWsLeave(null)}
                  />
                  <button
                    ref={wsBtn}
                    type="button"
                    className="icon-btn side__wsbtn side__wsmore"
                    aria-haspopup="menu"
                    aria-expanded={switching}
                    aria-label="작업실 바꾸기"
                    data-tip="작업실 바꾸기"
                    onClick={() => setSwitching((o) => !o)}
                    onKeyDown={(e) => {
                      if (e.key === "ArrowDown") {
                        e.preventDefault();
                        setSwitching(true);
                      }
                    }}
                  >
                    <Icon d={I.chevronDown} />
                  </button>
                </>
              )}
              {switching && (
                // ui.tsx Menu와 같은 WAI-ARIA 메뉴: ↑↓·Home·End로 옮기고 Enter로 고르며, Esc·바깥 누르기·Tab으로 닫힌다.
                // Menu는 글자 항목만 받아 작업실 아이콘(WsMark)을 담지 못해 같은 짜임으로 여기서 그린다
                <div
                  className="menu ws-drop__menu"
                  role="menu"
                  aria-label="작업실 바꾸기"
                  onKeyDown={(e) => {
                    const all = [
                      ...(wsDrop.current?.querySelectorAll<HTMLElement>(
                        "[role=menuitem]",
                      ) ?? []),
                    ];
                    const i = all.indexOf(
                      document.activeElement as HTMLElement,
                    );
                    const go2 = (n: number) =>
                      all[(n + all.length) % all.length]?.focus();
                    if (e.key === "ArrowDown") go2(i + 1);
                    else if (e.key === "ArrowUp") go2(i - 1);
                    else if (e.key === "Home") go2(0);
                    else if (e.key === "End") go2(all.length - 1);
                    else if (e.key === "Escape") closeSwitch();
                    else if (e.key === "Tab") return setSwitching(false);
                    else return;
                    e.preventDefault();
                    e.stopPropagation();
                  }}
                >
                  {/* 접힌 칸에는 'Workspace' 줄이 없어 작업실 홈도 여기서 간다 */}
                  {compact && (
                    <Link
                      to="/workspace"
                      role="menuitem"
                      tabIndex={-1}
                      className="menu__item"
                      onClickCapture={closeSwitch}
                    >
                      <Icon d={I.grid} />
                      <span className="menu__text">작업실 홈</span>
                    </Link>
                  )}
                  {me.workspaces.map((w, i) => (
                    <button
                      key={w.id}
                      type="button"
                      role="menuitem"
                      tabIndex={-1}
                      className={`menu__item ws-pick${compact && i === 0 ? " menu__item--divider" : ""}`}
                      aria-current={w.id === ws.id ? "true" : undefined}
                      onClick={() => {
                        setSwitching(false);
                        onPick(w.id);
                      }}
                    >
                      <span className="ws-tile" aria-hidden="true">
                        <WsMark ws={w} />
                      </span>
                      <span className="menu__text">{w.name}</span>
                      <span className="muted">{ROLE[w.role]}</span>
                      {w.id === ws.id && (
                        <Icon d={I.check} className="menu__check-end" />
                      )}
                    </button>
                  ))}
                  {/* 만들기는 한 화면을 다 쓰는 일이라 옮겨 가고, 설정은 떠 있는 설정창으로 연다.
                          작업실 설정은 펼친 칸이면 줄의 톱니가 입구라 여기 두지 않는다 (입구 하나) */}
                  <Link
                    to="/workspaces/new"
                    role="menuitem"
                    tabIndex={-1}
                    className="menu__item menu__item--divider"
                    onClickCapture={closeSwitch}
                  >
                    <Icon d={I.plus} />
                    <span className="menu__text">새 작업실</span>
                  </Link>
                  {compact && (
                    <Link
                      to={settingsUrl("workspace")}
                      role="menuitem"
                      tabIndex={-1}
                      className="menu__item"
                      onClickCapture={closeSwitch}
                    >
                      <GearIcon />
                      <span className="menu__text">작업실 설정</span>
                    </Link>
                  )}
                </div>
              )}
            </div>
          )}
          {/* 광고주로 받은 프로젝트를 보는 중이면 바로 아래에 알린다: 위 'Workspace · 대표'는 내 작업실이지 지금 연 프로젝트의 팀이 아니다 */}
          {ws && viewing && !compact && (
            <p className="side__clientnow">
              <Icon d={I.camera} />
              광고주로 보는 중 · {viewing.workspace?.name}
            </p>
          )}
          <SideProjects ws={ws} path={path} fresh={fresh} compact={compact} />
        </nav>
        {/* 아래 칸 두 줄: 윗줄은 얼굴+이름+권한(이름이 잘리지 않게 한 줄을 다 쓴다), 나눔선, 아랫줄은 알림·밝게어둡게·내 설정·접기.
            내 설정 입구는 톱니 하나로(이름 줄은 보기만) — 같은 곳으로 가는 단추를 두 개 두지 않는다 */}
        <div className="side__me">
          <div className="side__who" aria-hidden={compact ? true : undefined}>
            {/* 얼굴을 누르면 슬랙처럼 '내 상태' 창 (상태 글·자리 비움·알림 일시 중지·숨기기) */}
            <MyStatus name={shown} avatar={me.avatar} />
            <span className="side__whotext">
              <span className="side__name">
                <b>{shown}</b>
                {/* 요금제는 계정 단위: 지금 고른 작업실과 관계없이 내 계정의 판 */}
                <PlanPill />
              </span>
              <span>{roleName}</span>
            </span>
          </div>
          <div className="side__tools">
            {!narrow && <Bell me={me} bell={bell} up />}
            {!narrow && <Messages up />}
            <ModeToggle />
            <Link
              to={meTo}
              className="icon-btn side__gear"
              aria-label={meLabel}
              aria-keyshortcuts="Control+Comma Meta+Comma"
              data-tip="내 설정 (Ctrl+,)"
            >
              <GearIcon />
              {badge}
            </Link>
            {!narrow && (
              <IconButton
                icon={I.sidebar}
                label={mini ? "목록 펼치기" : "목록 접기"}
                aria-expanded={!mini}
                aria-controls="side-menu"
                onClick={toggleMini}
              />
            )}
          </div>
        </div>
      </aside>
    </div>
  );
}

/**
 * 지금 내가 손대야 하는 프로젝트인지: 광고주로 받은 건 내가 답할 차례, 팀 프로젝트는 마감이 지났는데 아직 안 끝난 것.
 * 이런 줄은 오른쪽에서 왼쪽으로 빨갛게 물들여(.side__proj--urgent) 글자 칩 없이도 급한 걸 한눈에 보이게 한다
 */
function urgentOf(p: Project, client: boolean): boolean {
  if (p.status === "CLOSED" || p.status === "DELIVERED") return false;
  if (client) return CLIENT_TURN.includes(p.status);
  return !!p.dueDate && daysLeft(p.dueDate) < 0;
}

/** 줄 오른쪽 꼬리: 광고주로 받은 건 내가 답할 차례면 '내 차례', 아니면 마감(D-n·오늘·지나면 빨간 'n일 지남'). 끝난 건 재촉하지 않는다 */
function Due({ p, client }: { p: Project; client: boolean }) {
  // 납품까지 끝난 건은 늦은 것이 아니다 (본문 목록·BE overdue·Wing '마감 지남'과 같은 기준).
  // 광고주 '내 차례'도 납품 단계는 목록만으로 알 수 없어 달지 않는다 (core/labels CLIENT_TURN)
  if (p.status === "CLOSED" || p.status === "DELIVERED") return null;
  // 광고주 '내 차례'는 글자 대신 줄 전체를 빨갛게 물들인다 (urgentOf). 화면 읽기용 글자만 남긴다
  if (client && CLIENT_TURN.includes(p.status))
    return <span className="visually-hidden">내가 답할 차례</span>;
  if (!p.dueDate) return null;
  const d = daysLeft(p.dueDate);
  return (
    <span className={d < 0 ? "side__due is-late" : "side__due"}>
      <span className="visually-hidden">마감 </span>
      {d < 0 ? `${-d}일 지남` : d === 0 ? "오늘" : `D-${d}`}
    </span>
  );
}

/** 목록의 프로젝트: 진행 중인 팀 프로젝트와 광고주로 받은 프로젝트. 화면을 옮길 때마다 새로 받아 새 프로젝트·단계가 바로 보인다 */
const FOLD_KEY = "scenarie.side.groups";
type Folds = { team?: boolean; client?: boolean };
function readFolds(): Folds {
  try {
    return JSON.parse(localStorage.getItem(FOLD_KEY) ?? "{}") as Folds;
  } catch {
    return {};
  }
}

// memo: 목록은 프로젝트 줄이 100개를 넘을 수 있는데, 위 틀(App·SideNav)은 주소의 ?settings=·받은 초대 수·서랍·작업실 메뉴 열기처럼
// 이 목록과 상관없는 일로도 다시 그려진다. 받는 값(ws·path·fresh·compact)이 그대로면 줄 전체를 다시 그리지 않는다
const SideProjects = memo(function SideProjects({
  ws,
  path,
  fresh,
  compact,
}: {
  ws: Ws | null;
  path: string;
  fresh: number;
  compact: boolean;
}) {
  // 묶음 접기: 팀 목록을 접으면 받은 프로젝트가 바로 올라온다. 기기에 기억한다 (막혀도 이번 방문에는 접힌다)
  const [folds, setFolds] = useState<Folds>(readFolds);
  const toggleFold = (k: keyof Folds) =>
    setFolds((f) => {
      const next = { ...f, [k]: !f[k] };
      try {
        localStorage.setItem(FOLD_KEY, JSON.stringify(next));
      } catch {
        /* 기억만 못 한다 */
      }
      return next;
    });
  // fresh: 탭에 돌아오면 App이 올리는 값 (다른 사람이 만든 프로젝트·바꾼 단계도 보이게)
  // 화면을 옮길 때(path)마다 다시 받지 않는다 (#1): 바뀌는 때는 탭 복귀·목록 변경 신호(listsChanged)뿐이고, 둘 다 fresh를 올린다
  const team = useLoad(
    () =>
      ws
        ? api.get<Project[]>(
            `/workspaces/${ws.id}/projects?size=100&sort=dueDate`,
          )
        : Promise.resolve([]),
    [ws?.id, fresh],
  );
  const client = useLoad(
    () => api.get<Project[]>("/me/client-projects"),
    [fresh],
  );
  // 안 읽은 알림이 있는 프로젝트·탭 (core/notifyTabs.ts): 그 프로젝트 줄과 탭을 빨갛게 물들인다 ("시안이 올라오면 시안").
  // fresh와 같이 다시 읽는다 — 알림이 오면 core/realtime.ts가 500ms 묶어 fresh를 올린다
  const unreadNotes = useLoad(
    () =>
      api
        .list<UnreadNote>("/me/notifications?unread=true&size=100")
        .then((r) => r.data),
    [fresh],
  );
  const marks = useMemo(
    () => groupUnreadByTab(unreadNotes.data ?? []),
    [unreadNotes.data],
  );
  const [leaveQ, setLeaveQ] = useState<ConfirmAsk | null>(null); // 광고주 프로젝트 ⋯ → 나가기 확인 창
  // Projects 아래 묶음 펼침. 목록·프로젝트 화면에 들어오면 펼친다 (지금 위치가 접힌 묶음 속에 숨지 않게), 그 밖에는 마지막 상태를 기억한다
  const [groupsOpen, setGroupsOpenState] = useState(readGroupsOpen);
  const setGroups = (open: boolean) => {
    setGroupsOpenState(open);
    try {
      localStorage.setItem(GROUPS_KEY, open ? "1" : "0");
    } catch {
      /* 기억만 못 한다 */
    }
  };
  const inProjects = path === "/projects" || path.startsWith("/projects/");
  const [seenIn, setSeenIn] = useState(inProjects);
  if (seenIn !== inProjects) {
    setSeenIn(inProjects);
    if (inProjects && !groupsOpen) setGroupsOpenState(true);
  }
  const group = (
    key: keyof Folds,
    title: string,
    list: Project[] | undefined,
    isClient: boolean,
  ) => {
    if (!list || list.length === 0) return null;
    const folded = !!shownFolds[key];
    // 접어도 놓치면 안 되는 것: 팀은 지난 마감, 받은 것은 내 차례
    const urgent = list.filter((p) =>
      isClient
        ? CLIENT_TURN.includes(p.status)
        : p.status !== "CLOSED" &&
          p.status !== "DELIVERED" &&
          !!p.dueDate &&
          daysLeft(p.dueDate) < 0,
    ).length;
    return (
      <>
        <button
          type="button"
          className="side__group"
          aria-expanded={!folded}
          onClick={() => toggleFold(key)}
        >
          <Icon d={I.chevronDown} className="side__groupchev" />
          {title} <span className="figure">{list.length}</span>
          {folded && urgent > 0 && (
            <>
              <span
                className={`side__groupdot${isClient ? " is-mine" : ""}`}
                aria-hidden="true"
              />
              <span className="visually-hidden">
                {isClient ? `내 차례 ${urgent}개` : `지난 마감 ${urgent}개`}
              </span>
            </>
          )}
        </button>
        {!folded &&
          list.map((p) => {
            const here = path === `/projects/${p.id}`;
            return (
              <div key={p.id} className="side__projwrap">
                {/* 이름 줄: 누르면 프로젝트로 가고 아래에 탭이 펼쳐진다 (디스코드 채널처럼). 이름이 잘릴 때만 보이는 브라우저 title은 뺐다:
                  짧은 이름에도 커서 옆에 같은 글자 상자가 떠서 겹쳐 보였다. 잘린 이름은 프로젝트 화면 머리에서 다 보인다 */}
                <Link
                  to={`/projects/${p.id}`}
                  className={
                    urgentOf(p, isClient) || marks.has(p.id)
                      ? "side__item side__proj side__proj--urgent"
                      : "side__item side__proj"
                  }
                  // 펼쳐서 탭 줄이 보이면 '지금 위치'는 탭 줄이 맡는다 (현재 위치 표시는 하나만)
                  aria-current={here ? "page" : undefined}
                >
                  <span
                    className={`stage-dot tint-${tintOf(p.status)}`}
                    aria-hidden="true"
                  />
                  <span className="side__text">{p.title}</span>
                  <Due p={p} client={isClient} />
                </Link>
                {/* 줄 ⋯ 메뉴 (디스코드 채널 줄처럼 마우스를 올리거나 키보드로 오면 보인다): 열기·링크 복사, 광고주로 받은 건 나가기.
                  팀 프로젝트는 안전한 일만 둔다 (보관·삭제는 목록·프로젝트 화면에서 확인 창과 함께) */}
                <span className="side__projmenu">
                  <Menu
                    label={`${p.title} 메뉴`}
                    items={[
                      {
                        label: "열기",
                        icon: I.forward,
                        onSelect: () => go(`/projects/${p.id}`),
                      },
                      {
                        label: "링크 복사",
                        icon: I.link,
                        onSelect: () =>
                          void copyText(
                            `${webOrigin()}/projects/${p.id}`,
                          ).catch(() => undefined),
                      },
                      ...(isClient
                        ? [
                            {
                              label: "프로젝트 나가기",
                              icon: I.logout,
                              danger: true,
                              divider: true,
                              onSelect: () =>
                                setLeaveQ(leaveAsk(p, () => here && goAfterCommit("/"))),
                            },
                          ]
                        : []),
                    ]}
                  />
                </span>
                {/* 탭(브리프·자료…)은 프로젝트 화면 위 탭 줄 하나로만 연다: 사이드바에도 같은 다섯 줄을 펼치면 입구가 둘이고 사이드바 높이만 먹는다 */}
              </div>
            );
          })}
        {isClient && (
          <ConfirmDialog ask={leaveQ} onClose={() => setLeaveQ(null)} />
        )}
      </>
    );
  };
  const live = team.data?.filter((p) => p.status !== "CLOSED");
  // 광고주로 받은 것도 보관·끝난 건은 뺀다: 이미 보관된 건을 '내 차례'로 재촉하지 않게 (본문 광고주 칸의 active와 같은 조건)
  const clientLive = client.data?.filter(
    (p) => !p.archivedAt && p.status !== "CLOSED",
  );
  // 광고주로 받은 프로젝트를 열었는데 그 묶음이 접혀 있으면 펼친다: 초대를 수락하고 그 프로젝트로 옮겨 왔을 때 사이드바에서 바로 보이게.
  // 기기에 기억한 접힘은 바꾸지 않는다(그 프로젝트를 보는 동안만 펼쳐 보인다)
  const inClient = !!clientLive?.some((p) => path === `/projects/${p.id}`);
  const shownFolds: Folds =
    inClient && folds.client ? { ...folds, client: false } : folds;
  // '모든 프로젝트'는 목록 화면이거나, 연 프로젝트가 아래 목록에 없을 때(끝난·보관된·100개 밖) 현재 위치로 칠한다:
  // 어느 줄에도 표시가 없으면 지금 어디인지 잃는다. 목록에 있으면 그 줄만 'page'로 둔다 (현재 위치는 하나만).
  // 접힌 칸은 프로젝트 줄을 숨기니 프로젝트 안이면 늘 '모든 프로젝트'를 칠한다
  // 접힌 묶음의 프로젝트는 줄이 안 보이니 '목록에 없음'으로 본다 (그래야 Projects 줄이 현재 위치로 칠해진다)
  // Projects 묶음 전체를 접었을 때도 줄이 안 보이니 같은 판단
  const listed =
    groupsOpen &&
    [
      ...(shownFolds.team ? [] : (live ?? [])),
      ...(shownFolds.client ? [] : (clientLive ?? [])),
    ].some((p) => path === `/projects/${p.id}`);
  // 첫 응답 전(목록이 아직 없음)에는 "목록에 없다"고 판단하지 않는다: 아니면 '모든 프로젝트'가 칠해졌다가 프로젝트 줄로 튄다.
  // useLoad는 다시 받는 동안 data를 남기니 이후 화면 이동에서는 깜빡이지 않는다. 받기에 실패하면(loading 끝) 목록 밖으로 본다
  const settled =
    (team.data !== undefined || !team.loading) &&
    (client.data !== undefined || !client.loading);
  const here =
    path === "/projects" ||
    (path.startsWith("/projects/") && (compact || (settled && !listed)));
  const projectsLink = (onClick?: () => void) => (
    <Link
      to="/projects"
      className="side__item"
      data-tip={compact ? "Projects" : undefined}
      aria-current={here ? "page" : undefined}
      aria-label="Projects, 모든 프로젝트"
      onClick={onClick}
    >
      <Icon d={I.list} />
      <span className="side__label">Projects</span>
    </Link>
  );
  // 접은 사이드바는 아이콘만 있어 묶음을 그릴 자리가 없다: 링크만
  if (compact) return projectsLink();
  return (
    // Projects 줄 = 디스코드 카테고리처럼 아래 묶음(내 프로젝트·광고주로 받음)을 내리고 올린다.
    // 바로 위 Workspace 줄과 한 벌로 보이게 같은 짜임을 그대로 쓴다: 줄(.ws-drop.side__wsrow) + 오른쪽 ⌄(.side__wsmore, 열리면 뒤집힘·눌린 바탕),
    // 내려오는 칸은 작업실 바꾸기 메뉴와 같은 카드 바탕·테두리·등장 움직임(menu-in). 다른 점은 떠 있지 않고 아래를 밀어낸다는 것뿐 (목록이 길어서)
    <div className="side__projgroup">
      <div className="ws-drop side__wsrow">
        {projectsLink(() => {
          // 이미 목록 화면에서 펼친 채 다시 누르면 접는다. 그 밖에는 목록으로 가면서 펼친다 (가는 곳에서 묶음이 바로 보이게)
          if (path === "/projects" && groupsOpen) setGroups(false);
          else setGroups(true);
        })}
        <button
          type="button"
          className="icon-btn side__wsbtn side__wsmore"
          aria-expanded={groupsOpen}
          aria-label={`프로젝트 묶음 ${groupsOpen ? "접기" : "펼치기"}`}
          data-tip={groupsOpen ? "접기" : "펼치기"}
          onClick={() => setGroups(!groupsOpen)}
        >
          <Icon d={I.chevronDown} />
        </button>
      </div>
      <div className="side__tabs" data-open={groupsOpen || undefined}>
        <div>
          {/* 진행 중인 프로젝트가 하나도 없으면 빈 테두리 상자 대신 한 줄 안내만 (새 계정·첫 작업실 직후·광고주 전용 계정) */}
          {live?.length || clientLive?.length ? (
            <div className="side__projpanel">
              <ReadOpenedTab marks={marks} />
              {group("team", "내 프로젝트", live, false)}
              {group("client", "광고주로 받음", clientLive, true)}
            </div>
          ) : team.data || client.data ? (
            <p className="side__projempty muted">진행 중인 프로젝트가 없어요</p>
          ) : null}
        </div>
      </div>
    </div>
  );
});

// Projects 묶음 펼침 기억 (기기마다). 저장이 막혀도 이번 방문에는 동작한다
const GROUPS_KEY = "scenarie.side.projects-open";
function readGroupsOpen(): boolean {
  try {
    return localStorage.getItem(GROUPS_KEY) !== "0";
  } catch {
    return true;
  }
}

// 프로젝트 화면과 같은 기본 탭 고르기: ?tab= → 메일 링크(?draft·?delivery) → 브리프
const activeTab = (query: URLSearchParams) =>
  query.get("tab") ??
  (query.get("draft")
    ? "drafts"
    : query.get("delivery")
      ? "deliveries"
      : "brief");

/**
 * 지금 연 프로젝트 탭에 안 읽은 알림이 있으면 그 알림만 읽음으로 바꾼다 (서버에 남겨 다른 기기에서도 빨간 표시가 사라진다).
 * 화면에 아무것도 그리지 않는다. 사이드바 탭 줄을 펼치지 않았어도(본문 탭으로 옮겨도) 동작하게 따로 둔다.
 * 읽음 처리 뒤 서버가 보내는 'notification' 신호로 벨 숫자와 사이드바가 다시 읽힌다 (core/realtime.ts)
 */
function ReadOpenedTab({
  marks,
}: {
  marks: Map<string, Map<string, string[]>>;
}) {
  const { path, query } = useLocation();
  const pid = path.startsWith("/projects/") ? path.split("/")[2] : null;
  // 설정 탭은 연 칸(?section=)의 알림만 읽는다: 견적서 칸을 열었다고 사람 칸 소식까지 지우지 않게 (core/notifyTabs.ts 자리)
  const ids = pid
    ? marks.get(pid)?.get(placeOf(activeTab(query), query.get("section")))
    : undefined;
  const key = ids?.join(",") ?? "";
  useEffect(() => {
    if (key)
      void api
        .post("/me/notifications/read", { ids: key.split(",") })
        .catch(() => undefined);
  }, [key]);
  return null;
}

