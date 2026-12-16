// 관리자 로그인 쪽 화면: 로그인(이메일·비밀번호 → 인증 코드), 첫 관리자 만들기, 2단계 인증 등록, 임시 비밀번호 바꾸기.
// 모두 가운데 카드 하나(사용자 앱의 Sheet와 같은 모양). 순서와 규칙은 BE src/admin/admin-auth.service.ts 상단.
import { useEffect, useState, type ReactNode } from 'react';
import logo from '../assets/logo.svg';
import { ErrorLine, Field, I, Icon, useAction, useLoad, Loaded } from '../core/ui';
import { admin } from './api';
import type { Me } from './session';

// 관리자 아이디 규칙 (BE admin-auth.schema.ts ADMIN_USERNAME과 같다): 영문 소문자·숫자·._- 4~32자. 대문자는 서버가 소문자로 바꿔 받는다
export const USERNAME = /^[a-z0-9._-]{4,32}$/;
export const USERNAME_HELP = '영문 소문자·숫자·._- 4~32자';

/** 카드 머리: 로고 + 제목 + 한 줄 설명 */
function Card({ title, en, lead, children, onSubmit }: { title: string; en: string; lead: ReactNode; children: ReactNode; onSubmit?: () => void }) {
  return (
    <main className="sheet-page" id="main">
      <form
        className="sheet stock admin-token"
        onSubmit={(e) => {
          e.preventDefault();
          onSubmit?.();
        }}
      >
        <img src={logo} alt="Scenarié" width={112} height={22} className="side__logo admin-token__logo" />
        <h1 data-en={en}>{title}</h1>
        <p className="muted">{lead}</p>
        {children}
      </form>
    </main>
  );
}

/** 휴대폰 인증 앱의 6자리. 숫자 자판·자동 채우기(one-time-code)·붙여 넣은 공백 빼기 */
function CodeInput({ value, onChange, autoFocus }: { value: string; onChange: (v: string) => void; autoFocus?: boolean }) {
  return (
    <input
      className="input admin-otp"
      inputMode="numeric"
      autoComplete="one-time-code"
      pattern="\d{6}"
      maxLength={7}
      placeholder="000000"
      value={value}
      onChange={(e) => onChange(e.target.value.replace(/\D/g, '').slice(0, 6))}
      autoFocus={autoFocus}
    />
  );
}

type LoginResult = { needTotp: true; challenge: string } | { needTotp: false; admin: Me };

export function LoginScreen({ onIn }: { onIn: (me: Me) => void }) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [challenge, setChallenge] = useState('');
  const [code, setCode] = useState('');
  const act = useAction();

  if (challenge) {
    return (
      <Card
        title="인증 코드"
        en="2-step"
        lead="인증 앱에 표시된 6자리 숫자를 입력해 주세요."
        onSubmit={() =>
          code.length === 6 &&
          void act.run(async () => {
            const r = await admin.post<{ admin: Me }>('/auth/totp', { challenge, code });
            onIn(r.admin);
          })
        }
      >
        <Field label="인증 코드">
          <CodeInput value={code} onChange={setCode} autoFocus />
        </Field>
        {act.error && <ErrorLine text={act.error} />}
        <button type="submit" className="btn" disabled={act.busy || code.length !== 6} aria-busy={act.busy}>
          <Icon d={I.shield} />
          확인
        </button>
        <button
          type="button"
          className="text-btn"
          onClick={() => {
            setChallenge('');
            setCode('');
            setPassword('');
            act.setError('');
          }}
        >
          처음부터 다시
        </button>
      </Card>
    );
  }

  return (
    <Card
      title="관리자 로그인"
      en="Admin"
      lead="관리자 아이디와 비밀번호를 입력해 주세요."
      onSubmit={() =>
        username.trim() &&
        password &&
        void act.run(async () => {
          const r = await admin.post<LoginResult>('/auth/login', { username: username.trim(), password });
          if (r.needTotp) setChallenge(r.challenge);
          else onIn(r.admin);
        })
      }
    >
      <Field label="아이디">
        {/* autoCapitalize·spellcheck 끔: 휴대폰에서 첫 글자가 대문자로 바뀌거나 밑줄이 그어지지 않게 (서버는 소문자로 맞춰 받는다) */}
        <input className="input" autoComplete="username" autoCapitalize="none" spellCheck={false} value={username} onChange={(e) => setUsername(e.target.value)} autoFocus />
      </Field>
      <Field label="비밀번호">
        <input className="input" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} />
      </Field>
      {act.error && <ErrorLine text={act.error} />}
      <button type="submit" className="btn" disabled={act.busy || !username.trim() || !password} aria-busy={act.busy}>
        <Icon d={I.lock} />
        로그인
      </button>
    </Card>
  );
}

