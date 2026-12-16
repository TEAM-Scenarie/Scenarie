import { Suspense, lazy, useEffect, useRef, useState, type ReactNode } from 'react';
import { API, ApiError, api, login, setToken } from '../../core/api';
import logo from '../../assets/logo.svg';
import googleLogo from '../../assets/google.svg';
import { Link, replaceCurrentURL } from '../../core/router';
import { Dialog, ErrorLine, Field, I, Icon, Sheet, useAction } from '../../core/ui';
import { isDesktop, oauthLinkClick } from '../../core/platform';

// 약관 본문은 가입 동의의 '보기'를 눌렀을 때만 받는다: 바로 가져오면 긴 약관 글이 첫 화면 묶음(entry)에 같이 실린다.
// Auth 자체는 바로 불러야 한다 (구글 로그인에서 돌아온 주소를 읽고 replaceState로 지우는 일을 처음 그릴 때 한다)
const LegalBody = lazy(() => import('../legal/Legal').then((m) => ({ default: m.LegalBody })));

/** 구글 로그인 실패 코드별 안내 (API 문서 "소셜 로그인") */
const OAUTH_ERRORS: Record<string, string> = {
  OAUTH_CANCELLED: '구글 로그인을 그만두셨어요.',
  OAUTH_STATE_MISMATCH: '시간이 너무 지났어요. 처음부터 다시 해 주세요.',
  OAUTH_FAILED: '구글과 연결하지 못했어요. 다시 해 주세요.',
  EMAIL_REQUIRED: '구글 계정의 이메일을 받지 못했어요. 다시 해 주세요.',
  EMAIL_ALREADY_EXISTS: '같은 이메일로 만든 계정이 있어요. 이메일과 비밀번호로 들어와 주세요.',
  ACCOUNT_UNAVAILABLE: '지금은 쓸 수 없는 계정이에요.',
  PROVIDER_ALREADY_LINKED: '이 계정에는 다른 구글 계정이 이어져 있어요. 그 구글 계정이나 이메일로 들어와 주세요.',
};

