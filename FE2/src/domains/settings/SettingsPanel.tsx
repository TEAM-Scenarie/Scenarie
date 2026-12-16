import { externalLinkClick } from '../../core/platform';
import { useNavigationGuard } from '../../core/useNavigationGuard';
// 설정창: 뒤 화면을 어둡게 덮고 가운데 떠 있는 창 (Claude·ChatGPT 설정처럼). 왼쪽에 나·찾기·묶음, 오른쪽에 내용.
// 주소의 ?settings=항목으로 열려 새로고침·뒤로 가기가 되고, ESC·닫기·바깥 누르기로 보던 화면에 돌아간다.
//
// [접근성] WAI-ARIA 모달 대화상자 + 세로 탭 (https://www.w3.org/WAI/ARIA/apg/patterns/dialog-modal/, .../tabs/)
//   - 브라우저의 <dialog>를 showModal()로 연다: 뒤 화면은 누를 수도 Tab으로 갈 수도 없고(inert), 포커스는 창 안을 돈다.
//     ESC는 브라우저가 cancel로 알려 준다. 안에서 연 확인 창(ui.tsx Dialog)도 같은 방식이라 ESC가 맨 위 창부터 닫는다.
//   - 항목 목록은 세로 탭: Tab 한 번에 목록으로 들어오고(지금 항목만 tabIndex 0), ↑↓·Home·End로 옮기면 바로 그 항목이 열린다.
//   - 찾기: ↓로 결과 목록에 들어가고, Enter는 첫 결과를 연다. ESC는 찾는 말이 있으면 먼저 지우고, 없을 때 창을 닫는다.
//   - 저장하지 않은 변경(unsaved.ts)은 디스코드처럼 창 아래 알림 줄로 알린다: [되돌리기]·[변경 저장].
//     저장하지 않은 채 다른 항목으로 가거나 닫으려 하면 막고 줄을 흔든다(빨갛게, 화면 읽기 프로그램에는 알림으로). 브라우저 탭을 닫으면 브라우저가 묻는다.
// [폰·좁은 창] 휴대폰 설정처럼 목록 → 항목. ?settings=menu(내 설정)·ws-menu(작업실 설정)이면 목록만, 항목을 고르면 내용과 ‹ 뒤로 단추가 보인다.
//   넓은 화면에서 menu는 프로필, ws-menu는 작업실을 연다 (목록과 내용이 나란히 보이므로).
// [두 가지 설정] 디스코드의 서버 설정·사용자 설정처럼 나눈다. 한 창에 다 넣고 입구를 여러 곳에 두면 어느 단추를 눌러도
//   같은 창이 열려 "작업실 설정은 어디 있지"가 헷갈린다.
//   - 한 창에 묶음 셋: 작업실(작업실·팀원) · 내 계정(프로필·보안·계정·받은 초대·요금제와 결제·사용량·코드 등록) · 앱 설정(알림·모양·…).
//   - scope는 머리 제목·왼쪽 위 카드만 가른다: 작업실 항목을 열면 '작업실 설정', 나머지는 '내 설정'.
//     요금제는 계정 단위라 내 설정에 있다 (내가 대표인 작업실 전부에 적용). 입구는 내 얼굴 단추와 Ctrl+,.
import { Suspense, lazy, useCallback, useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { type Me, type Ws } from '../../core/api';
import { Accessibility, Appearance, Keys, Notifications, Screens, TimePrefs } from './Preferences';
// 큰 항목(계정·팀·결제·사용량·코드·받은 초대)은 그 항목을 열 때 받는다 (#2 — 한 번에 하나만 보이는데 설정창을 열면 다 받았다).
// 앱 설정(Preferences)은 작아서 함께 둔다
const Account = lazy(() => import('../account/Account'));
const Inbox = lazy(() => import('../invitations/Inbox'));
const Redeem = lazy(() => import('./Redeem'));
const Billing = lazy(() => import('../workspaces/Billing'));
const Money = lazy(() => import('../workspaces/Money'));
const Team = lazy(() => import('../workspaces/Team'));
import { SavedContext, SettingsOpenContext, UnsavedContext, type UnsavedEntry } from './unsaved';
import { setQuery } from '../../core/router';
import { SITE } from '../../core/site';
import { Avatar, I, Icon, WsMark } from '../../core/ui';
import { warnBeforeLeave, webOrigin } from '../../core/platform';

type Tab = { key: string; label: string; icon: string; words?: string; group: 'ws' | 'me' | 'app'; manage?: true };

/**
 * 설정 항목. icon은 24칸 선 아이콘 path, words는 검색에 걸리는 다른 말.
 * 앱 전체와 같은 그림이 있는 항목은 공용 I를 쓴다 (팀원 = 팀원 목록의 그 아이콘처럼 "이 그림 = 이 일"이 하나로).
 * 사용량(막대 그래프)·프로필(사람 하나)·모양(팔레트)·접근성·단축키·작업실·받은 초대는 I에 맞는 모양이 없어 여기 그림을 그대로 둔다
 */
const TABS: Tab[] = [
  { key: 'workspace', label: '작업실', group: 'ws', words: '이름 대표 넘기기 지우기 나가기', icon: 'M4 20V9l8-5 8 5v11M9 20v-6h6v6' },
  { key: 'members', label: '팀원', group: 'ws', words: '초대 역할 관리자 내보내기', icon: I.users },
  { key: 'profile', label: '프로필', group: 'me', words: '이름 별명 닉네임 닉 직함 소개 전화번호 연락처 이메일 사진 아바타 프로필사진 UID 번호 초대번호',icon: 'M20 21a8 8 0 0 0-16 0M12 13a5 5 0 1 0 0-10 5 5 0 0 0 0 10' },
  { key: 'security', label: '보안 및 로그인', group: 'me', words: '비밀번호 비번 패스워드 구글 기기 세션 로그아웃', icon: I.shield },
  { key: 'account', label: '계정', group: 'me', words: '이메일 주소 탈퇴', icon: I.mail },
  { key: 'inbox', label: '받은 초대', group: 'me', words: '초대 수락 거절', icon: 'M22 12h-6l-2 3h-4l-2-3H2M5.5 5h13L22 12v6a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2v-6z' },
  // 요금제·사용량·코드는 계정 단위라 내 계정 쪽에 둔다 (내가 대표인 작업실 전부에 적용된다)
  { key: 'billing', label: '요금제와 결제', group: 'me', words: '구독 FREE PRO MAX ENTERPRISE 기업용 카드 결제 해지 영수증 요금 가격 플랜 크레딧', icon: I.receipt },
  { key: 'usage', label: '사용량', group: 'me', words: 'AI 시안 장수 금액 CSV 한도', icon: 'M4 20V10M10 20V4M16 20v-7M22 20H2' },
  { key: 'redeem', label: '코드 등록', group: 'me', words: '프로모션 쿠폰 할인 제품 키 라이선스 시리얼 코드 등록 혜택', icon: I.key },
  { key: 'notifications', label: '알림 메일', group: 'app', words: '메일 이메일 알림 리마인더', icon: I.bell },
  { key: 'appearance', label: '모양', group: 'app', words: '테마 다크 라이트 어둡게 밝게 글자 크기', icon: 'M12 3a9 9 0 1 0 9 9c0-.5-.4-1-1-1h-3a3 3 0 0 1-2-5.2c.4-.4.4-1 0-1.4A9 9 0 0 0 12 3M7.5 11.5h.01M10.5 7.5h.01M15.5 7.5h.01' },
  { key: 'accessibility', label: '접근성', group: 'app', words: '움직임 애니메이션 밑줄 링크', icon: 'M12 6a2 2 0 1 0 0-4 2 2 0 0 0 0 4M5 8l7 1 7-1M12 9v5M9 21l3-7 3 7' },
  { key: 'time', label: '시간과 날짜', group: 'app', words: '12시간 24시간 오전 오후 달력 요일', icon: I.clock },
  { key: 'screens', label: '화면', group: 'app', words: '처음 화면 시작 보조 패널 사이드 패널 정보 칸 날개', icon: I.monitor },
  { key: 'keys', label: '단축키', group: 'app', words: '키보드 Ctrl K 단축키 도움말', icon: 'M3 6h18v12H3zM7 10h.01M11 10h.01M15 10h.01M7 14h10' },
];

/** 작업실 설정의 항목인지 (작업실 항목이거나 ws-menu) */
const isWsTab = (key: string) => key === 'ws-menu' || TABS.find((t) => t.key === key)?.group === 'ws';

type PanelProps = { tab: string; ws: Ws | null; me: Me; inviteCount: number; onChange: () => Promise<void>; onPick: (workspaceId: string) => void; onLogout: () => void; onGone: () => void };

/**
 * 작업실이 없는데(다 지웠거나 나감, 광고주) 주소가 작업실 설정이면 내 설정으로 바꿔 열지 않고 창을 닫는다.
 * 바꿔 열면 작업실을 지우자마자 엉뚱한 프로필 창이 뜨는 것처럼 보인다 (오래된 메일 링크로 들어와도 같다)
 */
export default function SettingsPanel(props: PanelProps) {
  const orphan = !props.ws && isWsTab(props.tab);
  useEffect(() => {
    if (orphan) setQuery('settings', null);
  }, [orphan]);
  return orphan ? null : <Panel {...props} />;
}

function Panel(props: PanelProps) {
  const { ws, me, inviteCount, onChange, onPick, onLogout, onGone } = props;
  const canManage = ws?.role === 'OWNER' || ws?.role === 'MANAGER';
  // 어느 설정인지는 주소의 항목으로 정한다 (작업실 항목이거나 ws-menu면 작업실 설정)
  const scope: 'ws' | 'me' = ws && isWsTab(props.tab) ? 'ws' : 'me';
  // 작업실 설정과 내 설정은 한 창의 묶음들이다: 톱니와 작업실 ⋯ 어느 쪽으로 열어도 같은 메뉴가 보이고, 연 쪽 묶음만 펼쳐진다
  const tabs = TABS.filter((t) => (t.group !== 'ws' || !!ws) && (!t.manage || canManage));
  const menuKey = scope === 'ws' ? 'ws-menu' : 'menu';
  const listView = props.tab === menuKey; // 폰: 목록만 (넓은 화면에서는 첫 항목을 함께 연다)
  // 메뉴 키(menu·ws-menu)로 열면 연 쪽 묶음의 첫 항목: 톱니로 열었는데 맨 위 작업실 항목이 먼저 보이면 안 된다
  const tab = tabs.find((t) => t.key === props.tab) ?? tabs.find((t) => (scope === 'ws') === (t.group === 'ws')) ?? tabs[0];
  const [q, setQ] = useState('');
  const [opened, setOpened] = useState<string[]>([]); // 손으로 펼친 메뉴 묶음 (지금 화면이 든 묶음은 늘 펼쳐 둔다)
  const box = useRef<HTMLDialogElement>(null);
  const nav = useRef<HTMLElement>(null);

  // ---------- 저장하지 않은 변경 (디스코드식 알림 줄) ----------
  const entries = useRef(new Map<string, UnsavedEntry>());
  const [hasDirty, setHasDirty] = useState(false);
  const register = useCallback((id: string, entry: UnsavedEntry | null) => {
    if (entry) entries.current.set(id, entry);
    else entries.current.delete(id);
    setHasDirty([...entries.current.values()].some((e) => e.dirty));
  }, []);
  const [nudge, setNudge] = useState(0); // 저장하지 않은 채 나가려 한 횟수: 바뀔 때마다 줄을 흔든다
  const [reset, setReset] = useState(0); // 되돌리기: 내용을 새로 그려 처음 값으로
  const [saving, setSaving] = useState(false);
  const [savedAt, setSavedAt] = useState(0); // 방금 저장함 알림
  /** 저장하지 않은 변경이 있으면 막고 줄을 흔든다, 아니면 바로 */
  const guard = (go: () => void) => (hasDirty ? setNudge((n) => n + 1) : go());
  const saveAll = async () => {
    setSaving(true);
    let ok = true;
    for (const e of entries.current.values()) if (e.dirty) ok = (await e.save()) && ok; // 하나가 실패해도 나머지는 저장하고, 실패한 칸은 칸 안에 이유가 보인다
    setSaving(false);
    if (ok) setSavedAt(Date.now());
  };
  // 저장하거나 되돌려 고칠 것이 없어지면 흔든 기록도 지운다: 다음에 고칠 때는 평범한 "저장하지 않은 변경" 줄로 시작해야지,
  // 아직 나가려 하지도 않았는데 빨간 경고(role=alert)로 뜨면 안 된다 (디스코드도 나가려 한 그 순간에만 흔든다)
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- 고칠 것이 없어지면 흔든 기록을 지운다 (위 주석)
    if (!hasDirty) setNudge(0);
  }, [hasDirty]);
  const markSaved = useCallback(() => setSavedAt(Date.now()), []);
  useEffect(() => {
    if (!savedAt) return;
    const t = setTimeout(() => setSavedAt(0), 2500);
    return () => clearTimeout(t);
  }, [savedAt]);
  const close = () => guard(() => setQuery('settings', null));
  const open = (key: string) => key !== props.tab && guard(() => setQuery('settings', key));
  /**
   * 다른 작업실의 작업실 설정으로 (탈퇴 안내의 "대표 넘기기"에서). 작업실을 먼저 바꾸고(pickWs가 홈으로 보내며 주소를 바꿀 수 있다)
   * 그 뒤 바뀐 주소에 settings=workspace를 붙인다. 저장하지 않은 변경이 있으면 open과 같이 막는다
   */
  const openWs = (id: string) =>
    guard(() => {
      if (id !== ws?.id) onPick(id);
      setQuery('settings', 'workspace');
    });
  useEffect(() => {
    if (!hasDirty) return;
    // 창·탭을 닫거나 새로고침하면 브라우저가 묻는다 (core/platform.ts: 데스크톱 앱에서는 걸지 않는다)
    return warnBeforeLeave();
  }, [hasDirty]);
  // 기존 저장 줄 정책은 유지하고, 브라우저/Electron 뒤로·앞으로도 같은 경로로 보호한다.
  useNavigationGuard(hasDirty,
    to => to.pathname !== location.pathname || to.searchParams.get('settings') !== props.tab,
    () => setNudge(n => n + 1));

  // ---------- 열기·닫기 ----------
  useEffect(() => {
    const d = box.current!;
    const prev = document.activeElement as HTMLElement | null;
    d.showModal();
    // 처음 포커스: 지금 항목 (폰 목록 화면이면 목록의 첫 항목) — 화면 읽기 프로그램이 어디에 있는지 바로 알린다
    (nav.current?.querySelector<HTMLElement>('[role=tab][tabindex="0"]') ?? d).focus();
    document.documentElement.style.overflow = 'hidden'; // 뒤 화면이 같이 스크롤되지 않게 (스크롤은 html이 한다)
    return () => {
      document.documentElement.style.overflow = '';
      if (d.open) d.close();
      // 닫으면 연 단추로 돌아간다. 홈 '팀원 초대'처럼 여는 사이 화면이 다시 그려져 그 단추가 DOM에서 빠졌으면
      // 같은 class를 가진 새 단추로 간다 (안 그러면 포커스가 body로 사라져 키보드 사용자가 처음부터 다시 찾아야 한다)
      if (prev?.isConnected) prev.focus();
      else if (prev?.classList.length) document.querySelector<HTMLElement>('.' + [...prev.classList].map((c) => CSS.escape(c)).join('.'))?.focus();
    };
  }, []);

  // 항목이 바뀌면 내용 맨 위로. 폰에서 ‹ 뒤로 목록에 돌아오면 방금 보던 항목에 포커스 (어디서 왔는지 잃지 않게)
  const lastTab = useRef(tab.key);
  useEffect(() => {
    box.current?.querySelector('.prefs__body')?.scrollTo({ top: 0 });
    if (listView) nav.current?.querySelector<HTMLElement>(`#prefs-tab-${lastTab.current}`)?.focus();
    else lastTab.current = tab.key;
  // eslint-disable-next-line react-hooks/exhaustive-deps -- 항목(props.tab)이 바뀔 때만 돈다: listView·tab.key는 그때의 값을 읽는다
  }, [props.tab]);

  // ---------- 찾기 ----------
  const needle = q.trim().toLowerCase();
  const shown = needle ? tabs.filter((t) => `${t.label} ${t.words ?? ''}`.toLowerCase().includes(needle)) : tabs;
  const groups = [
    { key: 'ws', title: '작업실' },
    { key: 'me', title: '내 계정' },
    { key: 'app', title: '앱 설정' },
  ] as const;
  // 목록의 탭 정거장: 지금 항목이 보이면 그것, 찾기로 가려졌으면 첫 결과
  const stop = shown.some((t) => t.key === tab.key) && !listView ? tab.key : shown[0]?.key;
  const focusTab = (key: string | undefined) => key && nav.current?.querySelector<HTMLElement>(`#prefs-tab-${key}`)?.focus();
  const onSearchKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Escape' && q) {
      e.preventDefault(); // 창의 cancel(닫기)로 가지 않게: 찾는 말부터 지운다
      setQ('');
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      focusTab(shown[0]?.key);
    } else if (e.key === 'Enter' && !e.nativeEvent.isComposing && shown[0]) {
      // 한글 조합을 끝내는 Enter로 첫 결과가 열리지 않게 (조합이 끝난 뒤의 Enter만 연다)
      e.preventDefault();
      open(shown[0].key);
      focusTab(shown[0].key);
    }
  };

  // ---------- 세로 탭: ↑↓ Home End로 옮기며 바로 연다 ----------
  const onTabKey = (e: KeyboardEvent<HTMLButtonElement>, key: string) => {
    const keys = shown.map((t) => t.key);
    const i = keys.indexOf(key);
    const next = { ArrowDown: keys[i + 1], ArrowUp: keys[i - 1], Home: keys[0], End: keys[keys.length - 1] }[e.key];
    if (e.key === 'ArrowUp' && i === 0) {
      e.preventDefault();
      nav.current?.querySelector<HTMLElement>('.prefs__search input')?.focus(); // 맨 위에서 ↑ = 찾기로
      return;
    }
    if (!next) return;
    e.preventDefault();
    focusTab(next);
    open(next);
  };

  const item = (t: Tab) => {
    const selected = t.key === tab.key && !listView;
    return (
      <button
        key={t.key}
        type="button"
        role="tab"
        id={`prefs-tab-${t.key}`}
        aria-selected={selected}
        aria-controls="prefs-panel"
        tabIndex={t.key === stop ? 0 : -1}
        className="prefs__item"
        onClick={() => open(t.key)}
        onKeyDown={(e) => onTabKey(e, t.key)}
      >
        <Icon d={t.icon} />
        <span className="menu__text">{t.label}</span>
        {t.key === 'inbox' && inviteCount > 0 && (
          <span className="count-badge">
            {inviteCount}
            <span className="visually-hidden">개</span>
          </span>
        )}
        <span className="prefs__chev" aria-hidden="true">
          <Icon d={I.chevronRight} />
        </span>
      </button>
    );
  };

  return (
    <UnsavedContext.Provider value={register}>
      <SavedContext.Provider value={markSaved}>
      <SettingsOpenContext.Provider value={open}>
      <dialog
        ref={box}
        className="prefs__dialog"
        aria-labelledby="prefs-title"
        data-view={listView ? 'list' : 'detail'}
        onCancel={(e) => {
          e.preventDefault(); // 브라우저가 바로 닫지 않게: 주소를 바꿔 닫는다 (뒤로 가기·저장하지 않은 변경 확인이 같은 길을 탄다)
          close();
        }}
        // 바깥(어두운 바탕)을 누르면 닫는다. 창 테두리 밖의 점만 바깥으로 본다 (창 안에서 누른 채 끌어 바깥에서 뗀 경우는 닫지 않는다)
        onMouseDown={(e) => {
          if (e.target !== e.currentTarget) return;
          const r = e.currentTarget.getBoundingClientRect();
          if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) close();
        }}
      >
        <div className="prefs__head">
          <button type="button" className="icon-btn prefs__back" onClick={() => guard(() => setQuery('settings', menuKey))} aria-label="설정 목록으로">
            <Icon d={I.chevronLeft} />
          </button>
          <h2 id="prefs-title" className="prefs__title">
            {scope === 'ws' ? '작업실 설정' : '내 설정'}
            <span className="prefs__crumb">{tab.label}</span>
          </h2>
          {/* 디스코드처럼 동그란 닫기 단추와 ESC 표시 */}
          <button type="button" className="esc-btn" onClick={close} aria-label="설정 닫기" aria-keyshortcuts="Escape">
            <span className="esc-btn__ring" aria-hidden="true">
              <Icon d={I.close} />
            </span>
            <span className="esc-btn__key" aria-hidden="true">
              ESC
            </span>
          </button>
        </div>
        <nav className="prefs__nav" aria-label="설정 항목" ref={nav}>
          <div className="prefs__navin">
            {/* 맨 위: 내 설정이면 나(사진·이름·이메일, 누르면 프로필), 작업실 설정이면 작업실(아이콘·이름, 누르면 작업실) */}
            {scope === 'ws' && ws ? (
              <button type="button" className="prefs__me" onClick={() => open('workspace')} aria-label={`작업실 열기: ${ws.name}`}>
                <span className="ws-tile prefs__ws">
                  <WsMark ws={ws} />
                </span>
                <span className="prefs__who" aria-hidden="true">
                  <b>{ws.name}</b>
                  <span>작업실 설정</span>
                </span>
              </button>
            ) : (
              <button type="button" className="prefs__me" onClick={() => open('profile')} aria-label={`프로필 열기: ${me.nickname ?? me.name}, ${me.email}`}>
                <Avatar name={me.nickname ?? me.name} src={me.avatar} size={48} />
                <span className="prefs__who" aria-hidden="true">
                  <b>{me.nickname ?? me.name}</b>
                  <span>{me.email}</span>
                </span>
              </button>
            )}
            <div className="prefs__search" role="search">
              <Icon d={I.search} />
              <input type="search" value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={onSearchKey} placeholder="설정 찾기" aria-label="설정 찾기" aria-describedby="prefs-found" />
            </div>
            <p id="prefs-found" className="visually-hidden" role="status">
              {needle ? (shown.length ? `${shown.length}개 찾음. 아래 화살표로 고르고 Enter로 열어요.` : '맞는 설정이 없어요.') : ''}
            </p>
            {groups.map((g) => {
              const list = shown.filter((t) => t.group === g.key);
              // 메뉴가 16줄이라 작은 화면에서 잘렸다: 지금 화면이 없는 묶음은 접어 두고 제목을 눌러 편다 (찾는 중에는 모두 편다)
              const open = !!needle || list.some((t) => t.key === tab.key) || opened.includes(g.key);
              return (
                list.length > 0 && (
                  <div key={g.key} className="prefs__block">
                    <button
                      type="button"
                      className="prefs__group prefs__group--toggle"
                      id={`prefs-group-${g.key}`}
                      aria-expanded={open}
                      onClick={() => setOpened((o) => (o.includes(g.key) ? o.filter((k) => k !== g.key) : [...o, g.key]))}
                    >
                      {g.title}
                      <Icon d={I.chevronDown} />
                    </button>
                    {open && (
                      <div role="tablist" aria-orientation="vertical" aria-labelledby={`prefs-group-${g.key}`}>
                        {list.map(item)}
                      </div>
                    )}
                  </div>
                )
              );
            })}
            {shown.length === 0 && (
              <p className="muted prefs__none" aria-hidden="true">
                '{q.trim()}'에 맞는 설정이 없어요.
              </p>
            )}
            {scope === 'me' && (
              <>
                <hr />
                <button type="button" className="prefs__item prefs__item--danger" onClick={() => guard(onLogout)}>
                  <Icon d={I.logout} />
                  로그아웃
                </button>
              </>
            )}
            {/* 사이트 안내: 앱 틀은 본문 아래 안내(웹사이트 바닥글)를 두지 않아 디스코드처럼 설정 목록 맨 아래에 둔다.
                처리방침은 굵게 (개인정보 보호법). 사업자 정보는 core/site.ts 한 곳에서 (전자상거래법 표시 사항, 처음 화면은 Landing이 보인다) */}
            <div className="prefs__about">
              <nav aria-label="사이트 정보">
                {/* 새 탭: 같은 탭으로 열면 설정창이 닫혀 보던 화면을 잃는다 (Account.tsx Consent와 같은 원칙) */}
                <a onClick={externalLinkClick} href={`${webOrigin()}/help`} target="_blank" rel="noreferrer">도움말</a>
                <a onClick={externalLinkClick} href={`${webOrigin()}/terms`} target="_blank" rel="noreferrer">이용약관</a>
                <a onClick={externalLinkClick} href={`${webOrigin()}/privacy`} target="_blank" rel="noreferrer">
                  <b>개인정보 처리방침</b>
                </a>
              </nav>
              <address>
                {SITE.TEMP && <span className="chip chip--small">임시</span>} {SITE.company} · 대표 {SITE.ceo}
                <br />
                사업자등록번호 {SITE.bizNo}
                <br />
                통신판매업 {SITE.mailOrderNo}
                <br />
                {SITE.address}
                <br />
                {SITE.email} · {SITE.phone}
              </address>
              <span>© {new Date().getFullYear()} Scenarié</span>
            </div>
          </div>
        </nav>
        <div className="prefs__body" role="tabpanel" id="prefs-panel" aria-labelledby={`prefs-tab-${tab.key}`}>
          <div className="prefs__content" key={`${tab.key}-${reset}`}>
            <Suspense
              fallback={
                <div className="skeleton" aria-busy="true" aria-label="불러오는 중">
                  <span />
                  <span />
                  <span />
                </div>
              }
            >
            {(tab.key === 'workspace' || tab.key === 'members') && ws && <Team ws={ws} me={me} part={tab.key} onChange={onChange} />}
            {tab.key === 'usage' && <Money part="usage" />}
            {tab.key === 'billing' && <Billing />}
            {(tab.key === 'profile' || tab.key === 'security' || tab.key === 'account') && <Account me={me} onChange={onChange} onLogout={onGone} part={tab.key} open={open} openWs={openWs} />}
            {tab.key === 'inbox' && <Inbox onChange={onChange} onPick={onPick} />}
            {tab.key === 'redeem' && <Redeem />}
            {tab.key === 'notifications' && <Notifications me={me} />}
            {tab.key === 'appearance' && <Appearance />}
            {tab.key === 'accessibility' && <Accessibility />}
            {tab.key === 'time' && <TimePrefs />}
            {tab.key === 'screens' && <Screens />}
            {tab.key === 'keys' && <Keys />}
            </Suspense>
          </div>
        </div>
        {(hasDirty || savedAt > 0) && (
          <div className={`unsaved${hasDirty ? '' : ' unsaved--done'}`} key={nudge} data-nudged={nudge > 0 && hasDirty ? '' : undefined}>
            <p className="unsaved__text" role={nudge > 0 && hasDirty ? 'alert' : 'status'}>
              {!hasDirty ? '저장했어요.' : nudge > 0 ? '저장하거나 되돌린 뒤에 나갈 수 있어요.' : '저장하지 않은 변경이 있어요.'}
            </p>
            {hasDirty && (
              <>
                <button type="button" className="text-btn" onClick={() => setReset((r) => r + 1)} disabled={saving}>
                  <Icon d={I.undo} />
                  되돌리기
                </button>
                <button type="button" className="btn btn--small unsaved__save" onClick={() => void saveAll()} aria-busy={saving} disabled={saving}>
                  <Icon d={I.save} />
                  {saving ? '저장하는 중' : '변경 저장'}
                </button>
              </>
            )}
          </div>
        )}
      </dialog>
      </SettingsOpenContext.Provider>
      </SavedContext.Provider>
    </UnsavedContext.Provider>
  );
}