/** 관리자가 한 명도 없을 때: .env ADMIN_TOKEN을 아는 사람이 첫 OWNER를 만든다 → 바로 2단계 인증 등록으로 */
export function BootstrapScreen({ tokenConfigured, onIn }: { tokenConfigured: boolean; onIn: (me: Me) => void }) {
  const [f, setF] = useState({ token: '', name: '', username: '', email: '', password: '', again: '' });
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF((x) => ({ ...x, [k]: e.target.value }));
  const act = useAction();
  const mismatch = !!f.again && f.again !== f.password;
  const ready = tokenConfigured && f.token.trim() && f.name.trim() && USERNAME.test(f.username.trim().toLowerCase()) && f.password.length >= 12 && f.again === f.password;
  return (
    <Card
      title="첫 관리자 만들기"
      en="Setup"
      lead="아직 관리자 계정이 없어요. 서버 .env의 ADMIN_TOKEN으로 확인한 뒤 첫 관리자(소유자)를 만들어요. 만든 뒤에는 이 화면이 닫혀요."
      onSubmit={() =>
        ready &&
        void act.run(async () => {
          const r = await admin.post<{ admin: Me }>('/auth/bootstrap', { token: f.token.trim(), name: f.name.trim(), username: f.username.trim(), email: f.email.trim() || null, password: f.password });
          onIn(r.admin);
        })
      }
    >
      {!tokenConfigured && <ErrorLine text="서버 .env에 ADMIN_TOKEN(32자 이상)을 정하고 관리자 서버를 다시 켜 주세요." />}
      <Field label="ADMIN_TOKEN" help="서버 .env에 있는 값 그대로">
        <input className="input" type="password" autoComplete="off" value={f.token} onChange={set('token')} disabled={!tokenConfigured} autoFocus />
      </Field>
      <div className="admin-grid">
        <Field label="이름">
          <input className="input" maxLength={50} autoComplete="name" value={f.name} onChange={set('name')} />
        </Field>
        <Field label="아이디" help={USERNAME_HELP}>
          <input className="input" autoComplete="username" autoCapitalize="none" spellCheck={false} maxLength={32} value={f.username} onChange={set('username')} />
        </Field>
      </div>
      <Field label="이메일 (선택)" help="연락용이에요. 로그인에는 쓰지 않아요.">
        <input className="input" type="email" autoComplete="email" value={f.email} onChange={set('email')} />
      </Field>
      <Field label="비밀번호" help="12자 이상">
        <input className="input" type="password" autoComplete="new-password" minLength={12} value={f.password} onChange={set('password')} />
      </Field>
      <Field label="비밀번호 확인" error={mismatch ? '비밀번호가 일치하지 않아요.' : undefined}>
        <input className="input" type="password" autoComplete="new-password" value={f.again} onChange={set('again')} />
      </Field>
      {act.error && <ErrorLine text={act.error} />}
      <button type="submit" className="btn" disabled={act.busy || !ready} aria-busy={act.busy}>
        <Icon d={I.crown} />
        소유자 계정 만들기
      </button>
    </Card>
  );
}