// 구글을 다녀온 뒤 돌아올 곳. 같은 탭이라 sessionStorage에 둔다.
// 초대 링크의 로그인(여기 rememberReturn)과 설정의 구글 다시 확인(account 도메인이 rememberSettingsReturn으로 '/?settings=…'를 적음)이 같은 열쇠를 쓴다
const RETURN_KEY = 'scenarie.oauthReturn';
function rememberReturn(to: string | null = location.pathname.startsWith('/invitations/') ? location.pathname : null) {
  try {
    if (to) sessionStorage.setItem(RETURN_KEY, to);
    else sessionStorage.removeItem(RETURN_KEY);
  } catch {
    /* 저장소가 막힌 창: 홈으로 돌아온다 */
  }
}
/** 설정의 구글 다시 확인(account 도메인 Reauth)이 돌아올 설정 항목을 적는다. takeReturn이 받는 모양('/?settings=…')과 열쇠를 이 파일 한 곳에 둔다 */
export const rememberSettingsReturn = (tab: string) => rememberReturn(`/?settings=${tab}`);
function takeReturn(fallback: string): string {
  try {
    const to = sessionStorage.getItem(RETURN_KEY);
    sessionStorage.removeItem(RETURN_KEY);
    // 남이 심은 값으로 다른 사이트(//…)나 엉뚱한 화면으로 보내지 않게 초대 경로와 설정 항목 모양만 받는다
    return to && /^\/(invitations\/[^/?#]+|\?settings=[a-z-]+)$/.test(to) ? to : fallback;
  } catch {
    return fallback;
  }
}

/** 구글 계정 잇기(mode=link)에서 돌아온 결과. 설정의 구글 항목(account 도메인)이 한 번 꺼내 보여 준다 */
export type OAuthLinkResult = { linked: boolean; error: string };

// 콜백 주소(/oauth/callback)는 앱이 열릴 때 한 번만 읽는다 (StrictMode의 두 번 실행에서 주소를 먼저 지운 쪽만 값을 갖지 않게).
// 로그인 실패는 로그인 폼에, 잇기 결과는 설정에 보여야 해서 따로 나눠 둔다. App이 주소를 읽기 전, 이 모듈을 읽을 때 돌아갈 곳으로 바꾼다
// signup: 처음 보는 구글 계정(mode=signup). 계정은 아직 없고 BE가 HttpOnly 쿠키(oauth_signup)에 10분짜리 대기 가입 표를 구워 두었다.
// 동의 화면은 Auth가 그린다: 초대 링크에서 시작했으면 돌아온 초대 화면(InvitationPage → Auth)에서도 같은 동의 화면이 떠서 가입 뒤 바로 수락으로 이어진다
function readOAuthCallback(): { login: string; link: OAuthLinkResult | null; signup: boolean } {
  if (location.pathname !== '/oauth/callback') return { login: '', link: null, signup: false };
  const q = new URLSearchParams(location.search);
  const code = q.get('error');
  if (q.get('mode') === 'link') {
    // 잇기는 로그인한 채 설정에서 시작한다: 돌아올 곳이 없으면 구글 항목이 있는 설정 보안으로
    replaceCurrentURL(takeReturn('/?settings=security'));
    return { login: '', link: { linked: q.get('linked') === 'true', error: code ? (OAUTH_ERRORS[code] ?? '구글 계정을 잇지 못했어요.') : '' }, signup: false };
  }
  const signup = q.get('mode') === 'signup';
  // 실패·가입 동의는 '/'가 아니라 '/login'으로: '/'는 소개(Landing) 자리라서, 화면 고르기를 모듈 값에 기대면
  // 값을 내리는 순간(가입 취소, 오류를 한 번 보인 뒤) App이 Auth를 소개로 바꿔 버린다. 주소가 화면을 정하게 둔다
  replaceCurrentURL(takeReturn(code || signup ? '/login' : '/'));
  return { login: code ? (OAUTH_ERRORS[code] ?? '구글 로그인을 하지 못했어요.') : '', link: null, signup };
}
const callback = readOAuthCallback();
// let: Auth가 한 번 보인 뒤 비운다 (ES 모듈 바인딩이라 가져간 쪽도 빈 값을 본다). 비우지 않으면 로그아웃해 다시 뜬 로그인 폼에 지난 구글 오류가 또 나온다
export let oauthError = callback.login;
export const oauthLink = callback.link;

/**
 * 약관·개인정보 동의 두 칸과 '모두 동의'. 이메일 가입과 구글 가입 동의 화면이 같이 쓴다 (BE는 둘 다 agreeTerms·agreePrivacy가 true여야 받는다).
 * '보기'는 새 탭: 이 탭에서 열면 쓰던 가입 폼(이름·비밀번호)이 사라진다
 */
function Consent({ terms, privacy, onChange }: { terms: boolean; privacy: boolean; onChange: (terms: boolean, privacy: boolean) => void }) {
  // '보기'는 페이지 이동이 아니라 떠 있는 창: 약관 주소로 옮겨 갔다 뒤로 오면 가입 모드·입력이 사라져 로그인 화면으로 밀렸다
  const [reading, setReading] = useState<'terms' | 'privacy' | null>(null);
  const agree = () => {
    if (reading === 'terms') onChange(true, privacy);
    if (reading === 'privacy') onChange(terms, true);
    setReading(null);
  };
  return (
    <fieldset className="auth__consent">
      <Dialog open={reading !== null} title={reading === 'terms' ? '이용약관' : '개인정보 수집·이용'} onClose={() => setReading(null)}>
        <div className="legal-float">
          <Suspense fallback={<p className="muted" aria-busy="true">불러오는 중이에요.</p>}>{reading && <LegalBody kind={reading} />}</Suspense>
        </div>
        <div className="actions">
          <button type="button" className="btn" onClick={agree}>
            <Icon d={I.check} />
            동의해요
          </button>
        </div>
      </Dialog>
      <legend className="visually-hidden">약관 동의</legend>
      <label className="check auth__all">
        <input type="checkbox" checked={terms && privacy} onChange={(e) => onChange(e.target.checked, e.target.checked)} />
        모두 동의해요
      </label>
      <div className="auth__consent-row">
        <label className="check">
          <input type="checkbox" checked={terms} onChange={(e) => onChange(e.target.checked, privacy)} />
          [필수] 이용약관 동의
        </label>
        <button type="button" className="text-btn" onClick={() => setReading('terms')}>
          보기
        </button>
      </div>
      <div className="auth__consent-row">
        <label className="check">
          <input type="checkbox" checked={privacy} onChange={(e) => onChange(terms, e.target.checked)} />
          [필수] 개인정보 수집·이용 동의
        </label>
        <button type="button" className="text-btn" onClick={() => setReading('privacy')}>
          보기
        </button>
      </div>
    </fieldset>
  );
}

type Mode = 'login' | 'signup' | 'forgot';

// 로그인 실패를 화면 말투(해요체)로. BE 문구('~습니다')가 그대로 보이면 이 줄만 딴 사람이 말하는 것처럼 읽힌다
const LOGIN_ERRORS: Record<string, string> = {
  INVALID_CREDENTIALS: '이메일이나 비밀번호가 맞지 않아요.',
  EMAIL_NOT_VERIFIED: '이메일 인증을 먼저 마쳐 주세요.',
};

type FieldErrors = { name?: string; email?: string; password?: string; password2?: string };

/**
 * 인증 메일 다시 받기 잠금 남은 초 (BE는 1분 안 재발송을 무시해서 그 사이 누르면 헛걸음이다).
 * 로그인 폼과 만료된 인증 링크 화면(EmailLink)이 같은 규칙을 쓴다
 */
function useWait() {
  const [wait, setWait] = useState(0);
  useEffect(() => {
    if (wait <= 0) return;
    const t = setTimeout(() => setWait(wait - 1), 1000);
    return () => clearTimeout(t);
  }, [wait]);
  return [wait, setWait] as const;
}

/**
 * 로그인·가입·비밀번호 찾기.
 * initialEmail: 초대 링크처럼 받을 이메일을 아는 곳에서 미리 채운다 (초대받은 이메일로 들어와야 받을 수 있어서).
 * intro: 왼쪽 소개 문장 자리에 대신 보일 내용 (초대 안내)
 */
export default function Auth({
  onDone,
  initialError,
  initialEmail = '',
  intro,
}: {
  onDone: () => Promise<void>;
  initialError: string;
  initialEmail?: string;
  intro?: ReactNode;
}) {
  // 만료된 재설정 링크의 '새 링크 받기'(/login?mode=forgot)로 오면 바로 비밀번호 찾기로, 소개 화면의 '시작하기'(?mode=signup)로 오면 바로 가입으로 연다
  const [mode, setMode] = useState<Mode>(() => {
    // /signup 주소로 들어와도 가입 폼으로 (예전엔 /signup이 로그인 폼을 보여 가입하러 온 사람이 헷갈렸다)
    if (location.pathname === '/signup') return 'signup';
    const m = new URLSearchParams(location.search).get('mode');
    return m === 'forgot' || m === 'signup' ? m : 'login';
  });
  const [email, setEmail] = useState(initialEmail);
  const [password, setPassword] = useState('');
  const [password2, setPassword2] = useState(''); // 가입할 때 비밀번호 한 번 더 (잘못 친 채로 가입하면 바로 '비밀번호 찾기'를 해야 한다)
  const [name, setName] = useState('');
  const [terms, setTerms] = useState(false);
  const [privacy, setPrivacy] = useState(false);
  const agree = terms && privacy;
  // 구글에서 처음 온 사람(mode=signup)이면 로그인 폼 대신 동의 화면. 동의 화면의 '이메일로 들어가기'로 닫을 수 있게 상태로 둔다
  const [googleSignup, setGoogleSignup] = useState(callback.signup);
  const [sent, setSent] = useState('');
  // 칸별 오류: 서버로 보내기 전에 막는다. 서버 검증 오류는 'email은(는)…'처럼 영어 필드명으로 맨 아래 한 줄에 몰려 어느 칸인지 모른다
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  // 고치기 시작한 칸의 오류는 바로 지운다 (다 고쳤는데 빨간 글이 남아 있지 않게)
  const clearField = (k: keyof FieldErrors) => setFieldErrors((f) => (f[k] ? { ...f, [k]: undefined } : f));
  // 인증 메일 다시 받기를 보일지: 오류 문장이 아니라 코드(EMAIL_NOT_VERIFIED)와 가입 성공으로 정한다 (BE 문구가 바뀌어도 그대로)
  const [needVerify, setNeedVerify] = useState(false);
  const [wait, setWait] = useWait();
  const act = useAction();
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    act.setError(initialError);
    oauthError = ''; // 구글 콜백 오류는 한 번만 (StrictMode 두 번째 실행도 이 그림의 initialError를 그대로 쓴다)
  // eslint-disable-next-line react-hooks/exhaustive-deps -- 처음 그릴 때 한 번만: 구글 콜백 오류는 한 번만 보인다
  }, []);
  // 인증 메일 링크는 보통 메일 앱이 새 탭으로 연다: 그 탭에서 인증해도 이 탭은 모른다.
  // 인증을 기다리는 동안 이 창에 돌아오면 다시 들어가기를 누르라고만 알린다 (스스로 로그인을 다시 보내면 실패가 이메일별 실패 횟수 제한에 쌓인다).
  // sent와 따로 둔다: sent를 덮으면 '인증 메일을 (다시) 보냈어요' 안내가 메일 앱에 다녀오는 순간 사라지고, 아직 인증 전인데 마친 것처럼 읽힌다
  const [focusHint, setFocusHint] = useState(false);
  useEffect(() => {
    if (!needVerify || mode !== 'login') return;
    const onFocus = () => setFocusHint(true);
    addEventListener('focus', onFocus);
    return () => removeEventListener('focus', onFocus);
  }, [needVerify, mode]);

  // 모드를 바꾸면 제목에 포커스를 둔다: 누른 버튼이 다른 버튼으로 바뀌며 포커스가 body로 떨어지지 않게, 스크린리더도 바뀐 화면을 읽게.
  // 처음 그릴 때는 건너뛴다 (페이지를 열자마자 포커스를 옮기지 않게)
  const firstRender = useRef(true);
  useEffect(() => {
    if (firstRender.current) firstRender.current = false;
    else heading.current?.focus();
  }, [mode]);
  // 앞 모드의 오류·안내가 새 폼에 남으면 새 폼의 문제처럼 읽힌다
  // 모드를 바꾸면 주소도 맞춘다: ?mode=signup이 남으면 가입을 마치고 로그인 화면이 된 뒤 새로고침했을 때 가입 폼으로 되돌아간다
  const goMode = (m: Mode) => {
    setMode(m);
    // /login에서만: 초대 화면(/invitations/…)도 이 폼을 쓰는데 거기서 주소를 바꾸면 초대를 잃는다
    if (location.pathname === '/login' || location.pathname === '/signup') replaceCurrentURL(m === 'login' ? '/login' : `/login?mode=${m}`);
  };
  const switchMode = (m: Mode) => {
    goMode(m);
    setFieldErrors({});
    act.setError('');
    setSent('');
    setNeedVerify(false);
  };

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    // 빈칸·형식은 보내기 전에 그 칸 아래에서 알린다. 하나라도 있으면 서버에 보내지 않는다
    const fe: FieldErrors = {};
    if (mode === 'signup' && !name.trim()) fe.name = '이름을 적어 주세요.';
    if (!email.trim()) fe.email = '이메일을 적어 주세요.';
    else if (mode !== 'login' && e.currentTarget.querySelector<HTMLInputElement>('input[type="email"]')?.validity.typeMismatch) fe.email = '이메일 형식이 아니에요.';
    if (mode === 'login' && !password) fe.password = '비밀번호를 적어 주세요.';
    if (mode === 'signup' && password.length < 8) fe.password = '비밀번호는 8자 이상이어야 해요.';
    if (mode === 'signup' && password !== password2) fe.password2 = '비밀번호가 서로 달라요.';
    setFieldErrors(fe);
    if (Object.keys(fe).length) {
      const form = e.currentTarget;
      requestAnimationFrame(() => form.querySelector<HTMLInputElement>('[aria-invalid="true"]')?.focus());
      act.setError('');
      return;
    }
    setSent('');
    setNeedVerify(false);
    setFocusHint(false);
    act.run(async () => {
      if (mode === 'login') {
        try {
          await login(email, password);
        } catch (err) {
          setNeedVerify(err instanceof ApiError && err.code === 'EMAIL_NOT_VERIFIED');
          if (err instanceof ApiError && LOGIN_ERRORS[err.code]) throw new ApiError(err.status, err.code, LOGIN_ERRORS[err.code]); // errorText는 ApiError만 문장을 보인다
          throw err;
        }
        await onDone();
      } else if (mode === 'signup') {
        await api.post('/auth/signup', { email, password, name, agreeTerms: terms, agreePrivacy: privacy });
        setSent(`${email}로 인증 메일을 보냈어요. 메일의 링크를 누른 뒤 들어와 주세요.`);
        setNeedVerify(true); // 메일이 오지 않을 때 일부러 로그인을 실패하지 않아도 바로 다시 받게
        setWait(60); // 방금 보냈으니 1분은 BE가 다시 보내지 않는다
        goMode('login');
      } else {
        await api.post('/auth/password/forgot', { email });
        setSent('메일함을 확인해 주세요. 가입된 주소라면 비밀번호를 새로 정하는 링크가 가요.');
        goMode('login');
      }
    });
  };

  const resend = () =>
    act.run(async () => {
      await api.post('/auth/verify-email/resend', { email });
      setSent('인증 메일을 다시 보냈어요. 1분 안에 오지 않으면 한 번 더 눌러 주세요.');
      setWait(60);
    });

  const title = mode === 'login' ? '로그인' : mode === 'signup' ? '처음 오셨나요' : '비밀번호를 잊으셨나요';
  return (
    <main className="auth" id="main">
      <div className="auth__brand">
        {/* 로고는 소개 화면(/)으로: 로그인 폼에서 무엇을 하는 곳인지 다시 보러 갈 길 */}
        <Link to="/">
          <img src={logo} alt="Scenarié 소개" width={240} height={46} />
        </Link>
        {intro ?? <p>제작팀과 광고주가 브리프, AI 시안, 검토, 납품, 견적까지 한곳에서 함께해요.</p>}
      </div>
      {googleSignup ? (
        // 끝나거나 그만두면 모듈 값도 내린다: 나중에 로그아웃해 Auth가 다시 그려질 때 지난 콜백의 동의 화면이 또 뜨지 않게
        <GoogleSignup
          onDone={() => {
            callback.signup = false;
            return onDone();
          }}
          onCancel={() => {
            callback.signup = false;
            setGoogleSignup(false);
          }}
        />
      ) : (
      <form className={mode === 'signup' ? 'auth__card stock auth__card--signup' : 'auth__card stock'} onSubmit={submit} noValidate>
        <h1 ref={heading} tabIndex={-1}>
          {title}
        </h1>
        {mode === 'signup' && (
          <Field label="이름" help="팀원과 광고주에게 표시되는 이름이에요. 10자까지 쓸 수 있어요." error={fieldErrors.name}>
            <input
              className="input"
              name="name"
              autoComplete="name"
              value={name}
              onChange={(e) => {
                setName(e.target.value);
                clearField('name');
              }}
              aria-invalid={!!fieldErrors.name || undefined}
              required
              maxLength={10}
            />
          </Field>
        )}
        <Field label="이메일" error={fieldErrors.email}>
          <input
            className="input"
            type="email"
            name="email"
            // 비밀번호 관리자는 email이 아니라 username을 '계정 이름 칸'으로 알아본다 (web.dev 로그인·가입 폼 자동 완성 지침).
            // type="email"은 그대로 두어 모바일 키보드·형식 검사는 유지한다
            autoComplete="username"
            inputMode="email"
            value={email}
            onChange={(e) => {
              setEmail(e.target.value);
              clearField('email');
            }}
            aria-invalid={!!fieldErrors.email || undefined}
            required
          />
        </Field>
        {mode !== 'forgot' && (
          <Field label="비밀번호" help={mode === 'signup' ? '8자 이상으로, 다른 사람이 추측하기 어려운 비밀번호를 설정해 주세요.' : undefined} error={fieldErrors.password}>
            <input
              className="input"
              type="password"
              name="password"
              autoComplete={mode === 'signup' ? 'new-password' : 'current-password'}
              value={password}
              onChange={(e) => {
                setPassword(e.target.value);
                clearField('password');
              }}
              aria-invalid={!!fieldErrors.password || undefined}
              required
            />
          </Field>
        )}
        {mode === 'signup' && (
          <Field label="비밀번호 확인" error={fieldErrors.password2}>
            <input
              className="input"
              type="password"
              name="password2"
              autoComplete="new-password"
              value={password2}
              onChange={(e) => {
                setPassword2(e.target.value);
                clearField('password2');
              }}
              aria-invalid={!!fieldErrors.password2 || undefined}
              required
            />
          </Field>
        )}
        {mode === 'signup' && (
          <Consent
            terms={terms}
            privacy={privacy}
            onChange={(t, p) => {
              setTerms(t);
              setPrivacy(p);
            }}
          />
        )}
        {act.error && <ErrorLine text={act.error} />}
        {sent && <p className="notice" role="status">{sent}</p>}
        {focusHint && needVerify && mode === 'login' && <p className="muted">인증을 마쳤다면 로그인을 다시 눌러 주세요.</p>}
        {needVerify && mode === 'login' && (
          <button type="button" className="btn btn--quiet" onClick={resend} disabled={act.busy || !email || wait > 0}>
            <Icon d={I.mail} />
            {wait > 0 ? `인증 메일 다시 받기 (${wait}초 뒤)` : '인증 메일 다시 받기'}
          </button>
        )}
        <button className="btn btn--wide" type="submit" disabled={act.busy || (mode === 'signup' && !agree)} aria-busy={act.busy}>
          {mode === 'login' ? '로그인' : mode === 'signup' ? '가입하기' : '링크 받기'}
        </button>
        {/* 가입 화면에도 구글을 둔다: 로그인에만 있으면 새 사용자는 구글로 가입할 수 있는 줄 모르고 비밀번호를 새로 만든다.
            여기서 동의를 막지 않는다: 처음 보는 구글 계정은 BE가 바로 만들지 않고 동의 화면(mode=signup → GoogleSignup)을 거치게 한다 */}
        {mode !== 'forgot' && <GoogleButton label={mode === 'signup' ? '구글로 가입하기' : '구글로 로그인'} />}
        {/* 초대 링크(intro가 있음)로 온 사람은 계정이 없는 경우가 많다: 가입을 작은 글자 링크에 묻지 않고 단추로 둔다 (처음 모드는 로그인 그대로) */}
        {intro && mode === 'login' && (
          <button type="button" className="btn btn--quiet btn--wide" onClick={() => switchMode('signup')}>
            <Icon d={I.userPlus} />
            처음이에요, 이 이메일로 가입할래요
          </button>
        )}
        <div className="auth__switch">
          {mode !== 'login' ? (
            <button type="button" className="text-btn" onClick={() => switchMode('login')}>
              이미 계정이 있어요
            </button>
          ) : (
            <>
              {!intro && (
                <button type="button" className="text-btn" onClick={() => switchMode('signup')}>
                  처음이에요, 가입할래요
                </button>
              )}
              <button type="button" className="text-btn" onClick={() => switchMode('forgot')}>
                비밀번호를 잊었어요
              </button>
            </>
          )}
        </div>
      </form>
      )}
    </main>
  );
}

