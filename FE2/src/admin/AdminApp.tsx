// 관리자 화면의 틀: 로그인 쪽 화면(로그인·첫 관리자·비밀번호·2단계 인증 등록, Auth.tsx) | (사이드바 + 본문).
// 처음 열면 내 정보(GET /api/auth/me)를 읽어 어느 화면인지 정한다: 401이면 관리자가 0명인지 보고 '첫 관리자 만들기' 또는 로그인.
// 메뉴는 내 역할이 볼 수 있는 화면만 보인다 (session.ts PAGE_ROLES, 서버 역할 표와 같게).
// 사이드바·버튼·상자 모양은 사용자 앱(FE2)의 app.css를 그대로 쓴다: 운영자가 두 화면을 오가도 같은 서비스로 보이고,
// 디자인을 고칠 때 한 곳만 고치면 된다. 사용자 API를 부르는 FE2 화면(SideNav 등)은 가져오지 않고 core 조각만 쓴다.
import { Component, Suspense, lazy, startTransition, useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import logo from '../assets/logo.svg';
import { Dialog, ErrorLine, I, Icon, IconButton } from '../core/ui';
import { ApiError } from '../core/api';
import { AUTH_EVENT, admin } from './api';
import { BootstrapScreen, LoginScreen, PasswordFields, PasswordScreen, ProfileFields, TotpSetupScreen } from './Auth';
import { canSee, MeContext, ROLE_LABEL, type Me } from './session';
import { Shortcuts } from '../shell/Shortcuts';
// 화면들은 열 때 받는다: 로그인·2단계 인증 화면만 보는 동안에는 화면 코드를 받지 않고, 한 화면을 열 때도 그 화면 조각만 받는다
// 조각을 못 받으면(배포 뒤 예전 탭이 사라진 조각 이름을 찾을 때) 한 번만 새로고침한다: 관리자 앱에는 오류 경계가 없어
// 그대로 두면 화면 전체가 하얗게 지워진다. 표시는 받기에 성공하면 지워, 같은 탭의 다음 배포에서도 다시 한 번 새로고침한다
const RELOADED = 'admin-chunk-reloaded';
const page = (load: () => Promise<{ default: () => ReactNode }>) =>
  lazy(() =>
    load().then(
      (m) => {
        try { sessionStorage.removeItem(RELOADED); } catch { /* 저장소를 막은 브라우저: 표시 없이 넘어간다 */ }
        return m;
      },
      (e) => {
        try {
          if (sessionStorage.getItem(RELOADED)) throw e; // 새로고침해도 못 받으면 되풀이하지 않는다
          sessionStorage.setItem(RELOADED, '1');
        } catch { throw e; }
        location.reload();
        return new Promise<never>(() => {});
      },
    ),
  );
const Admins = page(() => import('./pages/Admins'));
const Audit = page(() => import('./pages/Audit'));
const Overview = page(() => import('./pages/Overview'));
const Users = page(() => import('./pages/Users'));
const Workspaces = page(() => import('./pages/Workspaces'));
const Codes = page(() => import('./pages/Codes'));
const Plans = page(() => import('./pages/Plans'));
const AiModels = page(() => import('./pages/AiModels'));
const Billing = page(() => import('./pages/Billing'));
const Errors = page(() => import('./pages/Errors'));
const ShareLinks = page(() => import('./pages/ShareLinks'));
const Emergency = page(() => import('./pages/Emergency'));
const Notices = page(() => import('./pages/Notices'));
const Reports = page(() => import('./pages/Reports'));

// 화면 위치는 주소의 # 뒤에 둔다 (#/users). 왜 #: vite 개발 서버(admin.html)와 관리자 서버(index.html) 어디서 열어도
// 새로고침·뒤로 가기가 그대로 되고, 서버의 SPA 되돌림(fallback)에 기대지 않아도 된다
// 메뉴는 세 묶음으로 접고 편다 (운영 / 관리자 / 설정). 펼친 상태는 이 기기에 기억하고, 지금 화면이 든 묶음은 늘 펼친다
type Group = 'ops' | 'admin' | 'settings';
const GROUPS: { key: Group; label: string }[] = [
  { key: 'ops', label: '운영' },
  { key: 'admin', label: '관리자' },
  { key: 'settings', label: '설정' },
];
const PAGES: { key: string; group: Group; en: string; label: string; icon: string; view: () => ReactNode }[] = [
  { key: 'overview', group: 'ops', en: 'Overview', label: '개요', icon: I.home, view: () => <Overview /> },
  { key: 'users', group: 'ops', en: 'Users', label: '사용자', icon: I.users, view: () => <Users /> },
  { key: 'workspaces', group: 'ops', en: 'Workspaces', label: '작업실', icon: I.grid, view: () => <Workspaces /> },
  { key: 'billing', group: 'ops', en: 'Billing', label: '결제', icon: 'M2 6h20v12H2zM2 10h20M6 15h4', view: () => <Billing /> },
  { key: 'codes', group: 'ops', en: 'Codes', label: '코드', icon: I.key, view: () => <Codes /> },
  { key: 'shares', group: 'ops', en: 'Share links', label: '공유 링크', icon: I.link, view: () => <ShareLinks /> },
  { key: 'notices', group: 'ops', en: 'Site notices', label: '사이트 공지', icon: I.bell, view: () => <Notices /> },
  { key: 'reports', group: 'ops', en: 'Reports', label: '신고', icon: I.flag, view: () => <Reports /> },
  { key: 'admins', group: 'admin', en: 'Admins', label: '관리자', icon: I.shield, view: () => <Admins /> },
  { key: 'audit', group: 'admin', en: 'Audit', label: '감사 기록', icon: I.list, view: () => <Audit /> },
  { key: 'errors', group: 'admin', en: 'Errors', label: '오류', icon: I.flag, view: () => <Errors /> },
  { key: 'plans', group: 'settings', en: 'Plans', label: '요금제', icon: I.tag, view: () => <Plans /> },
  { key: 'models', group: 'settings', en: 'AI models', label: 'AI 모델', icon: I.sparkles, view: () => <AiModels /> },
  { key: 'emergency', group: 'settings', en: 'Emergency', label: '긴급 설정', icon: 'M12 9v4M12 17h.01M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z', view: () => <Emergency /> },
];

/**
 * 관리자 화면 하나의 렌더 오류를 그 자리에서 보여 주는 경계 (예: 응답 모양이 어긋나 목록이 배열이 아닐 때).
 * 없으면 React가 앱 전체를 내려 사이드바까지 빈 화면이 되고, 다른 메뉴를 눌러도 새로 고침 전까지 돌아오지 않았다
 */
class PageBoundary extends Component<{ children: ReactNode }, { error: string | null }> {
  state = { error: null as string | null };
  static getDerivedStateFromError(e: unknown) {
    return { error: e instanceof Error ? e.message : String(e) };
  }
  render() {
    if (this.state.error === null) return this.props.children;
    return (
      <div className="container stack-lg">
        <div className="notice notice--error" role="alert">
          <p>이 화면을 여는 중에 문제가 생겼어요. 다른 메뉴는 그대로 쓸 수 있어요.</p>
          <p className="muted admin-mono">{this.state.error}</p>
          <button type="button" className="btn btn--quiet btn--small" onClick={() => location.reload()}>
            <Icon d={I.refresh} />
            새로 고침
          </button>
        </div>
      </div>
    );
  }
}

const NAV_KEY = 'scenarie.admin.nav';
function useNavOpen() {
  const [closed, setClosed] = useState<Group[]>(() => {
    try {
      return JSON.parse(localStorage.getItem(NAV_KEY) ?? '[]') as Group[];
    } catch {
      return [];
    }
  });
  const toggle = (g: Group) =>
    setClosed((c) => {
      const next = c.includes(g) ? c.filter((x) => x !== g) : [...c, g];
      try {
        localStorage.setItem(NAV_KEY, JSON.stringify(next));
      } catch {
        /* 기억만 못 할 뿐 지금은 접힌다 */
      }
      return next;
    });
  return { closed, toggle };
}

// '#/codes/key'처럼 화면 안의 탭이 뒤에 붙을 수 있어 첫 조각만 화면 이름으로 본다 (탭은 그 화면이 읽는다)
const readHash = () => location.hash.replace(/^#\/?/, '').split('/')[0] || 'overview';

function useHash() {
  const [h, setH] = useState(readHash);
  useEffect(() => {
    const on = () => {
      // 전환으로 바꾼다: 다음 화면 조각을 받는 동안 빈 칸 대신 지금 화면을 그대로 둔다 (처음 여는 화면만 아래 Suspense의 빈 자리를 본다)
      startTransition(() => setH(readHash()));
      document.getElementById('main')?.scrollTo({ top: 0 });
    };
    addEventListener('hashchange', on);
    return () => removeEventListener('hashchange', on);
  }, []);
  return h;
}

// 밝게·어둡게: 사용자 앱의 ModeToggle은 계정 설정 API(/me/preferences)에 저장해 여기서 쓸 수 없다. 이 기기에만 기억한다
const THEME_KEY = 'scenarie.admin.theme';
export function applyTheme() {
  let t: string | null = null;
  try {
    t = localStorage.getItem(THEME_KEY);
  } catch {
    /* 저장소가 막힌 창: 기기 설정을 따른다 */
  }
  if (t === 'dark' || t === 'light') document.documentElement.dataset.mode = t;
}
const shownDark = () =>
  (document.documentElement.dataset.mode ?? (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light')) === 'dark';

function ThemeToggle() {
  const [dark, setDark] = useState(shownDark);
  const label = dark ? '밝게 보기' : '어둡게 보기';
  const flip = () => {
    const next = dark ? 'light' : 'dark';
    document.documentElement.dataset.mode = next;
    try {
      localStorage.setItem(THEME_KEY, next);
    } catch {
      /* 기억만 못 할 뿐 지금 화면은 바뀐다 */
    }
    setDark(!dark);
  };
  return (
    <button type="button" className="icon-btn" onClick={flip} aria-pressed={dark} aria-label={label} data-tip={label}>
      {/* 해 모양은 icons.ts에 없어 사용자 앱(NavTools ModeToggle)과 같은 원+빛살을 그린다 */}
      {dark ? (
        <svg className="icon" viewBox="0 0 24 24" aria-hidden="true">
          <circle cx="12" cy="12" r="4" />
          <path d="M12 2.5v2M12 19.5v2M2.5 12h2M19.5 12h2M5.3 5.3l1.4 1.4M17.3 17.3l1.4 1.4M5.3 18.7l1.4-1.4M17.3 6.7l1.4-1.4" />
        </svg>
      ) : (
        <Icon d={I.moon} />
      )}
    </button>
  );
}

type Boot =
  | { at: 'loading' }
  | { at: 'error'; message: string }
  | { at: 'login' }
  | { at: 'bootstrap'; tokenConfigured: boolean }
  | { at: 'in'; me: Me };

/** 내 정보 → 어느 화면인지. 401이면 관리자가 0명인지 물어 첫 관리자 만들기 또는 로그인 */
async function boot(): Promise<Boot> {
  try {
    return { at: 'in', me: await admin.get<Me>('/auth/me') };
  } catch (e) {
    if (!(e instanceof ApiError) || e.status !== 401) throw e;
  }
  const b = await admin.get<{ needed: boolean; tokenConfigured: boolean }>('/auth/bootstrap');
  return b.needed ? { at: 'bootstrap', tokenConfigured: b.tokenConfigured } : { at: 'login' };
}

const logout = () => admin.post('/auth/logout').catch(() => undefined);

export default function AdminApp() {
  const [state, setState] = useState<Boot>({ at: 'loading' });
  // 한 화면의 요청 여러 개가 함께 401을 받으면 AUTH_EVENT도 여러 번 온다: 이미 읽는 중이면 그 한 번으로 묶는다 (내 정보 요청이 몰리지 않게)
  const pending = useRef<Promise<void> | null>(null);
  const recheck = useCallback(() => {
    if (pending.current) return;
    pending.current = boot()
      .then(setState, (e: unknown) =>
        setState({ at: 'error', message: e instanceof ApiError ? e.message : '관리자 서버에 연결하지 못했어요. 서버가 켜져 있는지 확인해 주세요.' }),
      )
      .finally(() => (pending.current = null));
  }, []);
  useEffect(() => {
    recheck();
    // 어느 요청이든 세션이 끝났거나(401) 먼저 할 일이 생기면(비밀번호·2단계 인증) 내 정보부터 다시 읽는다
    addEventListener(AUTH_EVENT, recheck);
    return () => removeEventListener(AUTH_EVENT, recheck);
  }, [recheck]);
  const signIn = (me: Me) => setState({ at: 'in', me });
  // 로그아웃 전에 시작한 읽기가 있으면 끝나길 기다렸다가 새로 읽는다: 그 결과(로그인 상태)로 묶이면 로그아웃이 안 된 것처럼 보인다
  const signOut = () =>
    void logout().then(async () => {
      await pending.current;
      recheck();
    });

  switch (state.at) {
    case 'loading':
      return <main className="sheet-page" id="main" aria-busy="true" />;
    case 'error':
      return (
        <main className="sheet-page" id="main">
          <div className="sheet stock">
            <ErrorLine text={state.message} />
            <button type="button" className="btn btn--quiet" onClick={recheck}>
              다시 시도
            </button>
          </div>
        </main>
      );
    case 'login':
      return <LoginScreen onIn={signIn} />;
    case 'bootstrap':
      return <BootstrapScreen tokenConfigured={state.tokenConfigured} onIn={signIn} />;
  }
  const me = state.me;
  if (me.mustChangePassword) return <PasswordScreen me={me} onDone={signIn} onLogout={signOut} />;
  if (!me.totpEnabled) return <TotpSetupScreen me={me} onDone={signIn} onLogout={signOut} />;
  return (
    <MeContext.Provider value={me}>
      <Shell me={me} onMe={signIn} onLogout={signOut} />
    </MeContext.Provider>
  );
}

function Shell({ me, onMe, onLogout }: { me: Me; onMe: (me: Me) => void; onLogout: () => void }) {
  const hash = useHash();
  const [drawer, setDrawer] = useState(false);
  const [pw, setPw] = useState(false);
  // eslint-disable-next-line react-hooks/set-state-in-effect -- 화면(hash)이 바뀌면 서랍을 닫는다
  useEffect(() => setDrawer(false), [hash]);
  const pages = PAGES.filter((p) => canSee(me.role, p.key));
  // 볼 수 없는 화면 주소로 들어오면(북마크 등) 볼 수 있는 첫 화면으로
  const now = pages.find((p) => p.key === hash) ?? pages[0];
  const nav = useNavOpen();
  // Ctrl/⌘+K: 화면 이름으로 찾아 옮기는 작은 창 (사용자 앱의 '프로젝트로 이동'과 같은 키)
  const [jump, setJump] = useState(false);
  const [jq, setJq] = useState('');
  const found = pages.filter((p) => `${p.label} ${p.en}`.toLowerCase().includes(jq.trim().toLowerCase()));
  const closeJump = () => (setJump(false), setJq(''));
  return (
    <div className="shell admin">
      {/* 관리자 앱은 주소의 # 뒤를 화면 이름으로 쓴다(#/users) → href="#main"이면 화면이 바뀌어 버린다. 커서만 본문으로 옮긴다 */}
      <a
        className="skip"
        href="#/"
        onClick={(e) => {
          e.preventDefault();
          document.getElementById('main')?.focus();
        }}
      >
        본문으로 건너뛰기
      </a>
      {/* 관리자 단축키: Ctrl+K 이동, j/k 목록, / 찾기, Ctrl+/ 도움말 (core/shortcuts.ts의 admin 표시만) */}
      <Shortcuts admin actions={{ jump: () => setJump(true) }} />
      <Dialog open={jump} title="화면으로 이동" onClose={closeJump}>
        <form
          className="stack"
          onSubmit={(e) => {
            e.preventDefault();
            if (!found[0]) return;
            location.hash = `#/${found[0].key}`;
            closeJump();
          }}
        >
          <input className="input" type="search" aria-label="화면 찾기" placeholder="화면 이름 (Enter로 맨 위 열기)" value={jq} onChange={(e) => setJq(e.target.value)} autoFocus />
          <ul className="plain stack-sm" data-keylist>
            {found.map((p) => (
              <li key={p.key}>
                <a href={`#/${p.key}`} className="side__item" onClick={closeJump}>
                  <Icon d={p.icon} />
                  <span className="side__label">{p.label}</span>
                </a>
              </li>
            ))}
          </ul>
        </form>
      </Dialog>
      <div className="sidenav" data-drawer={drawer ? 'open' : undefined}>
        {/* 좁은 화면(60rem 이하): 사용자 앱처럼 위 얇은 막대의 ☰로 목록을 서랍으로 꺼낸다 */}
        <header className="mobilebar">
          <IconButton icon={I.menu} label="메뉴 열기" onClick={() => setDrawer(true)} aria-expanded={drawer} aria-controls="side-menu" />
          <span className="mobilebar__title">{now.label}</span>
        </header>
        <button type="button" className="scrim" onClick={() => setDrawer(false)} aria-label="메뉴 닫기" tabIndex={drawer ? 0 : -1} />
        <aside id="side-menu" className="side" aria-label="메뉴">
          <a href="#/overview" className="side__home admin-brand" aria-label="관리자 개요">
            <span className="admin-brand__mark" aria-hidden="true"><Icon d={I.grid} /></span>
            <span className="admin-brand__name"><img src={logo} alt="" width={136} height={27} className="side__logo" /><span>관리 콘솔</span></span>
          </a>
          <hr className="side__rule" />
          <nav className="side__list" aria-label="화면">
            {GROUPS.map((g) => {
              const items = pages.filter((p) => p.group === g.key);
              if (!items.length) return null;
              const open = now.group === g.key || !nav.closed.includes(g.key);
              return (
                <div key={g.key} className="admin-navgroup">
                  <button
                    type="button"
                    className="admin-navgroup__head"
                    aria-expanded={open}
                    aria-controls={`nav-${g.key}`}
                    disabled={now.group === g.key}
                    onClick={() => nav.toggle(g.key)}
                  >
                    {g.label}
                    <Icon d={I.chevronDown} />
                  </button>
                  <div id={`nav-${g.key}`} hidden={!open}>
                    {items.map((p) => (
                      <a key={p.key} href={`#/${p.key}`} className="side__item" aria-current={p.key === now.key ? 'page' : undefined}>
                        <Icon d={p.icon} />
                        <span className="side__label">{p.label}</span>
                        <span className="admin-en" aria-hidden="true">
                          {p.en}
                        </span>
                      </a>
                    ))}
                  </div>
                </div>
              );
            })}
          </nav>
          <div className="side__me admin-me">
            <span className="admin-me__who">
              <b>{me.name}</b>
              <span className={`admin-role admin-role--${me.role.toLowerCase()}`}>{ROLE_LABEL[me.role]}</span>
            </span>
            <span className="admin-me__tools">
              <ThemeToggle />
              <IconButton icon={I.key} label="내 계정 (아이디·비밀번호)" onClick={() => setPw(true)} />
              <IconButton icon={I.logout} label="로그아웃" onClick={onLogout} />
            </span>
          </div>
        </aside>
      </div>
      <main className="main" id="main" tabIndex={-1}>
        <header className="admin-topbar">
          <div className="admin-topbar__path"><span>관리 콘솔</span><Icon d={I.chevronRight} /><strong>{now.label}</strong></div>
          <button type="button" className="admin-topbar__search" aria-label="화면 검색" onClick={() => setJump(true)}><Icon d={I.search} /><span>화면 검색</span><kbd aria-hidden="true">Ctrl K</kbd></button>
        </header>
        {/* 사용자 앱(App.tsx Boot)과 같은 빈 자리: 사이드바는 그대로 있고 본문만 잠깐 비어 있다 */}
        <Suspense fallback={<div className="boot" aria-busy="true" aria-label="여는 중" />}>
          {/* 화면 하나가 렌더 중 멈춰도 관리자 앱 전체가 빈 화면이 되지 않게 본문만 감싼다. key로 화면을 옮기면 오류 상태가 풀린다 */}
          <PageBoundary key={now.key}>
            <div className="container stack-lg" data-keylist>{now.view()}</div>
          </PageBoundary>
        </Suspense>
      </main>
      {/* 내 계정: 아이디·연락용 이메일과 비밀번호를 한 창에서 (로그인은 아이디로 한다) */}
      <Dialog open={pw} title="내 계정" onClose={() => setPw(false)}>
        <div className="stack">
          <ProfileFields me={me} onDone={onMe} />
          <h3>비밀번호 바꾸기</h3>
          <p className="muted">비밀번호를 바꾸면 다른 기기에서는 모두 로그아웃돼요.</p>
          <PasswordFields submitLabel="바꾸기" onCancel={() => setPw(false)} onDone={(m) => (onMe(m), setPw(false))} />
        </div>
      </Dialog>
    </div>
  );
}
