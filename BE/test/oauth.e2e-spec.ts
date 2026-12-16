// 소셜 로그인 e2e 테스트.
// 실제 앱(라우팅·가드·쿠키·DB)을 띄우고, 구글 서버와의 통신(fetch)만 가짜 응답으로 바꾼다.
// 실행: npm run test:e2e   (MySQL이 떠 있어야 함, .env의 DATABASE_URL 사용)
import { JwtService } from '@nestjs/jwt';
import { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { ThrottlerStorage, ThrottlerStorageService } from '@nestjs/throttler';
import { PrismaClient } from '../src/generated/prisma/client';
import { prismaAdapter } from '../src/core/infra/prisma/prisma.service';
import request from 'supertest';
import type { App } from 'supertest/types';
import { withdrawnEmail } from '../src/core/common/utils/reserved-email';
import { PrismaService } from '../src/core/infra/prisma/prisma.service';
import { TERMS_VERSION } from '../src/domains/auth/terms';
import { waitUntilBlocked } from './lock-wait';

// 앱이 읽기 전에 소셜 로그인 설정을 넣는다. (.env 값보다 process.env가 우선)
process.env.GOOGLE_CLIENT_ID = 'test-google';
process.env.GOOGLE_CLIENT_SECRET = 'test-google-secret';
process.env.OAUTH_CALLBACK_BASE_URL = 'http://api.test/api/v1/auth/oauth';
process.env.APP_WEB_URL = 'http://web.test';

const run = Date.now();
const email = (name: string) => `${name}.${run}@example.com`;
const AGREE = { agreeTerms: true, agreePrivacy: true };

/** 다음 사용자 정보 요청에 돌려줄 가짜 응답 */
let profile: unknown;

describe('소셜 로그인 (e2e)', () => {
  let app: NestExpressApplication;
  let http: App;
  let prisma: PrismaService;
  // "앞선 요청" 전용 DB 클라이언트 (test/workspace-members.e2e-spec.ts의 [동시에 들어온 요청을 재현하는 방법] 참고)
  let other: PrismaClient;

  beforeAll(async () => {
    // process.env를 먼저 채운 뒤에 앱 모듈을 불러와야 설정이 반영된다
    const { AppModule } = await import('../src/app.module');
    const { setupApp } = await import('../src/app.setup');
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication<NestExpressApplication>();
    setupApp(app);
    await app.init();
    http = app.getHttpServer();
    prisma = app.get(PrismaService);
    other = new PrismaClient({ adapter: prismaAdapter() });
    await other.$connect();

    // 구글 서버 흉내: 토큰 교환은 항상 성공, 사용자 정보는 profile을 돌려준다
    jest.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const url = String(input instanceof Request ? input.url : input);
      const json = (body: unknown, status = 200) =>
        Promise.resolve(new Response(JSON.stringify(body), { status }));
      if (url.includes('oauth2.googleapis.com')) return json({ access_token: 'provider-token' });
      if (url.includes('openidconnect.googleapis.com')) return json(profile);
      return json({ error: 'unexpected url' }, 500);
    });
  });

  // complete-signup은 가입과 같이 같은 IP에서 분당 5회(STRICT)다. 테스트마다 호출 기록을 비운다 (메모리 저장소의 정리 함수가 모두 지운다)
  beforeEach(() => app.get<ThrottlerStorageService>(ThrottlerStorage).onApplicationShutdown());

  afterAll(async () => {
    jest.restoreAllMocks();
    await other?.$disconnect();
    await app?.close(); // 앱 시작에 실패했으면 app이 없다 (원래 오류가 가려지지 않게)
  });

  it('Swagger 문서는 시작·콜백의 응답을 실제와 같이 302(이동)로 적는다 (200이 아님)', () => {
    const doc = SwaggerModule.createDocument(app, new DocumentBuilder().build());
    for (const path of [
      '/api/v1/auth/oauth/{provider}',
      '/api/v1/auth/oauth/{provider}/callback',
    ]) {
      const responses = doc.paths[path]?.get?.responses ?? {};
      expect({ path, statuses: Object.keys(responses).sort() }).toEqual({
        path,
        statuses: ['302', '404'],
      });
    }
  });

  /** 1) 로그인 시작 → state와 state 쿠키를 받는다 */
  async function start() {
    const res = await request(http).get('/api/v1/auth/oauth/google').expect(302);
    const location = new URL(res.headers.location);
    const cookies = res.headers['set-cookie'] as unknown as string[];
    const stateCookie = cookies.find((c) => c.startsWith('oauth_state='))!.split(';')[0];
    return { location, state: location.searchParams.get('state')!, stateCookie };
  }

  /** 살아 있는 쿠키 하나를 "이름=값"으로 (지우는 Set-Cookie는 빼고) */
  const liveCookie = (res: { headers: Record<string, unknown> }, name: string) =>
    ((res.headers['set-cookie'] as string[] | undefined) ?? [])
      .find((c) => c.startsWith(`${name}=`) && !c.includes('Expires=Thu, 01 Jan 1970'))
      ?.split(';')[0];

  /** 콜백 요청 (구글이 돌려보내는 주소) */
  const callbackRequest = (query: object, cookie: string) =>
    request(http).get('/api/v1/auth/oauth/google/callback').query(query).set('Cookie', cookie);
  const errorCode = (res: request.Response) => (res.body as { error: { code: string } }).error.code;

  /** 같은 이메일로 이미 가입한 계정 (비밀번호 있음). verified: false면 이메일 미인증 */
  const createExisting = (publicId: string, name: string, displayName: string, verified = true) =>
    prisma.user.create({
      data: {
        publicId,
        email: email(name),
        passwordHash: 'x',
        name: displayName,
        emailVerifiedAt: verified ? new Date() : null,
      },
    });

  /** 가입 동의 단계의 마지막 요청 (프론트 동의 화면이 보내는 것) */
  const completeSignup = (cookie: string | undefined, body: object = AGREE) => {
    const req = request(http).post('/api/v1/auth/oauth/complete-signup');
    return (cookie ? req.set('Cookie', cookie) : req).send(body);
  };

  /**
   * 3) 콜백 → 프론트로 보내는 주소와 refresh 쿠키를 돌려준다.
   * 처음 보는 구글 계정이면(mode=signup) 동의 화면에서 둘 다 동의해 complete-signup까지 마친다 (signedUp: true).
   * signup: false면 그 단계에서 멈추고 대기 가입 쿠키(pendingCookie)만 돌려준다.
   */
  async function callback(opts: { state?: string; cookie?: string; signup?: boolean } = {}) {
    const started = await start();
    const res = await callbackRequest(
      { code: 'auth-code', state: opts.state ?? started.state },
      opts.cookie ?? started.stateCookie,
    ).expect(302);
    const redirect = new URL(res.headers.location);
    const signedUp = redirect.searchParams.get('mode') === 'signup';
    const pendingCookie = liveCookie(res, 'oauth_signup');
    if (signedUp && opts.signup !== false) {
      const done = await completeSignup(pendingCookie).expect(200);
      return {
        redirect,
        signedUp,
        pendingCookie,
        refreshCookie: liveCookie(done, 'refresh_token'),
      };
    }
    return { redirect, signedUp, pendingCookie, refreshCookie: liveCookie(res, 'refresh_token') };
  }

  /** refresh 쿠키로 accessToken을 받아 /me를 조회한다 (프론트 콜백 페이지가 하는 일) */
  async function me(refreshCookie: string) {
    const refreshed = await request(http)
      .post('/api/v1/auth/refresh')
      .set('Cookie', refreshCookie)
      .expect(200);
    const token = (refreshed.body as { data: { accessToken: string } }).data.accessToken;
    const meRes = await request(http).get('/api/v1/me').set('Authorization', `Bearer ${token}`);
    const providers = await request(http)
      .get('/api/v1/me/providers')
      .set('Authorization', `Bearer ${token}`);
    return {
      token,
      me: (
        meRes.body as {
          data: { id: string; email: string; hasPassword: boolean; emailVerified: boolean };
        }
      ).data,
      providers: (providers.body as { data: { provider: string }[] }).data.map((p) => p.provider),
    };
  }

  it('시작하면 구글 로그인 페이지로 이동하고 state 쿠키를 굽는다', async () => {
    const { location, stateCookie } = await start();
    expect(location.origin + location.pathname).toBe(
      'https://accounts.google.com/o/oauth2/v2/auth',
    );
    expect(location.searchParams.get('client_id')).toBe('test-google');
    expect(location.searchParams.get('scope')).toBe('openid email profile');
    expect(location.searchParams.get('redirect_uri')).toBe(
      'http://api.test/api/v1/auth/oauth/google/callback',
    );
    expect(stateCookie).toMatch(/^oauth_state=google\./);
  });

  it('구글 외의 제공자는 404', async () => {
    for (const provider of ['kakao', 'naver', 'apple']) {
      await request(http).get(`/api/v1/auth/oauth/${provider}`).expect(404);
    }
  });

  it('state가 다르거나 쿠키가 없으면 OAUTH_STATE_MISMATCH', async () => {
    const tampered = await callback({ state: 'forged' });
    expect(tampered.redirect.searchParams.get('error')).toBe('OAUTH_STATE_MISMATCH');
    const noCookie = await callback({ cookie: 'other=1' });
    expect(noCookie.redirect.searchParams.get('error')).toBe('OAUTH_STATE_MISMATCH');
  });

  it('사용자가 동의 화면에서 취소하면 OAUTH_CANCELLED', async () => {
    const { stateCookie, state } = await start();
    const res = await callbackRequest({ error: 'access_denied', state }, stateCookie).expect(302);
    expect(new URL(res.headers.location).searchParams.get('error')).toBe('OAUTH_CANCELLED');
  });

  it('처음 온 사용자는 소셜 전용 계정으로 가입되고, 다시 오면 같은 계정으로 로그인된다', async () => {
    profile = {
      sub: `new-${run}`,
      email: email('google-new').toUpperCase(), // 대문자로 와도 소문자로 저장
      email_verified: true,
      name: '구글유저',
    };
    const first = await callback();
    expect(first.redirect.origin + first.redirect.pathname).toBe('http://web.test/oauth/callback');
    expect(first.signedUp).toBe(true);
    expect(first.refreshCookie).toBeDefined();

    const a = await me(first.refreshCookie!);
    expect(a.me.email).toBe(email('google-new'));
    expect(a.me.hasPassword).toBe(false);
    expect(a.me.emailVerified).toBe(true);
    expect(a.providers).toEqual(['google']);

    const second = await callback();
    expect(second.signedUp).toBe(false);
    expect(second.redirect.search).toBe(''); // 기존 계정 로그인 성공은 쿼리 없이 돌아온다
    const b = await me(second.refreshCookie!);
    expect(b.me.id).toBe(a.me.id);

    // 소셜 전용 계정은 마지막 로그인 수단을 해제할 수 없다
    await request(http)
      .delete('/api/v1/me/providers/google')
      .set('Authorization', `Bearer ${b.token}`)
      .expect(409);
    // 지원하지 않는 제공자 이름은 400
    await request(http)
      .delete('/api/v1/me/providers/kakao')
      .set('Authorization', `Bearer ${b.token}`)
      .expect(400);
  });

  it('인증된 같은 이메일의 소셜 전용 계정(비밀번호 없음)이 있으면 그 계정에 연결한다', async () => {
    const existing = await createExisting(
      `01TESTLINK${String(run).slice(-16)}`,
      'linked',
      '기존회원',
    );
    await prisma.user.update({ where: { id: existing.id }, data: { passwordHash: null } });
    profile = { sub: `g-${run}`, email: email('linked'), email_verified: true, name: 'G' };

    const res = await callback();
    expect(res.signedUp).toBe(false);
    const m = await me(res.refreshCookie!);
    expect(m.me.id).toBe(existing.publicId);
    expect(m.me.emailVerified).toBe(true);
    expect(m.providers).toEqual(['google']);
  });

  it('인증된 같은 이메일의 계정에 비밀번호가 있으면 자동 연결하지 않고 EMAIL_ALREADY_EXISTS (선점 가입 방지)', async () => {
    // 비밀번호는 이메일 인증 전에 남이 정했을 수 있다 (oauth.service.ts [비밀번호가 있는 인증된 계정...])
    const existing = await createExisting(
      `01TESTPWLNK${String(run).slice(-15)}`,
      'pw-linked',
      '비번회원',
    );
    profile = { sub: `gp-${run}`, email: email('pw-linked'), email_verified: true, name: 'G' };

    const res = await callback();
    expect(res.redirect.searchParams.get('error')).toBe('EMAIL_ALREADY_EXISTS');
    expect(res.refreshCookie).toBeUndefined();
    expect(await prisma.authProvider.count({ where: { userId: existing.id } })).toBe(0);
    const after = await prisma.user.findUniqueOrThrow({ where: { id: existing.id } });
    expect(after.passwordHash).toBe('x');
  });

  it('미인증 기존 계정이면 연결하면서 기존 비밀번호를 지운다', async () => {
    // 미인증 계정의 비밀번호는 이메일 주인이 정한 비밀번호라는 보장이 없다
    const existing = await createExisting(
      `01TESTUNVR${String(run).slice(-16)}`,
      'unverified',
      '미인증회원',
      false,
    );
    profile = { sub: `gu-${run}`, email: email('unverified'), email_verified: true, name: 'G' };

    const res = await callback();
    const m = await me(res.refreshCookie!);
    expect(m.me.id).toBe(existing.publicId);
    expect(m.me.hasPassword).toBe(false);
    expect(m.me.emailVerified).toBe(true);
  });

  it('구글 이메일이 미인증이면 기존 계정에 연결하지 않는다', async () => {
    await createExisting(`01TESTNOLNK${String(run).slice(-15)}`, 'existing', '기존회원2');
    profile = { sub: `nv-${run}`, email: email('existing'), email_verified: false };
    const res = await callback();
    expect(res.redirect.searchParams.get('error')).toBe('EMAIL_ALREADY_EXISTS');
    expect(res.refreshCookie).toBeUndefined();
  });

  it('이메일을 받지 못하면 EMAIL_REQUIRED', async () => {
    profile = { sub: `ne-${run}` };
    const res = await callback();
    expect(res.redirect.searchParams.get('error')).toBe('EMAIL_REQUIRED');
  });

  it('제공자 통신이 실패하면 OAUTH_FAILED', async () => {
    (globalThis.fetch as jest.Mock).mockImplementationOnce(() =>
      Promise.resolve(new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 })),
    );
    const res = await callback();
    expect(res.redirect.searchParams.get('error')).toBe('OAUTH_FAILED');
  });

  it('구글 이름이 10자를 넘으면 이모지를 반으로 가르지 않고 10자(코드 포인트)까지 저장한다', async () => {
    const longName = 'x'.repeat(9) + '😀' + 'tail'; // UTF-16 기준 9~10번째 단위에 이모지가 걸린다
    profile = {
      sub: `long-${run}`,
      email: email('google-long-name'),
      email_verified: true,
      name: longName,
    };
    const res = await callback();
    expect(res.redirect.searchParams.get('error')).toBeNull();
    expect(res.signedUp).toBe(true);
    const user = await prisma.user.findUniqueOrThrow({
      where: { email: email('google-long-name') },
    });
    expect(user.name).toBe('x'.repeat(9) + '😀');
  });

  it('같은 이메일 계정에 연결하는 중에 그 계정의 탈퇴가 먼저 끝나면, 탈퇴한 계정에 연결하지 않고 새 계정으로 가입된다', async () => {
    const existing = await createExisting(
      `01TESTWDLNK${String(run).slice(-15)}`,
      'withdrawing',
      '탈퇴중회원',
    );
    profile = { sub: `wd-${run}`, email: email('withdrawing'), email_verified: true, name: 'G' };
    const started = await start();

    // 앞선 요청 = 그 계정의 회원 탈퇴 (사용자 행을 잡고, 이메일을 익명화하고, 소셜 연결을 지운다)
    const { pending } = await other.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM users WHERE id = ${existing.id} FOR UPDATE`;
        const pending = callbackRequest(
          { code: 'auth-code', state: started.state },
          started.stateCookie,
        ).then((r) => r);
        // 로그인이 이 트랜잭션의 사용자 행 잠금에서 기다리는 단계까지 온 것을 확인한다 (test/lock-wait.ts)
        await waitUntilBlocked(tx, pending);
        await tx.user.update({
          where: { id: existing.id },
          data: {
            status: 'WITHDRAWN',
            deletedAt: new Date(),
            email: withdrawnEmail(existing.publicId),
            name: '탈퇴한 사용자',
            passwordHash: null,
          },
        });
        await tx.authProvider.deleteMany({ where: { userId: existing.id } });
        return { pending }; // 객체로 감싸야 커밋 전에 응답을 기다리지 않는다
      },
      { timeout: 10_000 },
    );
    const res = await pending;
    expect(res.status).toBe(302);
    const redirect = new URL(res.headers.location);
    expect(redirect.searchParams.get('error')).toBeNull();
    // 탈퇴한 계정에 붙지 않고 처음 보는 구글 계정으로 판단돼 가입 동의 단계로 간다 → 동의하면 새 계정
    expect(redirect.searchParams.get('mode')).toBe('signup');
    await completeSignup(liveCookie(res, 'oauth_signup')).expect(200);

    // 탈퇴한 계정에는 구글 연결이 남지 않고, 그 구글 계정은 새 계정에 연결된다
    expect(await prisma.authProvider.count({ where: { userId: existing.id } })).toBe(0);
    const link = await prisma.authProvider.findFirstOrThrow({
      where: { provider: 'GOOGLE', providerUserId: `wd-${run}` },
      include: { user: true },
    });
    expect(link.user.id).not.toBe(existing.id);
    expect(link.user.email).toBe(email('withdrawing'));
  });

  it('같은 구글 계정의 첫 로그인이 두 기기에서 겹쳐 다른 쪽이 먼저 연결하면, 늦은 쪽도 그 계정으로 로그인된다', async () => {
    const existing = await createExisting(
      `01TESTDUPLNK${String(run).slice(-14)}`,
      'dual-first',
      '동시로그인회원',
    );
    const sub = `dual-${run}`;
    profile = { sub, email: email('dual-first'), email_verified: true, name: 'G' };
    const started = await start();

    // 앞선 요청 = 다른 기기의 같은 구글 계정 첫 로그인 (사용자 행을 잡고 이 계정에 구글 연결을 만든다)
    const { pending } = await other.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM users WHERE id = ${existing.id} FOR UPDATE`;
        const pending = callbackRequest(
          { code: 'auth-code', state: started.state },
          started.stateCookie,
        ).then((r) => r);
        // 로그인이 이 트랜잭션의 사용자 행 잠금에서 기다리는 단계까지 온 것을 확인한다 (test/lock-wait.ts)
        await waitUntilBlocked(tx, pending);
        await tx.authProvider.create({
          data: {
            userId: existing.id,
            provider: 'GOOGLE',
            providerUserId: sub,
            email: email('dual-first'),
          },
        });
        return { pending }; // 객체로 감싸야 커밋 전에 응답을 기다리지 않는다
      },
      { timeout: 10_000 },
    );
    const res = await pending;
    expect(res.status).toBe(302);
    const redirect = new URL(res.headers.location);
    expect(redirect.searchParams.get('error')).toBeNull();
    expect(redirect.searchParams.get('mode')).toBeNull();

    // 늦은 쪽도 같은 계정으로 로그인되고, 연결은 하나만 남는다
    const m = await me(liveCookie(res, 'refresh_token')!);
    expect(m.me.id).toBe(existing.publicId);
    expect(m.providers).toEqual(['google']);
    expect(await prisma.authProvider.count({ where: { userId: existing.id } })).toBe(1);
  });

  // ---------- 가입 동의 단계 (oauth.service.ts [가입 동의 단계]) ----------

  it('처음 보는 구글 계정은 동의 전에는 계정을 만들지 않고, 둘 다 동의해야 만들며 동의 기록을 남긴다', async () => {
    profile = {
      sub: `consent-${run}`,
      email: email('consent'),
      email_verified: true,
      name: '동의',
    };
    const res = await callback({ signup: false });
    expect(res.redirect.searchParams.get('mode')).toBe('signup');
    expect(res.redirect.searchParams.get('provider')).toBe('google');
    expect(res.refreshCookie).toBeUndefined(); // 아직 로그인 세션 없음
    expect(res.pendingCookie).toBeDefined();
    expect(await prisma.user.count({ where: { email: email('consent') } })).toBe(0);

    // 개인정보 동의가 빠지면 400, 계정은 여전히 없다. 쿠키는 남아 체크하고 다시 보낼 수 있다
    const missing = await completeSignup(res.pendingCookie, { agreeTerms: true }).expect(400);
    expect(errorCode(missing)).toBe('VALIDATION_FAILED');
    await completeSignup(res.pendingCookie, { agreeTerms: true, agreePrivacy: false }).expect(400);
    expect(await prisma.user.count({ where: { email: email('consent') } })).toBe(0);

    const before = Date.now();
    const done = await completeSignup(res.pendingCookie).expect(200);
    const body = (done.body as { data: { accessToken: string; user: { email: string } } }).data;
    expect(body.user.email).toBe(email('consent'));
    expect(liveCookie(done, 'refresh_token')).toBeDefined();

    const meRes = await request(http)
      .get('/api/v1/me')
      .set('Authorization', `Bearer ${body.accessToken}`)
      .expect(200);
    const mine = (
      meRes.body as {
        data: { termsAgreedAt: string; privacyAgreedAt: string; termsVersion: string };
      }
    ).data;
    expect(mine.termsVersion).toBe(TERMS_VERSION);
    expect(new Date(mine.termsAgreedAt).getTime()).toBeGreaterThanOrEqual(before - 1000);
    expect(mine.privacyAgreedAt).toBe(mine.termsAgreedAt);

    // 같은 대기 가입 토큰을 다시 쓰면 409 (계정은 하나뿐)
    const again = await completeSignup(res.pendingCookie).expect(409);
    expect(errorCode(again)).toBe('PROVIDER_ALREADY_LINKED');
    expect(await prisma.user.count({ where: { email: email('consent') } })).toBe(1);
  });

  it('대기 가입 토큰이 없거나·만료됐거나·위조됐으면 400 INVALID_TOKEN', async () => {
    const jwt = app.get(JwtService);
    const payload = {
      provider: 'GOOGLE',
      providerUserId: `forged-${run}`,
      email: email('forged'),
      emailVerified: true,
      name: null,
    };
    const audience = 'scenarie-oauth-signup';
    const expired = await jwt.signAsync(payload, { audience, expiresIn: -10 });
    const otherKey = await jwt.signAsync(payload, {
      audience,
      secret: 'not-our-secret-not-our-secret-not-our-secret',
    });
    const wrongAudience = await jwt.signAsync(payload); // 로그인 토큰과 같은 대상(scenarie-api)
    for (const cookie of [
      undefined,
      'oauth_signup=garbage',
      `oauth_signup=${expired}`,
      `oauth_signup=${otherKey}`,
      `oauth_signup=${wrongAudience}`,
    ]) {
      const res = await completeSignup(cookie).expect(400);
      expect({ cookie, code: errorCode(res) }).toEqual({
        cookie,
        code: 'INVALID_TOKEN',
      });
    }
    expect(await prisma.user.count({ where: { email: email('forged') } })).toBe(0);
  });
});