/** 구글로 들어가기·가입 (페이지 이동). 돌아올 곳(초대 링크)을 먼저 적어 둔다 */
function GoogleButton({ label }: { label: string }) {
  if (isDesktop() && !window.scenarieDesktop?.startOAuth) return <p className="muted">이 앱에서는 이메일과 비밀번호로 로그인해 주세요. 구글 로그인은 앱 업데이트 후 사용할 수 있어요.</p>;
  return (
    <a className="btn btn--quiet btn--wide" href={`${API}/auth/oauth/google`} onClick={(e) => (rememberReturn(), oauthLinkClick(e))}>
      <img src={googleLogo} alt="" width={18} height={18} />
      {label}
    </a>
  );
}

// 다시 보내도 같은 결과인 실패: 대기 가입 표가 없음·만료·위조(INVALID_TOKEN), 이미 가입을 마침(PROVIDER_ALREADY_LINKED), 그 사이 같은 이메일 계정이 생김.
// 모두 구글부터 다시 해야 풀린다 (API 문서 "POST /auth/oauth/complete-signup")
const SIGNUP_RESTART: Record<string, string> = {
  INVALID_TOKEN: '가입 확인 시간이 지났어요. 다시 구글로 가입해 주세요.',
  PROVIDER_ALREADY_LINKED: '이 구글 계정은 가입을 마쳤어요. 구글로 들어와 주세요.',
  EMAIL_ALREADY_EXISTS: '그 사이 같은 이메일로 만든 계정이 생겼어요. 구글로 다시 들어와 주세요.',
};

