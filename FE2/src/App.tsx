import { startPresence } from './core/presence';
import { Suspense, lazy, useEffect, useRef, useState, type ReactNode } from 'react';
import { ApiError, SIGNED_OUT_EVENT, api, logout, refreshStatus, signedInHint, type Invitation, type Me } from './core/api';
import Auth, { EmailLink, oauthError } from './domains/auth/Auth';
import { Shortcuts } from './shell/Shortcuts';
import { CreateWorkspace } from './domains/projects/CreateForms';
import { loadPrefs, resetPrefs, usePrefs } from './core/prefs';
import SideNav from './shell/SideNav';
import { go, guardAction, goAfterCommit, setLinkIntent, settingsUrl, useLocation } from './core/router';
import { I, Icon } from './core/ui';
import { LISTS_EVENT, onRealtime, startRealtime, stopRealtime } from './core/realtime';
import { MEMBERSHIP_EVENT } from './core/membership';

// 홈에 바로 필요 없는 화면은 열 때 받는다: 첫 화면 JS를 줄인다 (Auth는 구글 콜백 주소를 시작할 때 읽어야 해서 그대로 둔다)
const InviteLinkPage = lazy(() => import('./domains/workspaces/InviteLinkPage').then((m) => ({ default: m.InviteLinkPage })));
const InvitationPage = lazy(() => import('./domains/invitations/InvitationPage'));
// 홈(위젯 포함)과 오른쪽 날개도 따로 받는다 (#2 — 로그인 안 한 방문자도 로그인 뒤 화면 코드를 받았다).
// 로그인 흔적이 있으면 앱 코드를 읽자마자 홈 조각을 받기 시작해 refresh·/me와 함께 받는다 (그리기 직전에 받으면 왕복 하나가 늘어난다)
const loadHome = () => import('./domains/home/Home');
const Home = lazy(loadHome);
const Wing = lazy(() => import('./shell/Wing'));
import ProfileCardLayer from './core/ProfileCard';
if (signedInHint()) void loadHome().catch(() => undefined);
const loadProject = () => import('./domains/projects/Project');
const ProjectPage = lazy(loadProject);
// 프로젝트 링크에 마우스를 올리면(또는 포커스) 화면 조각과 프로젝트 데이터를 미리 받는다 (#6-1).
// 데이터는 10초 안에 그 화면이 같은 주소를 부를 때 한 번만 쓰인다 (api.prefetch) — 클릭 전 0.1~0.3초를 벌어 첫 왕복을 숨긴다
setLinkIntent((to) => {
  const m = /^\/projects\/([^/?#]+)/.exec(to);
  if (!m) return;
  void loadProject().catch(() => undefined);
  api.prefetch(`/projects/${m[1]}`, true); // 누를지 모르는 링크라 낮은 우선순위
});
const SettingsPanel = lazy(() => import('./domains/settings/SettingsPanel'));
const Shared = lazy(() => import('./domains/share-links/Shared'));
const Legal = lazy(() => import('./domains/legal/Legal'));
const loadLanding = () => import('./domains/landing/Landing');
const Landing = lazy(loadLanding);
// 로그인 흔적이 없는 방문자의 첫 화면은 소개라, 앱 코드를 읽자마자 소개 조각도 받기 시작한다 (#4 — 예전엔 refresh 응답 뒤에야 받기 시작했다)
if (location.pathname === '/' && !signedInHint()) void loadLanding().catch(() => undefined);
const Help = lazy(() => import('./domains/landing/Help'));
// 작업실 홈·프로젝트 목록도 열 때 받는다 (홈(/)이 첫 화면이라 둘은 한 번 더 눌러야 나온다).
// 받는 함수를 따로 두어, 로그인 뒤 한가할 때 미리 받아 둘 때(아래 preload)와 lazy가 같은 조각을 쓴다
const loadDashboard = () => import('./domains/home/Dashboard');
const loadProjectList = () => import('./domains/projects/ProjectList');
const Dashboard = lazy(loadDashboard);
const ProjectList = lazy(loadProjectList);

const Boot = () => <div className="boot" aria-busy="true" aria-label="여는 중" />;
/** 틀(사이드바) 안 화면 조각을 받는 동안: 빈 칸 대신 공용 Loaded와 같은 뼈대 (사이드바는 그대로 있어 화면 전체를 비우지 않는다) */
const PageWait = () => (
  <div className="container">
    <div className="skeleton" aria-busy="true" aria-label="불러오는 중">
      <span />
      <span />
      <span />
    </div>
  </div>
);

// 마지막 작업실 기억은 계정마다 따로: 한 키를 같이 쓰면 다음에 로그인한 사람이 앞 사람이 마지막에 연 작업실로 열렸다 (#11-6)
const wsKey = (userId: string) => `scenarie.workspace:${userId}`;

/** 브라우저에 기억한 마지막 워크스페이스 (없거나 저장소가 막혀 있으면 첫 번째) */
function rememberedWorkspace(me: Me) {
  let id: string | null = null;
  try {
    id = localStorage.getItem(wsKey(me.id));
  } catch {
    /* 사생활 보호 창 등: 기억 없이 첫 번째 */
  }
  return me.workspaces.find((w) => w.id === id) ?? me.workspaces[0] ?? null;
}

export default function App() {
  const { path, query } = useLocation();
  // undefined = 확인 중, null = 로그인 안 됨, 'offline' = 서버에 닿지 못함 (쿠키가 살아 있을 수 있어 로그인 화면을 띄우지 않는다)
  const [me, setMe] = useState<Me | null | undefined | 'offline'>(undefined);
  const [wsId, setWsId] = useState<string | null>(null);
  // 로그아웃·세션 끝·탈퇴 공통 정리 (#11-5·6): 앞 사람의 주소(?settings=…·보던 프로젝트), 이 기기 설정, 고른 작업실을 남기지 않는다.
  // 남기면 다음에 로그인한 사람이 앞 사람의 설정창·프로젝트 주소('볼 수 없어요')로 들어가고 시작 화면 설정도 무시됐다
  const endSession = () => {
    resetPrefs();
    setWsId(null);
    setMe(null);
    goAfterCommit('/', true);
  };
  const [inviteCount, setInviteCount] = useState(0);
  // 탭에 돌아올 때마다 1씩 오른다: 날개·왼쪽 목록이 이 값을 deps에 넣어 다시 받는다 (슬랙·리니어처럼 돌아오면 숫자를 새로)
  const [fresh, setFresh] = useState(0);
  const signedIn = !!me && me !== 'offline';
  // 로그인한 동안 접속 신호(1분마다)를 보낸다: 친구·동료에게 활동·자리 비움이 보인다 (core/presence.ts)
  useEffect(() => (signedIn ? startPresence() : undefined), [signedIn]);

  /** 계정의 개인화 설정을 받아 건다. 앱을 막 열어 홈(/)에 있으면 설정의 처음 화면으로 (받지 못하면 이 기기 값대로 그냥 연다) */
  const startScreen = () =>
    loadPrefs()
      .then((p) => {
        if (p.start === 'projects' && location.pathname === '/' && !location.search) go('/projects', true);
      })
      .catch(() => undefined);

  const loadInvites = () => api.get<Invitation[]>('/me/invitations').then((l) => setInviteCount(l.length)).catch(() => undefined);
  /** 계정 정보를 다시 받아 건다. 받은 값을 돌려줘 새 작업실 만들기(created)가 새로 생긴 작업실을 찾는다 */
  const fetchMe = async () => {
    const m = await api.get<Me>('/me');
    setMe(m);
    setWsId((cur) => (m.workspaces.some((w) => w.id === cur) ? cur : rememberedWorkspace(m)?.id ?? null));
    // 받은 초대 수는 여기서 다시 받지 않는다: loadMe는 설정을 저장할 때마다 불려 그때마다 /me/invitations가 헛나갔다.
    // 로그인할 때(아래 signedIn effect)·실시간 'invitation' 신호·탭 복귀가 맞춘다
    return m;
  };
  // 화면들에 넘기는 쪽은 Promise<void>를 받는다
  const loadMe = () => fetchMe().then(() => undefined);

  /**
   * 앱을 열 때 로그인 상태를 확인한다. 구글 로그인 성공 콜백도 여기서 끝난다: BE가 refresh 쿠키를 구워 두었으므로 refresh로 토큰을 받는다.
   * 쿠키가 없거나 거절됐을 때만 로그인 화면으로 보낸다. 와이파이가 끊겼거나 서버가 재시작 중(5xx)이면 쿠키는 멀쩡할 수 있으니
   * 'offline'으로 두고 다시 시도하게 한다 (로그아웃된 줄 알고 다시 로그인하지 않게)
   */
  const boot = () =>
    // 이 기기에서 로그인한 적이 없으면(표시 없음) refresh를 보내지 않는다: 늘 401이라 로그인 안 한 방문자 콘솔에 빨간 줄이 하나씩 남았다.
    // 구글 로그인에서 돌아온 순간(/oauth/callback)은 BE가 막 refresh 쿠키를 구워 두어 표시가 없어도 꼭 보낸다
    (signedInHint() || location.pathname.startsWith('/oauth/') ? refreshStatus() : Promise.resolve<'signed-out'>('signed-out')).then((r) => {
      // 로그인이 확인되면 첫 화면에 곧 필요한 것들을 /me와 함께 동시에 보낸다 (BE#13 부팅 왕복 줄이기).
      // 예전에는 /me → (그다음) /me/preferences 순서로 기다렸고, 요금제 배지·받은 초대도 /me 뒤에야 나갔다.
      // 화면이 같은 주소를 부르면 받아 둔 응답을 쓴다 (api.ts prefetch, 10초 안·한 번만)
      if (r === 'ok') for (const p of ['/me/preferences', '/me/license', '/me/invitations']) api.prefetch(p);
      return r === 'ok'
        ? loadMe()
            .then(startScreen)
            .catch((e) => setMe(e instanceof ApiError && e.status === 401 ? null : 'offline'))
        : setMe(r === 'offline' ? 'offline' : null);
    });
  const retry = () => {
    setMe(undefined);
    boot();
  };

  useEffect(() => {
    boot();
  // eslint-disable-next-line react-hooks/exhaustive-deps -- 앱을 열 때 한 번만 로그인 상태를 확인한다 (boot는 매 렌더 새로 만들어진다)
  }, []);
  // 연결이 끊겨 있던 동안에는 브라우저가 다시 온라인이 되면 스스로 다시 시도한다 (디스코드의 "연결 중"처럼)
  useEffect(() => {
    if (me !== 'offline') return;
    addEventListener('online', retry);
    return () => removeEventListener('online', retry);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- retry는 매 렌더 새 함수라 me가 'offline'으로 바뀔 때만 다시 붙인다
  }, [me]);
  // 서버가 세션을 끝냈으면(다른 기기에서 비밀번호 변경 등) 로그인 화면으로: 아래 signedIn effect 정리가 실시간 연결·초대 수도 닫는다
  useEffect(() => {
    const off = () => endSession();
    addEventListener(SIGNED_OUT_EVENT, off);
    return () => removeEventListener(SIGNED_OUT_EVENT, off);
  }, []);
  // 로그인한 동안만 실시간 연결을 연다 (로그아웃하면 닫는다: 서버는 열린 연결을 스스로 끊지 않는다). 받은 초대가 바뀌면 숫자를 바로 다시 받는다
  useEffect(() => {
    if (!signedIn) return;
    startRealtime();
    loadInvites(); // 로그인한 첫 순간 (앱을 열 때·로그인 폼·초대 링크에서 들어올 때 모두)
    const off = onRealtime('invitation', () => void loadInvites());
    // 미리 받아 두기: 첫 화면을 다 그린 뒤 작업실 홈·프로젝트 목록 조각을 받아 둔다. 처음 누를 때 뼈대가 보이는 시간을 없앤다
    // 프로젝트 화면 조각도 같이 미리 받는다 (#6-1): 목록에서 처음 누를 때 조각(26KB gzip)을 받는 왕복이 사라진다
    const pre = setTimeout(() => void loadDashboard().then(loadProjectList).then(loadProject).catch(() => undefined), 2000);
    return () => {
      off();
      clearTimeout(pre);
      stopRealtime();
      setInviteCount(0); // 로그아웃 뒤 로그인 화면 탭 제목에 앞 계정의 (n)이 남지 않게
    };
  }, [signedIn]);
  // 탭에 돌아오면 받은 초대 수와 날개·목록 숫자를 다시 받는다: 켜 둔 동안 온 새 초대·다른 사람의 변경이 보이게
  useEffect(() => {
    if (!signedIn) return;
    const onShow = () => {
      if (document.visibilityState !== 'visible') return;
      setFresh((n) => n + 1);
      loadInvites();
    };
    document.addEventListener('visibilitychange', onShow);
    // 같은 화면에서 한 승인·수령은 path도 탭 복귀도 없어 날개 '내 차례'가 새로 고침 전까지 남는다. 그 결정 뒤에도 다시 읽힌다
    const onLists = () => setFresh((n) => n + 1);
    window.addEventListener(LISTS_EVENT, onLists);
    // 소속이 바뀌면(초대 수락·내보내짐 등, core/membership.ts) 작업실 목록(계정 정보)과 사이드바·날개를 함께 다시 읽는다
    const onMembership = () => {
      void loadMe();
      setFresh((n) => n + 1);
    };
    window.addEventListener(MEMBERSHIP_EVENT, onMembership);
    return () => {
      document.removeEventListener('visibilitychange', onShow);
      window.removeEventListener(LISTS_EVENT, onLists);
      window.removeEventListener(MEMBERSHIP_EVENT, onMembership);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- loadMe는 렌더마다 새로 만들어지지만 하는 일(/me 다시 받기)은 같다: 로그인 상태가 바뀔 때만 다시 건다
  }, [signedIn]);
  // 탭 제목: 화면과 작업실 이름을 붙여 여러 탭·방문 기록을 구분하고, 받은 초대가 있으면 앞에 (n)을 단다.
  // 프로젝트 상세는 그 화면이 제목을 받은 뒤 프로젝트 이름으로 다시 바꾼다 (여기서는 받기 전 자리 값만).
  // 그래서 상세 화면에서는 들어올 때 한 번만 쓴다: 초대 수·계정 정보가 바뀔 때마다 다시 쓰면 상세가 정한 프로젝트 이름을 덮어쓴다
  const titled = useRef('');
  useEffect(() => {
    if (path.startsWith('/projects/') && titled.current === path) return;
    if (signedIn) titled.current = path; // 로그인 확인 전(작업실 이름 없음)에 쓴 값은 한 번으로 치지 않는다
    // 약관·도움말·로그인은 작업실과 상관없는 화면: 작업실 이름을 붙이면 그 작업실 화면처럼 읽힌다
    const wsName = signedIn && !['/', '/terms', '/privacy', '/help', '/login'].includes(path) ? (me as Me).workspaces.find((w) => w.id === wsId)?.name : undefined;
    const screen = path.startsWith('/projects')
      ? '프로젝트'
      : path === '/workspaces/new'
        ? '새 작업실'
        : path.startsWith('/invitations/')
          ? '초대'
          : path === '/workspace'
            ? '작업실 홈'
            : path === '/terms'
              ? '이용약관'
              : path === '/privacy'
              ? '개인정보 처리방침'
              : path === '/login'
              ? (query.get('mode') === 'signup' ? '가입' : '로그인')
              : path === '/help'
              ? '도움말'
              : signedIn
              ? '홈'
              : '';
    const name = [screen, wsName].filter(Boolean).join(' · ');
    document.title = `${inviteCount ? `(${inviteCount}) ` : ''}${name ? `${name} — ` : ''}Scenarié`;
    // mode도 deps에: /login에서 로그인↔가입만 바꾸면 path가 같아 제목이 '로그인'에 머문다
  // eslint-disable-next-line react-hooks/exhaustive-deps -- 제목은 주소·모드·작업실·초대 수가 바뀔 때만 다시 쓴다 (query·signedIn은 path·me에서 나온 값)
  }, [path, query.get('mode'), me, wsId, inviteCount]);
  const prefs = usePrefs();
  // 데스크톱 앱처럼 Ctrl+, (맥 ⌘,)로 어디서든 설정을 연다
  // 착지는 얼굴 단추와 같게 (받은 초대가 있으면 'inbox'): 얼굴 단추가 aria-keyshortcuts로 이 키를 같은 동작이라고 알리니,
  // 키와 단추가 다른 칸을 열면 화면 읽기 사용자에게 거짓말이 된다
  // 키 판정은 shell/Shortcuts.tsx(로그인한 화면에만 뜬다 → 로그아웃 화면에서 settings가 붙던 #11-5도 그대로 막힌다)
  const openSettings = () => {
    if (!new URLSearchParams(location.search).has('settings')) go(settingsUrl(inviteCount > 0 ? 'inbox' : 'menu'));
  };
  // 메일의 작업실 링크(/workspaces/:id/members): 그 작업실을 고르고 설정창의 같은 항목을 연다.
  //   요금제·사용량 메일은 계정 단위라 바로 /?settings=billing|usage로 온다 (작업실을 고를 일이 없다)
  // members는 홈 '빠른 만들기'의 팀원 초대: 작업실 홈으로 옮기지 않고 홈 위에 그 작업실의 설정창을 띄우려고 같은 길을 쓴다
  const mailLink = /^\/workspaces\/([^/]+)\/(members)$/.exec(path);
  useEffect(() => {
    if (!signedIn || !mailLink) return;
    // 내가 속하지 않은 작업실(탈퇴·다른 계정·삭제)이면 설정창을 열지 않는다: 지금 고른 다른 작업실의 숫자를 메일 속 작업실로 오해하지 않게
    if (!(me as Me).workspaces.some((w) => w.id === mailLink[1])) return go('/?notice=ws-missing', true);
    // eslint-disable-next-line react-hooks/set-state-in-effect -- 메일 링크 주소에서 작업실을 한 번 고르고 바로 다른 주소로 옮긴다
    setWsId(mailLink[1]);
    const month = query.get('month');
    const members = query.get('members');
    go(`/?settings=${mailLink[2]}${month ? `&month=${encodeURIComponent(month)}` : ''}${members === 'invite' ? '&members=invite' : ''}`, true);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- 메일 링크는 주소(path)나 로그인(me)이 바뀔 때만 처리한다 (mailLink·query는 path에서 나온 값)
  }, [me, path]);
  // 로그인한 채 /login(즐겨찾기, 들어온 뒤 뒤로 가기)에 오면 홈으로: 그대로 두면 /login 주소에 홈이 그려지고, 거기서 로그아웃하면 소개 대신 로그인 폼이 뜬다
  useEffect(() => {
    if (signedIn && (path === '/login' || path === '/signup')) go('/', true);
  }, [signedIn, path]);

  // 로그인 없이 여는 화면 (메일·공유 링크)
  if (path.startsWith('/shared/')) return <Frame><Shared key={path} token={path.split('/')[2]} /></Frame>;
  // 약관: 가입 전에 읽어야 하므로 로그인 확인을 기다리지 않는다 (가입 화면의 '보기'가 새 탭으로 연다)
  if (path === '/terms' || path === '/privacy') return <Frame><Legal kind={path === '/terms' ? 'terms' : 'privacy'} /></Frame>;
  // 도움말: 가입 전에도, 쓰다가 막혀서도 읽는다. 약관처럼 로그인 확인을 기다리지 않는다
  if (path === '/help') return <Frame><Help /></Frame>;
  if (['/verify-email', '/reset-password', '/confirm-email-change'].includes(path))
    return <Frame><EmailLink kind={path.slice(1)} token={query.get('token') ?? ''} /></Frame>;

  // 이 기기에서 로그인한 흔적이 없는 첫 방문자는 refresh 응답을 기다리지 않고 소개부터 그린다 (#4 — 랜딩 LCP의 대부분이 이 대기였다).
  // refresh는 뒤에서 계속 돈다: 쿠키가 살아 있으면(다른 탭에서 로그인 등) 응답이 오는 대로 앱으로 바뀐다
  if (me === undefined && path === '/' && !query.toString() && !signedInHint())
    return (
      <Frame>
        <Landing />
      </Frame>
    );
  if (me === undefined) return <Boot />;
  if (me === 'offline')
    return (
      <Frame>
        <div className="container">
          <div className="notice notice--error" role="alert">
            <p>서버에 연결하지 못했어요. 인터넷 연결을 확인하고 다시 해 주세요.</p>
            <button type="button" className="btn btn--quiet" onClick={retry}>
              <Icon d={I.refresh} />
              다시 불러오기
            </button>
          </div>
        </div>
      </Frame>
    );
  if (me === null)
    return (
      <Frame>
        {path.startsWith('/invitations/') ? (
          // 들어오기 전 초대 링크: 주소를 그대로 두고 초대 안내와 로그인 폼을 함께 보인다. 들어오면 loadMe가 me를 채워 아래 수락 화면으로 이어진다
          <InvitationPage key={path} token={path.split('/')[2]} me={null} onSignedIn={loadMe} onDone={() => undefined} onSwitch={async () => undefined} />
        ) : (
          // 소개(Landing)는 꾸밈 없는 '/'에서만: ?mode=forgot 같은 주소는 Auth가 받아야 한다 (구글 콜백의 오류·가입 동의는 Auth.tsx가 주소를 /login으로 둔다).
          // 그 밖의 주소(/login, 로그인이 필요한 화면)는 모두 로그인 폼
          path === '/' && !query.toString() ? (
            <Landing />
          ) : (
            // /login에서 들어오면 주소를 홈으로 바꾼다 (startScreen이 '/'에서만 처음 화면 설정을 따르므로 먼저 옮긴다)
            <Auth onDone={() => loadMe().then(() => location.pathname === '/login' && go('/', true)).then(startScreen)} initialError={oauthError} />
          )
        )}
      </Frame>
    );

  if (mailLink || path === '/login') return <Boot />;
  const ws = me.workspaces.find((w) => w.id === wsId) ?? null;
  const pickWs = (id: string) => {
    // 이미 고른 작업실이어도 홈 카드에서 누르면 그 작업실 홈으로는 간다 (작업실이 하나면 늘 이 경우라 눌러도 안 움직였다)
    if (id === wsId) {
      if (path !== '/projects' && path !== '/workspace') go('/workspace');
      return;
    }
    guardAction(() => {
      setWsId(id);
      try {
        localStorage.setItem(wsKey(me.id), id);
      } catch {
        /* 기억하지 못해도 이번 방문에는 바뀐다 */
      }
      // 모든 프로젝트 목록은 작업실이 바뀌어도 같은 종류의 화면이니 그 자리에 둔다 (리니어가 팀을 바꿔도 뷰를 유지하듯).
      // 그 밖(홈·프로젝트 상세·새 작업실)에서 작업실을 고르면 그 작업실 홈으로 간다 (디스코드에서 서버를 누르면 그 서버로 가듯)
      if (path !== '/projects') go('/workspace');
      });
  };
  /**
   * 새 작업실을 만들면 바로 그 작업실로 바꾼다 (디스코드·슬랙처럼): 목록을 다시 받은 뒤 고른다.
   * 만든 폼(CreateWorkspace)이 id를 넘기지 않아도 되게, 다시 받은 목록에서 만들기 전에 없던 작업실을 찾는다
   */
  const created = async () => {
    const had = new Set(me.workspaces.map((w) => w.id));
    const made = (await fetchMe()).workspaces.find((w) => !had.has(w.id));
    if (made) pickWs(made.id);
  };
  const signOut = () => logout().then(endSession);
  // 탈퇴 뒤: 서버 계정은 이미 없지만 이 탭의 토큰·세션 번호도 비운다 (예전엔 setMe(null)만 해 메모리에 남았다)
  const gone = () => logout().then(endSession);

  // 초대 화면은 작업실 고르기(pickWs)·로그아웃(signOut)을 쓰므로 둘을 만든 뒤에 그린다 (const라 앞에서 부르면 아직 없다)
  if (path.startsWith('/invitations/'))
    return (
      <Frame>
        <InvitationPage
          key={path}
          token={path.split('/')[2]}
          me={me}
          onSignedIn={loadMe}
          onDone={async (r) => {
            await loadMe();
            void loadInvites(); // 수락·거절로 받은 초대가 하나 줄었다 (실시간 신호가 끊겨 있어도 맞게)
            // 광고주 초대는 그 프로젝트로, 팀 초대는 그 작업실로 바로 옮겨 간다 (디스코드가 수락한 서버를 바로 여는 것처럼). 거절이면 홈으로
            if (r?.projectId) go(`/projects/${r.projectId}`);
            else if (r?.workspaceId) pickWs(r.workspaceId);
            else go('/');
          }}
          onSwitch={signOut}
        />
      </Frame>
    );

  // 다시 쓰는 작업실 초대 링크 /invite/:code (디스코드 초대 링크). 들어오면 목록을 다시 받고 그 작업실을 고른다
  if (path.startsWith('/invite/'))
    return (
      <Frame>
        <InviteLinkPage key={path} code={path.split('/')[2]} onJoined={async (wid) => (await loadMe(), pickWs(wid))} />
      </Frame>
    );

  let page;
  if (path.startsWith('/projects/')) page = <ProjectPage id={path.split('/')[2]} me={me} />;
  else if (path === '/projects') page = <ProjectList me={me} ws={ws} onCreated={created} onListChanged={() => setFresh((n) => n + 1)} />;
  else if (path === '/workspaces/new')
    page = (
      <div className="container">
        <CreateWorkspace onDone={created} />
      </div>
    );
  else if (path === '/workspace') page = <Dashboard me={me} ws={ws} />;
  // 홈: 작업실 하나가 아니라 나를 기준으로 (모든 작업실 + 광고주로 받은 프로젝트)
  else page = <Home me={me} onOpenWs={pickWs} onCreatedWs={created} />;


  return (
    <div className="shell">
      <a className="skip" href="#main">
        본문으로 건너뛰기
      </a>
      {/* 사람 카드 층: data-person이 붙은 이름·얼굴 어디서든 (로그인한 앱에만. 관리자 앱에는 없다) */}
      <ProfileCardLayer />

      <SideNav me={me} ws={ws} path={path} fresh={fresh} inviteCount={inviteCount} onPick={pickWs} />
      {/* 키보드 단축키 (core/shortcuts.ts 목록, Ctrl+/ 도움말). 로그인한 화면에만 둔다 */}
      <Shortcuts actions={{ settings: openSettings }} />

      <main id="main" className="main" tabIndex={-1}>
        {/* 메일 링크의 작업실에 들어가 있지 않을 때 (위 mailLink): 다른 화면으로 옮기면 주소에서 빠지며 사라진다 */}
        {query.get('notice') === 'ws-missing' && (
          <div className="container">
            <p className="notice" role="status">
              이 작업실에 들어가 있지 않아요. 로그인한 계정을 확인해 주세요.
            </p>
          </div>
        )}
        <Suspense fallback={<PageWait />}>
        {/* 날개: 작업실이 있는 사람에게 넓은 화면 오른쪽에 붙는다 (홈은 자체 옆 칸이 있어 빼고, 설정 > 화면에서 끌 수 있다).
            프로젝트 상세에서도 뺀다: 광고주로 받은 다른 팀 프로젝트를 열면 날개의 내 작업실 마감·소식이 그 프로젝트 것처럼 섞여 읽힌다.
            상세는 이미 그 프로젝트의 마감·소식을 담고 있어 날개가 없어도 잃는 게 없다 */}
        {ws && path !== '/' && path !== '/workspace' && !path.startsWith('/projects/') && prefs.wing ? (
          <div className="with-wing">
            {/* 목록 조각을 받는 동안에도 날개는 먼저 그린다: 바깥 Suspense에 맡기면 날개까지 함께 비었다 */}
            <div className="with-wing__main">
              <Suspense fallback={<PageWait />}>{page}</Suspense>
            </div>
            <Suspense fallback={null}>
              <Wing ws={ws} meUid={me.uid} fresh={fresh} />
            </Suspense>
          </div>
        ) : (
          page
        )}
        </Suspense>
      </main>

      {/* 설정창 조각을 받는 동안은 아무것도 그리지 않는다 (받으면 마운트되며 showModal로 열린다) */}
      {query.get('settings') && (
        <Suspense fallback={null}>
          <SettingsPanel tab={query.get('settings')!} ws={ws} me={me} inviteCount={inviteCount} onChange={loadMe} onPick={pickWs} onLogout={signOut} onGone={gone} />
        </Suspense>
      )}
    </div>
  );
}

/** 틀(작업실 줄·옆 목록) 밖 화면: 로그인·공유·메일 링크. 화면 안 칸이 본문 폭(@container)으로 접히게 감싼다. */
function Frame({ children }: { children: ReactNode }) {
  return (
    <div className="frame">
      <Suspense fallback={<Boot />}>{children}</Suspense>
    </div>
  );
}