/** 2단계 인증 등록 (필수). QR을 찍거나 비밀값을 손으로 넣고, 첫 코드를 맞히면 켜진다 */
export function TotpSetupScreen({ me, onDone, onLogout }: { me: Me; onDone: (me: Me) => void; onLogout: () => void }) {
  const setup = useLoad(() => admin.get<{ secret: string; uri: string }>('/auth/totp/setup'), []);
  const [qr, setQr] = useState('');
  const [code, setCode] = useState('');
  const act = useAction();
  useEffect(() => {
    // qrcode(약 24KB)는 이 등록 화면에서만 쓴다: 첫 로딩에 싣지 않고 여기서 따로 불러온다. 불러오는 동안은 기존 빈 QR 자리가 보인다
    if (setup.data) {
      const uri = setup.data.uri;
      void import('qrcode').then((m) => m.default.toDataURL(uri, { margin: 1, width: 208 })).then(setQr);
    }
  }, [setup.data]);
  return (
    <Card
      title="2단계 인증 등록"
      en="2-step setup"
      lead={`${me.username} 계정은 2단계 인증을 켜야 관리자 화면을 쓸 수 있어요. 휴대폰 인증 앱(Google Authenticator, 1Password 등)으로 QR을 찍어 주세요.`}
      onSubmit={() =>
        code.length === 6 &&
        void act.run(async () => onDone(await admin.post<Me>('/auth/totp/enable', { code })))
      }
    >
      <Loaded state={setup} rows={4}>
        {(s) => (
          <div className="admin-totp">
            {qr ? <img src={qr} alt="인증 앱으로 찍는 QR 코드" width={208} height={208} /> : <span className="admin-totp__qr" aria-hidden="true" />}
            <div className="stack-sm">
              <span className="field__label">QR을 스캔할 수 없으면 이 값을 직접 입력해요</span>
              <code className="admin-code admin-totp__secret">{s.secret.match(/.{1,4}/g)?.join(' ')}</code>
              {/* 서버가 준 값이라도 otpauth: 주소만 링크로 건다: javascript: 같은 주소가 섞이면 관리자 화면에서 스크립트가 돈다 */}
              {/^otpauth:/i.test(s.uri) && (
                <a className="text-btn" href={s.uri}>
                  이 기기의 인증 앱으로 열기
                </a>
              )}
            </div>
          </div>
        )}
      </Loaded>
      <Field label="앱에 보이는 6자리">
        <CodeInput value={code} onChange={setCode} />
      </Field>
      {act.error && <ErrorLine text={act.error} />}
      <button type="submit" className="btn" disabled={act.busy || code.length !== 6} aria-busy={act.busy}>
        <Icon d={I.shield} />
        2단계 인증 활성화
      </button>
      <button type="button" className="text-btn" onClick={onLogout}>
        로그아웃
      </button>
    </Card>
  );
}