/**
 * 구글로 처음 온 사람의 동의 단계 (콜백 mode=signup).
 * 구글 계정 정보는 BE가 HttpOnly 쿠키에만 담아 이 화면은 이메일·이름을 알 수 없다 (URL에 실으면 기록·Referer에 남는다).
 * 성공하면 로그인 응답과 같은 accessToken이 와서 refresh 없이 바로 앱으로 들어간다
 */
function GoogleSignup({ onDone, onCancel }: { onDone: () => Promise<void>; onCancel: () => void }) {
  const [terms, setTerms] = useState(false);
  const [privacy, setPrivacy] = useState(false);
  const [restart, setRestart] = useState('');
  const act = useAction();
  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    act.run(async () => {
      try {
        // 쿠키(oauth_signup)는 call이 늘 credentials: 'include'로 싣는다. 아직 로그인 전이라 Authorization 머리말도 없다
        const r = await api.post<{ accessToken: string }>('/auth/oauth/complete-signup', { agreeTerms: terms, agreePrivacy: privacy });
        setToken(r.accessToken);
      } catch (err) {
        if (err instanceof ApiError && SIGNUP_RESTART[err.code]) setRestart(SIGNUP_RESTART[err.code]);
        throw err;
      }
      await onDone();
    });
  };
  if (restart)
    return (
      <div className="auth__card stock">
        <h1>구글로 다시 시작해 주세요</h1>
        <ErrorLine text={restart} />
        <GoogleButton label="구글로 다시 하기" />
        <button type="button" className="text-btn" onClick={onCancel}>
          이메일로 들어갈래요
        </button>
      </div>
    );
  return (
    <form className="auth__card stock" onSubmit={submit} noValidate>
      <h1>구글로 가입 마치기</h1>
      <p className="muted">아래 약관과 개인정보 수집·이용에 동의하면 선택한 구글 계정으로 가입돼요. 10분 안에 완료해 주세요.</p>
      <Consent
        terms={terms}
        privacy={privacy}
        onChange={(t, p) => {
          setTerms(t);
          setPrivacy(p);
        }}
      />
      {act.error && <ErrorLine text={act.error} />}
      <button className="btn btn--wide" type="submit" disabled={act.busy || !terms || !privacy} aria-busy={act.busy}>
        동의하고 가입하기
      </button>
      <button type="button" className="text-btn" onClick={onCancel}>
        그만두고 로그인 화면으로
      </button>
    </form>
  );
}

