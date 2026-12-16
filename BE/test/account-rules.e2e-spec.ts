// 계정 연결·세션·초대·업로드 규칙 e2e 테스트.
// 실제 앱·DB로 실행하고, 소셜 제공자 통신(fetch)과 메일 발송만 가짜로 바꾼다.
// 실행: npm run test:e2e   (MySQL 필요)
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
// Swagger 12는 내부 파일 경로(dist/interfaces)를 막아(exports) 필요한 모양만 적는다
type SchemaObject = { properties?: Record<string, unknown> };
import { ThrottlerStorage, ThrottlerStorageService } from '@nestjs/throttler';
import { brotliCompressSync, gzipSync } from 'node:zlib';
import request from 'supertest';
import type { App } from 'supertest/types';
import { canonicalEmail } from '../src/core/common/utils/account-email';
import { hashPassword, verifyPassword } from '../src/core/common/utils/password';
import { Mail, MailService } from '../src/core/infra/mail/mail.service';
import { openPii } from '../src/core/common/utils/pii';
import { PrismaService } from '../src/core/infra/prisma/prisma.service';
import { AppException, ErrorBody } from '../src/core/errors';
import { AuthService } from '../src/domains/auth/auth.service';
import { LoginAttemptService } from '../src/domains/auth/login-attempt.service';
import { TERMS_VERSION } from '../src/domains/auth/terms';
import { TokenService } from '../src/domains/auth/token.service';
import { UserService } from '../src/domains/users/user.service';

process.env.GOOGLE_CLIENT_ID = 'test-google';
process.env.GOOGLE_CLIENT_SECRET = 'test-google-secret';
process.env.OAUTH_CALLBACK_BASE_URL = 'http://api.test/api/v1/auth/oauth';
process.env.APP_WEB_URL = 'http://web.test';
// 이 파일은 refresh 회전 유예를 끈 상태(모든 재사용을 바로 폐기)의 동작을 확인한다.
// 유예가 켜진 기본값(10초)의 동작은 test/account-security.e2e-spec.ts에서 확인한다.
process.env.REFRESH_REUSE_GRACE_SECONDS = '0';

const run = Date.now();
const email = (name: string) => `acct-${name}.${run}@example.com`;
let seq = 0;
const publicId = () => `01ACT${String(run).slice(-12)}${String(++seq).padStart(9, '0')}`;