/** 비밀번호 바꾸기 칸들. 임시 비밀번호 화면과 사이드바의 '비밀번호 바꾸기' 창이 같이 쓴다 */
export function PasswordFields({ submitLabel, onDone, onCancel }: { submitLabel: string; onDone: (me: Me) => void; onCancel?: () => void }) {
  const [f, setF] = useState({ current: '', next: '', again: '' });
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF((x) => ({ ...x, [k]: e.target.value }));
  const act = useAction();
  const mismatch = !!f.again && f.again !== f.next;
  const short = !!f.next && f.next.length < 12;
  // 단추는 늘 누를 수 있게 두고, 모자란 칸을 누른 뒤에 알린다: 꺼진 단추만 보이면 '안 바뀐다'로만 느끼고 이유(12자·확인 칸)를 모른다
  const [tried, setTried] = useState(false);
  const missing = !f.current ? '현재 비밀번호를 입력해 주세요.' : f.next.length < 12 ? '새 비밀번호는 12자 이상이어야 해요.' : f.again !== f.next ? '새 비밀번호가 일치하지 않아요.' : '';
  const submit = () => {
    setTried(true);
    if (missing) return;
    void act.run(async () => onDone(await admin.post<Me>('/auth/password', { currentPassword: f.current, newPassword: f.next })));
  };
  return (
    <>
      <Field label="현재 비밀번호">
        <input className="input" type="password" autoComplete="current-password" value={f.current} onChange={set('current')} />
      </Field>
      <Field label="새 비밀번호" help={short ? `12자 이상 (지금 ${f.next.length}자)` : '12자 이상'} error={tried && short ? '12자 이상이어야 해요.' : undefined}>
        <input className="input" type="password" autoComplete="new-password" minLength={12} value={f.next} onChange={set('next')} />
      </Field>
      <Field label="새 비밀번호 확인" error={mismatch ? '비밀번호가 일치하지 않아요.' : undefined}>
        <input className="input" type="password" autoComplete="new-password" value={f.again} onChange={set('again')} />
      </Field>
      {tried && missing && !act.error && <ErrorLine text={missing} />}
      {act.error && <ErrorLine text={act.error} />}
      <div className="actions">
        {onCancel && (
          <button type="button" className="btn btn--quiet" onClick={onCancel}>
            취소
          </button>
        )}
        <button type="button" className="btn" disabled={act.busy} aria-busy={act.busy} onClick={submit}>
          {submitLabel}
        </button>
      </div>
    </>
  );
}

/** 임시 비밀번호로 들어온 첫 로그인: 비밀번호부터 바꾼다 (다음은 2단계 인증 등록) */
export function PasswordScreen({ me, onDone, onLogout }: { me: Me; onDone: (me: Me) => void; onLogout: () => void }) {
  return (
    <Card title="비밀번호 바꾸기" en="Password" lead={`${me.username} 계정은 임시 비밀번호로 만들어졌어요. 나만 아는 비밀번호로 바꿔 주세요.`}>
      <PasswordFields submitLabel="변경하고 계속하기" onDone={onDone} />
      <button type="button" className="text-btn" onClick={onLogout}>
        로그아웃
      </button>
    </Card>
  );
}

/**
 * 내 아이디·연락용 이메일 바꾸기 (PATCH /api/auth/me). 아이디는 로그인 열쇠라 바꾸면 다음 로그인부터 새 아이디로 들어온다.
 * 이메일은 비우면 지운다 (관리자 웹은 메일을 보내지 않아 없어도 된다)
 */
export function ProfileFields({ me, onDone }: { me: Me; onDone: (me: Me) => void }) {
  const [username, setUsername] = useState(me.username);
  const [email, setEmail] = useState(me.email ?? '');
  const act = useAction();
  const u = username.trim().toLowerCase();
  const changed = u !== me.username || email.trim() !== (me.email ?? '');
  const bad = !USERNAME.test(u);
  return (
    <form
      className="stack-sm"
      onSubmit={(e) => {
        e.preventDefault();
        if (!changed || bad) return;
        void act.run(async () => onDone(await admin.patch<Me>('/auth/me', { username: u, email: email.trim() || null })));
      }}
    >
      <div className="admin-grid">
        <Field label="아이디" help={USERNAME_HELP} error={username && bad ? USERNAME_HELP + '로 정해 주세요.' : undefined}>
          <input className="input" autoComplete="username" autoCapitalize="none" spellCheck={false} maxLength={32} value={username} onChange={(e) => setUsername(e.target.value)} />
        </Field>
        <Field label="이메일 (선택)" help="연락용 이메일이에요. 비워 두면 삭제돼요.">
          <input className="input" type="email" autoComplete="email" maxLength={255} value={email} onChange={(e) => setEmail(e.target.value)} />
        </Field>
      </div>
      {act.error && <ErrorLine text={act.error} />}
      <div className="actions">
        <button type="submit" className="btn btn--small" disabled={act.busy || !changed || bad} aria-busy={act.busy}>
          저장
        </button>
      </div>
    </form>
  );
}