/** 메일로 받은 링크: 이메일 인증, 비밀번호 재설정, 이메일 주소 변경 확인 */
export function EmailLink({ kind, token }: { kind: string; token: string }) {
  const [password, setPassword] = useState('');
  const [done, setDone] = useState(false);
  // 확인 링크는 처음부터 '확인 중'으로 그린다: effect가 돌기 전 한 프레임에 '들어가러 가기'가 먼저 보였다 사라지지 않게, 확인 전에 눌러 떠나지 않게
  const [checking, setChecking] = useState(kind !== 'reset-password');
  const [deadToken, setDeadToken] = useState(false); // 재설정 링크가 만료·사용·대체됨: 같은 폼으로 다시 해도 계속 실패한다
  const act = useAction();
  const [needPassword, setNeedPassword] = useState(false); // 인증에 가입 비밀번호가 필요함
  // 확인 링크의 토큰은 한 번만 쓸 수 있다: StrictMode(개발)가 이펙트를 두 번 돌리면 두 번째 요청이 '이미 쓴 링크'로 실패해
  // 먼저 성공한 결과를 오류로 덮었다. 같은 그림에서는 한 번만 보낸다
  const sentOnce = useRef(false);

  useEffect(() => {
    const path = kind === 'verify-email' ? '/auth/verify-email' : kind === 'confirm-email-change' ? '/auth/change-email/confirm' : null;
    if (sentOnce.current) return;
    sentOnce.current = true;
    if (path)
      act.run(async () => {
        try {
          await api.post(path, { token });
        } catch (err) {
          setNeedPassword(err instanceof ApiError && err.code === 'INVALID_CREDENTIALS');
          throw err;
        }
      }).then((ok) => {
        setDone(ok);
        setChecking(false);
      });
  // eslint-disable-next-line react-hooks/exhaustive-deps -- 확인 링크의 토큰은 한 번만 쓸 수 있어 처음 그릴 때 한 번만 보낸다
  }, []);

  const toLogin = (
    <Link to="/login" className="btn btn--wide">
      들어가러 가기
    </Link>
  );

  if (kind === 'reset-password')
    return (
      <Sheet title="새 비밀번호 정하기" lead={done ? '비밀번호를 변경했어요. 새 비밀번호로 로그인해 주세요.' : '다른 기기에서는 모두 로그아웃돼요.'}>
        {done ? (
          toLogin
        ) : deadToken ? (
          // 30분이 지났거나 이미 쓴 링크: 비밀번호 찾기 화면을 바로 열어 새 링크를 받게 한다
          <>
            <ErrorLine text={act.error} />
            <Link to="/login?mode=forgot" className="btn btn--wide">
              <Icon d={I.mail} />
              새 링크 받기
            </Link>
            <Link to="/login" className="btn btn--quiet btn--wide">
              들어가러 가기
            </Link>
          </>
        ) : (
          <form
            className="stack"
            onSubmit={(e) => {
              e.preventDefault();
              act
                .run(async () => {
                  try {
                    await api.post('/auth/password/reset', { token, newPassword: password });
                  } catch (err) {
                    setDeadToken(err instanceof ApiError && err.code === 'INVALID_TOKEN');
                    throw err;
                  }
                })
                .then(setDone);
            }}
          >
            <Field label="새 비밀번호" help="8자 이상으로 정해 주세요.">
              <input className="input" type="password" autoComplete="new-password" minLength={8} value={password} onChange={(e) => setPassword(e.target.value)} required />
            </Field>
            {act.error && <ErrorLine text={act.error} />}
            <button className="btn btn--wide" type="submit" disabled={act.busy}>
              바꾸기
            </button>
          </form>
        )}
      </Sheet>
    );

  if (needPassword && !done)
    return (
      <Sheet title="이메일 인증" lead="가입할 때 정한 비밀번호를 입력하면 인증이 끝나요.">
        <form
          className="stack"
          onSubmit={(e) => {
            e.preventDefault();
            act.run(() => api.post('/auth/verify-email', { token, password })).then(setDone);
          }}
        >
          <Field label="비밀번호">
            <input className="input" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required />
          </Field>
          {act.error && <ErrorLine text={act.error} />}
          <button className="btn btn--wide" type="submit" disabled={act.busy}>
            인증하기
          </button>
          <Link to="/login?mode=forgot" className="btn btn--quiet btn--wide">
            비밀번호를 모르겠어요
          </Link>
        </form>
      </Sheet>
    );

  const title = kind === 'verify-email' ? '이메일 인증' : '이메일 주소 바꾸기';
  return (
    <Sheet
      title={title}
      lead={checking ? '확인하고 있어요.' : done ? (kind === 'verify-email' ? '이메일 인증을 완료했어요. 이제 로그인할 수 있어요.' : '이메일 주소를 변경했어요. 새 주소로 다시 로그인해 주세요.') : undefined}
    >
      {act.error && <ErrorLine text={act.error} />}
      {/* 만료·사용된 인증 링크: 여기서 바로 다시 받게 한다. 로그인을 일부러 실패해야 다시 받기가 보이는 길은 돌아가고, 비밀번호를 모르면 막힌다 */}
      {act.error && kind === 'verify-email' && <Resend />}
      {!checking && toLogin}
    </Sheet>
  );
}