const profiles: Record<string, unknown> = {};
const mails: Mail[] = [];
const failNextMailTo = new Set<string>();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('계정·세션·업로드 규칙 (e2e)', () => {
  let app: NestExpressApplication;
  let http: App;
  let prisma: PrismaService;
  let auth: AuthService;
  let tokens: TokenService;
  let attempts: LoginAttemptService;
  let users: UserService;

  beforeAll(async () => {
    const { AppModule } = await import('../src/app.module');
    const { setupApp } = await import('../src/app.setup');
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication<NestExpressApplication>();
    setupApp(app);
    await app.init();
    http = app.getHttpServer();
    prisma = app.get(PrismaService);
    auth = app.get(AuthService);
    tokens = app.get(TokenService);
    attempts = app.get(LoginAttemptService);
    users = app.get(UserService);

    // 메일은 보내지 않고 모아 둔다 (본문의 토큰을 꺼내 쓰기 위해)
    // failNextMailTo에 넣은 주소로 가는 메일은 한 번 실패시킨다 (메일 서버 일시 장애 재현)
    jest.spyOn(MailService.prototype, 'send').mockImplementation((m: Mail) => {
      if (failNextMailTo.delete(m.to)) return Promise.reject(new Error('SMTP unavailable'));
      mails.push(m);
      return Promise.resolve();
    });
    jest.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const url = String(input instanceof Request ? input.url : input);
      const json = (body: unknown) => Promise.resolve(new Response(JSON.stringify(body)));
      if (url.includes('oauth2.googleapis.com')) return json({ access_token: 'provider-token' });
      return json(profiles.google);
    });
  });

  afterAll(async () => {
    jest.restoreAllMocks();
    await app?.close(); // 앱 시작에 실패했으면 app이 없다 (원래 오류가 가려지지 않게)
  });

  // ---------- 도우미 ----------

  const createUser = async (name: string, opts: { verified?: boolean; password?: string } = {}) =>
    prisma.user.create({
      data: {
        publicId: publicId(),
        email: email(name),
        name,
        passwordHash: opts.password ? await hashPassword(opts.password) : null,
        emailVerifiedAt: opts.verified === false ? null : new Date(),
      },
    });

  /** 로그인 API(분당 5회 제한)를 거치지 않고 세션을 만든다 */
  const session = async (userId: bigint) => {
    const user = await prisma.user.findUniqueOrThrow({ where: { id: userId } });
    const r = await auth.startSession(user, {});
    return { access: r.accessToken, refresh: r.refresh.token, sessionId: r.refresh.familyId };
  };

  const me = (access: string) =>
    request(http).get('/api/v1/me').set('Authorization', `Bearer ${access}`);
  /** cookie: 'refresh_token=...' 형태의 쿠키 한 개 */
  const refresh = (cookie: string) =>
    request(http).post('/api/v1/auth/refresh').set('Cookie', cookie);
  const accessOf = (res: request.Response) =>
    (res.body as { data: { accessToken: string } }).data.accessToken;
  /** 약관·개인정보에 모두 동의한 가입 요청 */
  const signup = (address: string, name = '가입자') =>
    request(http).post('/api/v1/auth/signup').send({
      email: address,
      password: 'candle-sunset-42',
      name,
      agreeTerms: true,
      agreePrivacy: true,
    });

  /** 소셜 로그인 시작~콜백. 성공하면 refresh 쿠키 값을 돌려준다 */
  async function oauth(provider: 'google') {
    const start = await request(http).get(`/api/v1/auth/oauth/${provider}`).expect(302);
    const state = new URL(start.headers.location).searchParams.get('state')!;
    const stateCookie = (start.headers['set-cookie'] as unknown as string[])[0].split(';')[0];
    const res = await request(http)
      .get(`/api/v1/auth/oauth/${provider}/callback`)
      .query({ code: 'c', state })
      .set('Cookie', stateCookie)
      .expect(302);
    const redirect = new URL(res.headers.location);
    let cookies = (res.headers['set-cookie'] as unknown as string[] | undefined) ?? [];
    // 처음 보는 구글 계정이면 가입 동의 단계를 거친다: 프론트가 동의를 받아 complete-signup을 보내는 것까지 흉내 낸다
    const signedUp = redirect.searchParams.get('mode') === 'signup';
    if (signedUp) {
      const pending = cookies.find((c) => c.startsWith('oauth_signup='))!.split(';')[0];
      const done = await request(http)
        .post('/api/v1/auth/oauth/complete-signup')
        .set('Cookie', pending)
        .send({ agreeTerms: true, agreePrivacy: true })
        .expect(200);
      cookies = done.headers['set-cookie'] as unknown as string[];
    }
    const refresh = cookies.find(
      (c) => c.startsWith('refresh_token=') && !c.startsWith('refresh_token=;'),
    );
    return { redirect, signedUp, refreshCookie: refresh?.split(';')[0] };
  }

  const tokenFromMail = (to: string, path: string) => {
    const mail = [...mails].reverse().find((m) => m.to === to && m.text.includes(path));
    return mail?.text.match(new RegExp(`${path}[^\\s]*?token=([A-Za-z0-9_-]+)`))?.[1];
  };

  /**
   * 계정 메일(인증·재설정)은 큐를 거쳐 워커가 보내므로, API 응답 직후에는 아직 도착하지 않았을 수 있다.
   * 그 주소로 온 메일 개수가 before보다 늘어날 때까지 기다린 뒤 토큰을 꺼낸다.
   */
  const waitForMailToken = async (to: string, path: string, before: number, timeoutMs = 5000) => {
    const deadline = Date.now() + timeoutMs;
    while (mailCount(to, path) <= before) {
      if (Date.now() > deadline) throw new Error(`메일이 오지 않음: ${to} ${path}`);
      await sleep(50);
    }
    return tokenFromMail(to, path);
  };
  const mailCount = (to: string, path: string) =>
    mails.filter((m) => m.to === to && m.text.includes(path)).length;

  // ---------- 소셜 계정 연결 ----------

  it('미인증 계정에 인증된 소셜 계정이 연결되면 기존 비밀번호·소셜 연결·세션이 정리된다', async () => {
    // 미인증 계정: 비밀번호 + 이메일이 미인증인 다른 구글 계정으로 만든 소셜 연결이 있다
    const sharedEmail = email('shared');
    const unverified = await prisma.user.create({
      data: {
        publicId: publicId(),
        email: sharedEmail,
        name: 'unverified-user',
        passwordHash: await hashPassword('old-password1'),
        emailVerifiedAt: null,
        authProviders: {
          create: { provider: 'GOOGLE', providerUserId: `google-old-${run}`, email: sharedEmail },
        },
      },
    });
    const unverifiedSession = await session(unverified.id);

    // 같은 이메일을 인증한 구글 계정으로 로그인
    profiles.google = {
      sub: `google-${run}`,
      email: sharedEmail,
      email_verified: true,
      name: '이메일 주인',
    };
    const linked = await oauth('google');
    expect(linked.signedUp).toBe(false);

    // 기존 비밀번호로는 로그인할 수 없다
    await request(http)
      .post('/api/v1/auth/login')
      .send({ email: sharedEmail, password: 'old-password1' })
      .expect(401);
    // 기존 소셜 연결은 정리되고, 이메일을 인증한 구글 계정만 남는다
    const providers = await prisma.authProvider.findMany({ where: { userId: unverified.id } });
    expect(providers.map((p) => p.providerUserId)).toEqual([`google-${run}`]);
    // 기존 세션도 무효
    await me(unverifiedSession.access).expect(401);
    await refresh(`refresh_token=${unverifiedSession.refresh}`).expect(401);
  });

  // ---------- 토큰 회전 ----------

  it('유예를 끄면, 회전 중에 같은 refresh 토큰이 다시 와도 새 토큰까지 폐기된다', async () => {
    const user = await createUser('race');
    const { refresh } = await session(user.id);
    const family = (
      await prisma.refreshToken.findFirstOrThrow({
        where: { userId: user.id },
        orderBy: { id: 'desc' },
      })
    ).familyId;

    // 회전 중 "새 토큰 저장" 직전에 300ms를 쉬게 하고, 그 사이에 같은 토큰으로 다시 요청한다.
    // 뒤의 요청은 family 잠금 때문에 회전이 끝날 때까지 기다렸다가 새 토큰까지 폐기해야 한다.
    // 아래에서 original.apply(this, args)로 this를 직접 넘겨 호출하므로 메서드를 떼어내도 안전하다
    // eslint-disable-next-line @typescript-eslint/unbound-method
    const original = TokenService.prototype.issueRefresh;
    const spy = jest
      .spyOn(TokenService.prototype, 'issueRefresh')
      .mockImplementation(async function (this: TokenService, ...args) {
        if (args[2]) await sleep(300); // familyId가 있음 = 회전 중의 발급
        return original.apply(this, args);
      });
    try {
      const rotating = tokens.rotate(refresh, {});
      await sleep(100); // 회전이 "새 토큰 저장" 대기에 들어간 뒤
      const replay = tokens.rotate(refresh, {}); // 같은 토큰으로 다시 요청
      const results = await Promise.allSettled([rotating, replay]);
      expect(results[1].status).toBe('rejected'); // 다시 온 요청은 거부
    } finally {
      spy.mockRestore();
    }
    expect(await prisma.refreshToken.count({ where: { familyId: family, revokedAt: null } })).toBe(
      0,
    );
  });

  // ---------- 비밀번호 재설정·변경 ----------

  it('비밀번호 재설정 후 기존 Access Token은 즉시 거부된다', async () => {
    const user = await createUser('reset', { password: 'old-password1' });
    const before = await session(user.id);
    await me(before.access).expect(200);

    await request(http)
      .post('/api/v1/auth/password/forgot')
      .send({ email: user.email })
      .expect(204);
    const token = await waitForMailToken(user.email, '/reset-password', 0);
    expect(token).toBeDefined();
    await request(http)
      .post('/api/v1/auth/password/reset')
      .send({ token, newPassword: 'new-password1' })
      .expect(204);

    await me(before.access).expect(401);
  });

  it('같은 비밀키로 서명했더라도 알고리즘·발급자·대상이 다른 토큰은 거부된다', async () => {
    const user = await createUser('jwt-claims');
    const good = await session(user.id);
    await me(good.access).expect(200);

    // 앱 설정(발급자·대상·알고리즘)을 쓰지 않는 JwtService로, 비밀키만 같게 서명한다
    const plain = new JwtService({
      secret: app.get(ConfigService).get<string>('JWT_ACCESS_SECRET'),
    });
    const payload = { sub: user.publicId, ver: 0, sid: good.sessionId };
    // 발급자·대상 없이 서명한 토큰 (다른 용도로 같은 키를 쓴 경우)
    await me(await plain.signAsync(payload)).expect(401);
    // 발급자·대상은 맞지만 다른 HMAC 알고리즘
    await me(
      await plain.signAsync(payload, {
        algorithm: 'HS512',
        issuer: 'scenarie',
        audience: 'scenarie-api',
      }),
    ).expect(401);
  });

  it('앱 설정으로 서명했더라도 세션(sid)이나 토큰 버전(ver)이 빠진 Access Token은 거부된다', async () => {
    const user = await createUser('jwt-shape');
    const good = await session(user.id);
    // 앱과 같은 설정(비밀키·알고리즘·발급자·대상)의 JwtService. 값의 모양만 바꿔 서명한다
    const jwt = app.get(JwtService);
    const sign = (payload: object) => jwt.signAsync(payload);
    await me(await sign({ sub: user.publicId, ver: 0, sid: good.sessionId })).expect(200);
    // sid가 없으면 어느 세션의 토큰인지 알 수 없다 → 세션 확인 없이 받지 않는다
    await me(await sign({ sub: user.publicId, ver: 0 })).expect(401);
    await me(await sign({ sub: user.publicId, ver: 0, sid: '' })).expect(401);
    // ver가 없거나 숫자가 아니면 토큰 버전을 비교할 수 없다
    await me(await sign({ sub: user.publicId, sid: good.sessionId })).expect(401);
    await me(await sign({ sub: user.publicId, ver: '0', sid: good.sessionId })).expect(401);
  });

  it('깨진 JSON은 400, 상한(100KB)을 넘는 본문은 413으로 처리하지 않는다', async () => {
    await request(http)
      .post('/api/v1/auth/login')
      .set('Content-Type', 'application/json')
      .send('{"email":')
      .expect(400);
    await request(http)
      .post('/api/v1/auth/login')
      .send({ email: email('big'), password: 'x'.repeat(200 * 1024) })
      .expect(413);
  });

  it('압축된 요청 본문(gzip·br)은 풀지 않고 415로 거부한다', async () => {
    const body = JSON.stringify({ email: email('zip'), password: 'x' });
    for (const [encoding, data] of [
      ['br', brotliCompressSync(body)],
      ['gzip', gzipSync(body)],
    ] as const) {
      await request(http)
        .post('/api/v1/auth/login')
        .set('Content-Type', 'application/json')
        .set('Content-Encoding', encoding)
        .send(data)
        .expect(415);
    }
  });

  it('비밀번호 확인과 세션 발급 사이에 재설정이 끝나면 그 로그인은 세션을 받지 못한다', async () => {
    const user = await createUser('login-reset', { password: 'old-password1' });
    await request(http).post('/api/v1/auth/password/forgot').send({ email: user.email });
    const token = await waitForMailToken(user.email, '/reset-password', 0);

    // 비밀번호 확인이 끝난 뒤 세션 발급 직전에 300ms를 쉬게 하고, 그 사이에 재설정을 끝낸다
    // eslint-disable-next-line @typescript-eslint/unbound-method
    const original = AuthService.prototype.startSession;
    const spy = jest
      .spyOn(AuthService.prototype, 'startSession')
      .mockImplementation(async function (this: AuthService, ...args) {
        await sleep(300);
        return original.apply(this, args);
      });
    try {
      const login = request(http)
        .post('/api/v1/auth/login')
        .send({ email: user.email, password: 'old-password1' })
        .then((r) => r);
      await sleep(100);
      await request(http)
        .post('/api/v1/auth/password/reset')
        .send({ token, newPassword: 'new-password1' })
        .expect(204);
      expect((await login).status).toBe(401); // 낡은 비밀번호 확인으로는 세션을 만들지 않는다
    } finally {
      spy.mockRestore();
    }
    expect(await prisma.refreshToken.count({ where: { userId: user.id, revokedAt: null } })).toBe(
      0,
    );
  });

  it('비밀번호 변경 시 다른 기기는 로그아웃되고 지금 기기는 새 토큰으로 계속 쓴다', async () => {
    const user = await createUser('change', { password: 'old-password1' });
    const thisDevice = await session(user.id);
    const otherDevice = await session(user.id);

    const res = await request(http)
      .patch('/api/v1/me/password')
      .set('Authorization', `Bearer ${thisDevice.access}`)
      .send({ currentPassword: 'old-password1', newPassword: 'new-password1' })
      .expect(200);
    const newAccess = accessOf(res);
    const cookie = (res.headers['set-cookie'] as unknown as string[]).find((c) =>
      c.startsWith('refresh_token='),
    )!;

    await me(newAccess).expect(200); // 지금 기기: 새 토큰으로 계속
    await me(thisDevice.access).expect(401); // 옛 Access Token은 모두 무효
    await me(otherDevice.access).expect(401);
    await refresh(`refresh_token=${otherDevice.refresh}`).expect(401); // 다른 기기의 refresh도 무효
    await refresh(cookie.split(';')[0]).expect(200); // 새로 받은 refresh 쿠키는 유효
  });

  it('비밀번호 변경의 현재 비밀번호 확인은 로그인과 같은 계정별 실패 제한을 받는다', async () => {
    const user = await createUser('change-limit', { password: 'old-password1' });
    const s = await session(user.id);
    const changePassword = (currentPassword: string) =>
      request(http)
        .patch('/api/v1/me/password')
        .set('Authorization', `Bearer ${s.access}`)
        .send({ currentPassword, newPassword: 'new-password1' });

    // 틀린 현재 비밀번호는 로그인 실패와 따로 'session' 기록에 쌓인다 (남의 로그인 실패로 주인의 변경이 막히지 않게)
    await changePassword('wrong-password1').expect(400);
    // 같은 기록으로 한도(15분 5회)를 채운다
    for (let i = 0; i < 4; i++) attempts.acquire(user.email, 'session'); // acquire: 시도 1회를 실패로 기록

    // 한도를 넘으면 맞는 비밀번호여도 429이고, 비밀번호는 바뀌지 않는다
    const limited = await changePassword('old-password1').expect(429);
    expect((limited.body as { error: { code: string } }).error.code).toBe('TOO_MANY_REQUESTS');
    const after = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(await verifyPassword(after.passwordHash, 'old-password1')).toBe(true);
    await me(s.access).expect(200); // 세션도 그대로
    attempts.reset(user.email);
  });

  /** 같은 계정에 여러 요청이 동시에 들어온 상황: 결과 코드별 개수를 센다 */
  const codesOf = async (calls: Promise<unknown>[]) => {
    const results = await Promise.allSettled(calls);
    const counts: Record<string, number> = {};
    for (const r of results) {
      const code =
        r.status === 'fulfilled'
          ? 'OK'
          : r.reason instanceof AppException
            ? (r.reason.getResponse() as ErrorBody).code
            : String(r.reason);
      counts[code] = (counts[code] ?? 0) + 1;
    }
    return counts;
  };

  it('같은 이메일로 동시에 들어온 로그인도 계정별 한도(15분 5회)까지만 비밀번호를 확인한다', async () => {
    const user = await createUser('login-burst', { password: 'right-password1' });
    // IP별 제한(분당 5회)을 거치지 않도록 서비스를 직접 부른다 (여러 IP에서 온 요청과 같은 상황)
    const counts = await codesOf(
      Array.from({ length: 25 }, () =>
        auth.login({ email: user.email, password: 'wrong-password1' }, {}),
      ),
    );
    // 5개만 비밀번호 확인까지 가고(나머지 20개는 바로 429), 그 5개도 확인을 마친 시점엔 이미 5번이 차서 잠김(429)으로 끝난다
    expect(counts).toEqual({ TOO_MANY_REQUESTS: 25 });
    // 한도에 걸린 동안은 맞는 비밀번호도 429
    expect(
      await codesOf([auth.login({ email: user.email, password: 'right-password1' }, {})]),
    ).toEqual({ TOO_MANY_REQUESTS: 1 });
    attempts.reset(user.email);
  });

  it('같은 계정의 현재 비밀번호 확인이 동시에 들어와도 계정별 한도까지만 확인한다', async () => {
    const user = await createUser('change-burst', { password: 'old-password1' });
    const counts = await codesOf(
      Array.from({ length: 25 }, () =>
        users.changePassword(
          user.id,
          { currentPassword: 'wrong-password1', newPassword: 'new-password1' },
          {},
        ),
      ),
    );
    expect(counts).toEqual({ INVALID_PASSWORD: 5, TOO_MANY_REQUESTS: 20 });
    attempts.reset(user.email);
  });

  it('비밀번호 변경은 같은 IP에서 분당 5회를 넘으면 429', async () => {
    const user = await createUser('change-throttle', { password: 'old-password1' });
    const s = await session(user.id);
    // 같은 파일의 다른 테스트가 이미 몇 번 호출했을 수 있으므로, 6번 안에 429가 나오는지만 본다
    const statuses: number[] = [];
    for (let i = 0; i < 6; i++) {
      const res = await request(http)
        .patch('/api/v1/me/password')
        .set('Authorization', `Bearer ${s.access}`)
        .send({ currentPassword: 'wrong-password1', newPassword: 'new-password1' });
      statuses.push(res.status);
      if (res.status === 429) break;
    }
    expect(statuses).toContain(429);
    expect(statuses.filter((st) => st !== 429).every((st) => st === 400)).toBe(true);
    attempts.reset(user.email);
  });

  // ---------- 토큰 재발급 ----------

  it('재발급이 서버 오류로 실패하면 refresh 쿠키를 지우지 않고, 무효 토큰일 때만 지운다', async () => {
    const user = await createUser('refresh-error');
    const s = await session(user.id);
    const clearsRefresh = (res: request.Response) =>
      ((res.headers['set-cookie'] as unknown as string[] | undefined) ?? []).some((c) =>
        c.startsWith('refresh_token=;'),
      );

    // DB 연결 오류처럼 토큰과 관계없는 오류 → 500, 쿠키 유지
    const spy = jest
      .spyOn(TokenService.prototype, 'rotate')
      .mockRejectedValueOnce(new Error('connection lost'));
    try {
      const failed = await refresh(`refresh_token=${s.refresh}`).expect(500);
      expect(clearsRefresh(failed)).toBe(false);
    } finally {
      spy.mockRestore();
    }
    // 같은 쿠키로 다시 시도하면 정상 재발급된다
    await refresh(`refresh_token=${s.refresh}`).expect(200);

    // 무효 토큰 → 401, 쿠키 삭제
    const invalid = await refresh('refresh_token=not-a-valid-token').expect(401);
    expect(clearsRefresh(invalid)).toBe(true);
  });

  // ---------- 이메일 인증·계정 메일 ----------

  it('미인증 계정이 메일 링크로 인증을 마치면 그 전의 소셜 연결·세션이 정리된다', async () => {
    // 이메일이 미인증인 구글 계정으로 새 계정을 만들고 세션을 받는다
    const targetEmail = email('verify-cleanup');
    profiles.google = { sub: `verify-cleanup-${run}`, email: targetEmail, email_verified: false };
    const social = await oauth('google');
    expect(social.signedUp).toBe(true);
    const refreshed = await refresh(social.refreshCookie!).expect(200);
    const access = accessOf(refreshed);
    const cookie = (refreshed.headers['set-cookie'] as unknown as string[])
      .find((c) => c.startsWith('refresh_token='))!
      .split(';')[0];
    await me(access).expect(200);

    // 인증 메일을 받아 링크로 인증한다
    const before = mailCount(targetEmail, '/verify-email');
    await request(http)
      .post('/api/v1/auth/verify-email/resend')
      .send({ email: targetEmail })
      .expect(204);
    const token = await waitForMailToken(targetEmail, '/verify-email', before);
    await request(http).post('/api/v1/auth/verify-email').send({ token }).expect(204);

    const user = await prisma.user.findUniqueOrThrow({
      where: { email: targetEmail },
      include: { authProviders: true },
    });
    expect(user.emailVerifiedAt).not.toBeNull();
    expect(user.authProviders).toEqual([]); // 인증 전에 붙은 소셜 연결은 정리
    await me(access).expect(401); // 인증 전에 발급된 Access Token 무효
    await refresh(cookie).expect(401);
  });

  it('이메일 가입은 약관·개인정보 동의가 둘 다 있어야 하고, 동의 시각과 약관 판을 저장한다', async () => {
    // 가입은 같은 IP에서 분당 5회(STRICT)라서 앞뒤로 호출 기록을 비운다 (아래 "가입은 로그인과 같은 이메일 규칙" 테스트와 같은 방법)
    const throttle = app.get<ThrottlerStorageService>(ThrottlerStorage);
    throttle.onApplicationShutdown();
    const addr = email('signup-consent');
    const body = { email: addr, password: 'candle-sunset-42', name: '가입자' };
    for (const consent of [
      { agreeTerms: true }, // 개인정보 동의 빠짐
      { agreeTerms: true, agreePrivacy: false },
      { agreePrivacy: true }, // 약관 동의 빠짐
    ]) {
      await request(http)
        .post('/api/v1/auth/signup')
        .send({ ...body, ...consent })
        .expect(400);
    }
    expect(await prisma.user.count({ where: { email: addr } })).toBe(0);

    const before = Date.now();
    await request(http)
      .post('/api/v1/auth/signup')
      .send({ ...body, agreeTerms: true, agreePrivacy: true })
      .expect(201);
    const user = await prisma.user.findUniqueOrThrow({ where: { email: addr } });
    expect(user.termsVersion).toBe(TERMS_VERSION);
    expect(user.termsAgreedAt.getTime()).toBeGreaterThanOrEqual(before - 1000);
    expect(user.privacyAgreedAt.getTime()).toBe(user.termsAgreedAt.getTime());
    throttle.onApplicationShutdown();
  });

  it('메일 발송이 잠시 실패해도 가입은 201이고, 인증 메일은 다시 시도되어 도착한다', async () => {
    const addr = email('signup-retry');
    failNextMailTo.add(addr); // 첫 발송 시도는 실패
    await signup(addr).expect(201);

    // 큐의 재시도(3초 뒤)로 도착한 링크로 인증할 수 있다
    const token = await waitForMailToken(addr, '/verify-email', 0, 15_000);
    // 가입 비밀번호 없이·틀리게는 인증되지 않고 링크는 남는다
    const verify = () => request(http).post('/api/v1/auth/verify-email');
    await verify().send({ token }).expect(401);
    await verify().send({ token, password: 'wrong-password1' }).expect(401);
    await verify().send({ token, password: 'candle-sunset-42' }).expect(204);
  });

  it('메일 서버 장애로 보내지 못한 인증 메일은 시간당 한도에 들어가지 않아, 복구 뒤 다시 받을 수 있다', async () => {
    const addr = email('smtp-outage');
    await signup(addr).expect(201);
    await waitForMailToken(addr, '/verify-email', 0);
    const user = await prisma.user.findUniqueOrThrow({ where: { email: addr } });

    // 큐의 재시도 횟수(5번)만큼 실패해도 발송 기록은 늘지 않는다
    for (let i = 0; i < 5; i++) {
      failNextMailTo.add(addr);
      await expect(
        auth.deliverAccountMail({ kind: 'VERIFY_EMAIL', email: addr }, { retry: true }),
      ).rejects.toThrow('SMTP unavailable');
    }
    const where = { userId: user.id, purpose: 'VERIFY_EMAIL' as const };
    expect(await prisma.emailToken.count({ where })).toBe(1);

    // 복구 뒤: 1분 간격만 지나면 재발송 메일이 간다
    await prisma.emailToken.updateMany({
      where,
      data: { createdAt: new Date(Date.now() - 2 * 60_000) },
    });
    const before = mailCount(addr, '/verify-email');
    await auth.deliverAccountMail({ kind: 'VERIFY_EMAIL', email: addr });
    expect(mailCount(addr, '/verify-email')).toBe(before + 1);
  });

  it('가입은 로그인과 같은 이메일 규칙으로 검사해, 받을 수 없는 주소는 400이고 계정도 메일도 생기지 않는다', async () => {
    // 가입은 같은 IP에서 분당 5회(STRICT)라서, 입력마다 호출 기록을 비운다 (메모리 저장소의 정리 함수가 기록을 모두 지운다)
    const throttle = app.get<ThrottlerStorageService>(ThrottlerStorage);
    const startedAt = new Date(Date.now() - 1000);
    const inputs = [
      '',
      '@',
      `plainaddress${run}`,
      `qa${run}@@example.com`,
      `a b${run}@example.com`,
      `x${run}@localhost`,
      `hóng${run}@example.com`,
      `홍길동${run}@example.com`,
      `vic\u200Btim${run}@example.com`, // 폭 없는 공백
      `a\u202Eb${run}@example.com`, // 글자 방향을 바꾸는 제어 문자
      `hong${run}@exam\u00ADple.com`, // 소프트 하이픈
      `a\tb${run}@example.com`,
      `user${run}@example.com,`,
      `a${run}@example.com, b${run}@example.com; c${run}@example.com`,
      `"Name" <x${run}@example.com>`,
      `a${run}@example.com\r\nBcc: b${run}@example.com`,
      `qa${run}@example.com.`, // 끝에 점이 붙은 도메인
      `qa${run}@foo.invalid.`, // 끝에 점을 붙인 예약 도메인
    ];
    for (const input of inputs) {
      throttle.onApplicationShutdown();
      const res = await signup(input);
      const code = (res.body as { error?: { code?: string } }).error?.code;
      // 어떤 입력이 통과했는지 바로 보이게 입력을 같이 비교한다
      expect({ input, status: res.status, code }).toEqual({
        input,
        status: 400,
        code: 'VALIDATION_FAILED',
      });
    }
    throttle.onApplicationShutdown();

    // 입력 그대로든, 정규화한 표기든 계정이 만들어지지 않았다
    const candidates = inputs.flatMap((i) => [i, canonicalEmail(i)]);
    expect(
      await prisma.user.count({
        where: { email: { in: candidates }, createdAt: { gte: startedAt } },
      }),
    ).toBe(0);
    // 인증 메일도 없다 (메일은 큐를 거쳐 워커가 보내므로 잠시 기다린 뒤 확인)
    await sleep(500);
    expect(mails.filter((m) => candidates.includes(m.to)).map((m) => m.to)).toEqual([]);
  });

  it('Swagger 문서의 가입 이메일은 로그인과 같이 email 형식·255자로 적힌다', () => {
    const doc = SwaggerModule.createDocument(app, new DocumentBuilder().build());
    const schemas = doc.components?.schemas as Record<string, SchemaObject>;
    for (const name of ['SignupDto', 'LoginDto', 'EmailDto']) {
      expect({ name, email: schemas[name].properties?.email }).toMatchObject({
        name,
        email: { format: 'email', maxLength: 255 },
      });
    }
  });

  it('이메일별 로그인 실패 제한의 429는 남은 시간을 details와 Retry-After 헤더로 알려 준다', async () => {
    const user = await createUser('login-lockout', { password: 'right-password1' });
    // 여러 IP에서 모두 100번 틀린 상황을 서비스로 직접 만든다 (이메일 전체 상한, IP별 분당 5회 제한을 거치지 않게)
    for (let i = 0; i < 100; i++) attempts.acquire(user.email, `ip-${i}`);
    app.get<ThrottlerStorageService>(ThrottlerStorage).onApplicationShutdown();
    const res = await request(http)
      .post('/api/v1/auth/login')
      .send({ email: user.email, password: 'right-password1' })
      .expect(429);
    const body = res.body as { error: { code: string; details: { retryAfterSeconds: number }[] } };
    expect(body.error.code).toBe('TOO_MANY_REQUESTS');
    const seconds = body.error.details[0].retryAfterSeconds;
    expect(seconds).toBeGreaterThan(14 * 60);
    expect(seconds).toBeLessThanOrEqual(15 * 60);
    expect(res.headers['retry-after']).toBe(String(seconds));
    attempts.reset(user.email);
  });

  it('비밀번호 찾기는 가입 여부·메일 서버 상태와 관계없이 바로 204이고, 가입된 이메일에만 메일이 간다', async () => {
    const user = await createUser('forgot-retry', { password: 'old-password1' });
    const unknown = email('forgot-unknown');
    failNextMailTo.add(user.email);

    await request(http)
      .post('/api/v1/auth/password/forgot')
      .send({ email: user.email })
      .expect(204);
    await request(http).post('/api/v1/auth/password/forgot').send({ email: unknown }).expect(204);

    // 가입된 이메일은 재시도로 메일이 도착하고, 그 링크로 재설정할 수 있다
    const token = await waitForMailToken(user.email, '/reset-password', 0, 15_000);
    await request(http)
      .post('/api/v1/auth/password/reset')
      .send({ token, newPassword: 'new-password1' })
      .expect(204);
    // 가입되지 않은 이메일 작업은 같은 시점에 들어가 이미 처리됐지만 메일은 없다
    expect(mails.some((m) => m.to === unknown)).toBe(false);
  });

  // ---------- 입력값 ----------

  it('이름·전화번호는 앞뒤 공백을 지운 뒤 검사하므로 공백만 보내면 400', async () => {
    const blank = await signup(email('blank'), '   ').expect(400);
    expect((blank.body as { error: { code: string } }).error.code).toBe('VALIDATION_FAILED');

    const user = await createUser('profile-trim');
    const s = await session(user.id);
    const patchMe = (body: object) =>
      request(http).patch('/api/v1/me').set('Authorization', `Bearer ${s.access}`).send(body);

    await patchMe({ name: '   ' }).expect(400);
    await patchMe({ phone: '       ' }).expect(400); // 공백만
    await patchMe({ phone: '--- ---' }).expect(400); // 숫자 없이 구분 기호만

    const ok = await patchMe({ name: '  홍길동  ', phone: ' 010-1234-5678 ' }).expect(200);
    const data = (ok.body as { data: { name: string; phone: string } }).data;
    expect(data.name).toBe('홍길동');
    expect(data.phone).toBe('010-1234-5678');
    // DB에는 암호화해 둔다 (core/common/utils/pii.ts): 표가 새도 번호가 바로 읽히지 않게
    const row = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(row.phone).not.toContain('1234');

    // 바꿀 필드가 없는 본문은 401이 아니라 200으로 현재 정보를 그대로 돌려준다 (로그아웃 처리되면 안 됨)
    const empty = await patchMe({}).expect(200);
    const unchanged = (empty.body as { data: { name: string; phone: string } }).data;
    expect(unchanged.name).toBe('홍길동');
    expect(unchanged.phone).toBe('010-1234-5678');
  });

  it('전화번호는 붙여 넣기에서 흔한 표기(전각·대시·점·괄호·+82)를 받아 한 가지 표기로 저장한다', async () => {
    const user = await createUser('phone-forms');
    const s = await session(user.id);
    const patchPhone = (phone: unknown) =>
      request(http).patch('/api/v1/me').set('Authorization', `Bearer ${s.access}`).send({ phone });
    // 보이지 않거나 비슷해 보이는 글자는 코드 포인트로 만든다
    const ch = (cp: number) => String.fromCodePoint(cp);
    const fullwidth = (v: string) =>
      [...v]
        .map((c) => (/\d/.test(c) ? ch(0xff10 + Number(c)) : c === '-' ? ch(0xff0d) : c))
        .join('');
    const cases: [string, string][] = [
      [fullwidth('010-1234-5678'), '010-1234-5678'],
      [`010${ch(0xff0d)}1234${ch(0xff0d)}5678`, '010-1234-5678'],
      [`010${ch(0x00a0)}1234${ch(0x00a0)}5678`, '010-1234-5678'], // 줄바꿈 없는 공백
      [`010${ch(0x2013)}1234${ch(0x2013)}5678`, '010-1234-5678'], // en 대시
      [`010${ch(0x2011)}1234${ch(0x2011)}5678`, '010-1234-5678'], // 줄바꿈 없는 하이픈
      ['010.1234.5678', '010-1234-5678'],
      ['(02) 123-4567', '02-123-4567'],
      ['+82 (0)10 1234 5678', '010-1234-5678'],
      ['+1 (415) 555-2671', '+14155552671'],
    ];
    for (const [input, stored] of cases) {
      const res = await patchPhone(input).expect(200);
      expect((res.body as { data: { phone: string } }).data.phone).toBe(stored);
    }
    // 맞출 수 없는 값은 400이고, 받는 형식을 알려 준다
    for (const bad of ['010-1234-5678 내선 12', '010/1234/5678', '1234567', '01-123-4567']) {
      const res = await patchPhone(bad).expect(400);
      const body = res.body as { error: { code: string; message: string; details: string[] } };
      expect(body.error.code).toBe('VALIDATION_FAILED');
      expect(JSON.stringify(body.error)).toContain('010-1234-5678');
    }
    const after = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(openPii(after.phone)).toBe('+14155552671'); // 실패한 요청은 저장하지 않았다
  });

  // ---------- 초대 ----------

  it('이메일 미인증 계정은 그 이메일로 온 초대를 수락할 수 없다', async () => {
    const owner = await createUser('owner');
    const ownerSession = await session(owner.id);
    const ws = await request(http)
      .post('/api/v1/workspaces')
      .set('Authorization', `Bearer ${ownerSession.access}`)
      .send({ name: 'sec-ws', businessType: 'STUDIO' })
      .expect(201);
    const wid = (ws.body as { data: { id: string } }).data.id;

    // 이메일이 미인증인 구글 계정으로 새 계정을 만든다 (emailVerified: false)
    const targetEmail = email('invitee');
    profiles.google = { sub: `invitee-${run}`, email: targetEmail, email_verified: false };
    const unverified = await oauth('google');
    expect(unverified.signedUp).toBe(true);
    const refreshed = await refresh(unverified.refreshCookie!).expect(200);
    const unverifiedAccess = accessOf(refreshed);

    await request(http)
      .post(`/api/v1/workspaces/${wid}/invitations`)
      .set('Authorization', `Bearer ${ownerSession.access}`)
      .send({ email: targetEmail, role: 'MEMBER' })
      .expect(201);
    // 초대 메일도 큐를 거쳐 워커가 보내므로 도착할 때까지 기다린다
    const inviteMail = () =>
      mails.find((m) => m.to === targetEmail && m.text.includes('/invitations/'));
    const deadline = Date.now() + 5000;
    while (!inviteMail()) {
      if (Date.now() > deadline) throw new Error(`초대 메일이 오지 않음: ${targetEmail}`);
      await sleep(50);
    }
    const inviteToken = inviteMail()!.text.match(/invitations\/([A-Za-z0-9_-]+)/)![1];

    const listed = await request(http)
      .get('/api/v1/me/invitations')
      .set('Authorization', `Bearer ${unverifiedAccess}`)
      .expect(200);
    expect((listed.body as { data: unknown[] }).data).toEqual([]);
    const accepted = await request(http)
      .post(`/api/v1/invitations/${inviteToken}/accept`)
      .set('Authorization', `Bearer ${unverifiedAccess}`)
      .expect(403);
    expect((accepted.body as { error: { code: string } }).error.code).toBe('EMAIL_NOT_VERIFIED');
  });

  // ---------- 파일 업로드 ----------

  it('프로젝트 참여자가 아니면 본문을 읽기 전에 404, 필드 개수를 넘으면 거부된다', async () => {
    const owner = await createUser('upowner');
    const outsider = await createUser('outsider');
    const [o, x] = [await session(owner.id), await session(outsider.id)];
    const ws = await request(http)
      .post('/api/v1/workspaces')
      .set('Authorization', `Bearer ${o.access}`)
      .send({ name: 'u', businessType: 'STUDIO' });
    const wid = (ws.body as { data: { id: string } }).data.id;
    const p = await request(http)
      .post(`/api/v1/workspaces/${wid}/projects`)
      .set('Authorization', `Bearer ${o.access}`)
      .send({ title: 't', clientName: 'c' });
    const pid = (p.body as { data: { id: string } }).data.id;
    const png = Buffer.from('89504e470d0a1a0a', 'hex');

    // 참여자가 아니면 본문을 읽기 전에 거부 → 깨진 multipart를 보내도 파싱 오류(400)가 아니라 404
    const denied = await request(http)
      .post(`/api/v1/projects/${pid}/files`)
      .set('Authorization', `Bearer ${x.access}`)
      .set('Content-Type', 'multipart/form-data; boundary=x')
      .send('this is not multipart');
    expect(denied.status).toBe(404);
    // 참여자의 정상 업로드는 가드를 통과한다 (8바이트 PNG 헤더뿐이라 이미지 처리 단계에서 415)
    const allowed = await request(http)
      .post(`/api/v1/projects/${pid}/files`)
      .set('Authorization', `Bearer ${o.access}`)
      .field('kind', 'ETC')
      .attach('file', png, 'a.png');
    expect(allowed.status).toBe(415);

    let flood = request(http)
      .post(`/api/v1/projects/${pid}/files`)
      .set('Authorization', `Bearer ${o.access}`);
    for (let i = 0; i < 20; i++) flood = flood.field(`f${i}`, 'x');
    const flooded = await flood;
    // DTO 검증("입력값이 올바르지 않습니다")까지 가기 전에 multer의 필드 수 제한에서 끊겨야 한다
    // (multer 원문 "Too many fields"는 전역 예외 필터가 한국어 문장으로 바꾼다, core/errors/all-exceptions.filter.ts)
    expect(flooded.status).toBe(400);
    expect((flooded.body as { error: { message: string } }).error.message).toBe(
      '업로드 폼의 항목이 너무 많아요.',
    );
  });
});