/**
 * 로그인 없이 인증 메일 다시 받기 (POST /auth/verify-email/resend). 로그인 폼과 같은 1분 잠금.
 * initialEmail: 주소를 아는 곳(초대 수락에서 403 EMAIL_NOT_VERIFIED)이 미리 채운다
 */
export function Resend({ initialEmail = '' }: { initialEmail?: string }) {
  const [email, setEmail] = useState(initialEmail);
  const [sent, setSent] = useState('');
  const [wait, setWait] = useWait();
  const act = useAction();
  return (
    <form
      className="stack"
      onSubmit={(e) => {
        e.preventDefault();
        setSent('');
        act.run(async () => {
          await api.post('/auth/verify-email/resend', { email });
          // 가입되지 않은 주소에도 BE는 같은 응답을 준다(가입 여부를 알리지 않게): 문구도 '가입된 주소라면'으로 둔다
          setSent('가입된 주소라면 인증 메일을 다시 보냈어요. 1분 안에 오지 않으면 한 번 더 눌러 주세요.');
          setWait(60);
        });
      }}
    >
      <Field label="가입한 이메일">
        {/* 인증 메일 다시 받기도 계정 이름 칸이라 username: 비밀번호 관리자가 저장된 계정 주소를 채워 준다 */}
        <input
          className="input"
          type="email"
          name="email"
          autoComplete="username"
          inputMode="email"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          required
        />
      </Field>
      {act.error && <ErrorLine text={act.error} />}
      {sent && <p className="notice" role="status">{sent}</p>}
      <button type="submit" className="btn btn--wide" disabled={act.busy || !email || wait > 0} aria-busy={act.busy}>
        <Icon d={I.mail} />
        {wait > 0 ? `인증 메일 다시 받기 (${wait}초 뒤)` : '인증 메일 다시 받기'}
      </button>
    </form>
  );
}
