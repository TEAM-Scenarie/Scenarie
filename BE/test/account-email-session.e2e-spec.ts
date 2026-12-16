// 계정 이메일 표기·메일 발송 간격·로그아웃·토큰 기록 정리 e2e 테스트.
//   - 이메일 컬럼은 글자 그대로 비교한다: 글자가 다른(악센트·보이지 않는 글자) 주소는 다른 계정이다
//   - 로그인 중 DB 오류로 끝난 시도는 이메일별 실패 횟수에 남지 않는다
//   - 인증·재설정 메일은 받는 주소별 발송 간격을 지킨다
//   - 로그아웃은 Access Token의 세션도 끝내고, 기기 로그아웃과 같이 진행 중인 이메일 변경 링크를 무효로 한다
//     (Access Token이 무효·만료이거나 쿠키만 있어도 항상 204로 쿠키의 세션을 끝내고 쿠키를 지운다)
//   - 이미 쓴 메일 링크를 다시 보내면: 인증·이메일 변경 확인은 목적이 이미 이루어졌으면 204, 재설정은 400에 다른 안내
//   - 비밀번호 변경을 같은 세션에서 두 번 보내면 두 번째는 401이 아니라 409 PASSWORD_ALREADY_CHANGED
//   - 탈퇴하면 refresh 토큰 행(IP·User-Agent)을 지우고, 오래된 토큰 기록은 주기 정리로 지운다
// 실제 앱·DB로 실행하고, 메일 발송만 가짜로 바꾼다.
// 실행: npm run test:e2e   (MySQL·Redis 필요)
import { JwtService } from '@nestjs/jwt';
import { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types';
import { AuthUser } from '../src/core/common/types/auth-user';
import { sha256 } from '../src/core/common/utils/crypto';
import { hashPassword } from '../src/core/common/utils/password';
import { AppException, ErrorBody as AppErrorBody } from '../src/core/errors';
import { Mail, MailService } from '../src/core/infra/mail/mail.service';
import { PrismaService } from '../src/core/infra/prisma/prisma.service';
import { AuthService } from '../src/domains/auth/auth.service';
import { OAuthService } from '../src/domains/auth/oauth.service';
import { TokenService } from '../src/domains/auth/token.service';
import { UserService } from '../src/domains/users/user.service';

process.env.APP_WEB_URL = 'http://web.test';

const run = Date.now();
const email = (name: string) => `ems-${name}.${run}@example.com`;
let seq = 0;
const publicId = () => `01EMS${String(run).slice(-12)}${String(++seq).padStart(9, '0')}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const DAY_MS = 24 * 60 * 60 * 1000;

const mails: Mail[] = [];

describe('계정 이메일 표기·메일 발송 간격·로그아웃·토큰 기록 정리 (e2e)', () => {
  let app: NestExpressApplication;
  let http: App;
  let prisma: PrismaService;
  let auth: AuthService;
  let tokens: TokenService;
  let users: UserService;
  let oauth: OAuthService;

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
    users = app.get(UserService);
    oauth = app.get(OAuthService);

    jest.spyOn(MailService.prototype, 'send').mockImplementation((m: Mail) => {
      mails.push(m);
      return Promise.resolve();
    });
  });

  afterAll(async () => {
    jest.restoreAllMocks();
    await app?.close(); // 앱 시작에 실패했으면 app이 없다 (원래 오류가 가려지지 않게)
  });

  // ---------- 도우미 ----------

  const createUser = async (
    address: string,
    opts: { password?: string; verified?: boolean } = {},
  ) =>
    prisma.user.create({
      data: {
        publicId: publicId(),
        email: address,
        name: 'user',
        passwordHash: opts.password ? await hashPassword(opts.password) : null,
        emailVerifiedAt: opts.verified === false ? null : new Date(),
      },
    });

  /** 로그인 API(분당 5회 제한)를 거치지 않고 세션을 만든다 */
  const session = async (userId: bigint) => {
    const user = await prisma.user.findUniqueOrThrow({ where: { id: userId } });
    const r = await auth.startSession(user, { ip: '203.0.113.10' });
    return { access: r.accessToken, refresh: r.refresh.token, sessionId: r.refresh.familyId };
  };

  const authUser = async (userId: bigint, sessionId: string): Promise<AuthUser> => {
    const u = await prisma.user.findUniqueOrThrow({ where: { id: userId } });
    return {
      id: u.id,
      publicId: u.publicId,
      email: u.email,
      emailVerified: !!u.emailVerifiedAt,
      sessionId,
    };
  };

  const me = (access: string) =>
    request(http).get('/api/v1/me').set('Authorization', `Bearer ${access}`);
  const refresh = (token: string) =>
    request(http).post('/api/v1/auth/refresh').set('Cookie', `refresh_token=${token}`);
  const failCode = (p: Promise<unknown>) =>
    p.then(
      () => 'OK',
      (e: AppException) => (e.getResponse() as AppErrorBody).code,
    );

  const waitForMail = async (pred: (m: Mail) => boolean, timeoutMs = 5000) => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const found = mails.find(pred);
      if (found) return found;
      if (Date.now() > deadline) throw new Error('메일이 오지 않음');
      await sleep(50);
    }
  };

  /** 이메일 변경을 요청하고, 새 주소로 온 확인 메일의 링크 토큰을 돌려준다 */
  const startEmailChange = async (userId: bigint, sessionId: string, newEmail: string) => {
    await users.requestEmailChange(await authUser(userId, sessionId), {
      newEmail,
      currentPassword: 'old-password1',
    });
    const mail = await waitForMail(
      (m) => m.to === newEmail && m.text.includes('/confirm-email-change'),
    );
    return mail.text.match(/confirm-email-change\?token=([A-Za-z0-9_-]+)/)![1];
  };
  const logout = () => request(http).post('/api/v1/auth/logout');

  // ---------- 1. 이메일 표기 ----------

  describe('이메일은 글자 그대로 같은 주소만 같은 계정이다', () => {
    it('구글 로그인은 도메인에 악센트만 다른 주소의 계정에 연결하지 않고 새 계정을 만든다', async () => {
      const real = `same.${run}@gmail.example`;
      const lookAlike = `same.${run}@gmáil.example`;
      // 비슷한 주소로 먼저 만들어진 미인증 계정 (비밀번호 있음)
      const other = await createUser(lookAlike, { password: 'other-password1', verified: false });

      const out = await oauth.login(
        {
          provider: 'GOOGLE',
          providerUserId: `ems-google-${run}`,
          email: real,
          emailVerified: true,
          name: 'google user',
        },
        {},
      );
      // 처음 보는 구글 계정 → 가입 동의 단계로 간다. 동의를 마치면 진짜 주소로 새 계정이 생긴다
      if (!('pendingSignup' in out)) throw new Error('가입 동의 단계로 가야 한다');
      const result = await oauth.completeSignup(out.pendingSignup, {});
      expect(result.user.email).toBe(real);

      // 비슷한 주소의 계정은 아무것도 바뀌지 않는다 (구글 연결·인증 처리·비밀번호 삭제 없음)
      const after = await prisma.user.findUniqueOrThrow({
        where: { id: other.id },
        include: { authProviders: true },
      });
      expect(after.authProviders).toEqual([]);
      expect(after.emailVerifiedAt).toBeNull();
      expect(after.passwordHash).not.toBeNull();
    });

    it('보이지 않는 글자만 다른 주소의 계정이 있어도 진짜 주소로 가입할 수 있다', async () => {
      const real = email('lookalike');
      await createUser(real.replace('lookalike', 'look\u200Balike'));

      const created = await auth.signup({
        email: real,
        password: 'candle-sunset-42',
        name: '가입자',
        agreeTerms: true,
        agreePrivacy: true,
      });
      expect(created.email).toBe(real);
    });

    it('악센트만 다른 주소로는 그 계정의 비밀번호로 로그인되지 않는다', async () => {
      const user = await createUser(email('accent-login'), { password: 'right-password1' });
      const variant = user.email.replace('accent', 'accént');
      expect(await failCode(auth.login({ email: variant, password: 'right-password1' }, {}))).toBe(
        'INVALID_CREDENTIALS',
      );
    });
  });

  // ---------- 2. 로그인 실패 횟수 ----------

  it('로그인 중 DB 오류로 끝난 시도는 실패 횟수에 남지 않아, 복구 뒤 바로 로그인된다', async () => {
    const user = await createUser(email('login-db-error'), { password: 'right-password1' });
    const dto = { email: user.email, password: 'right-password1' };
    const spy = jest
      .spyOn(
        auth as unknown as { findActiveByEmail: (e: string) => Promise<unknown> },
        'findActiveByEmail',
      )
      .mockRejectedValue(new Error('db unavailable'));
    try {
      // 한도(15분에 10번)보다 많이 다시 시도해도 429가 아니라 원래 오류가 나간다
      for (let i = 0; i < 12; i++) {
        await expect(auth.login(dto, {})).rejects.toThrow('db unavailable');
      }
    } finally {
      spy.mockRestore();
    }
    const ok = await auth.login(dto, {});
    expect(ok.accessToken).toBeDefined();
  });

  // ---------- 3. 메일 발송 간격 ----------

  it('재설정 메일은 1분 안에 다시 보내지 않고, 1시간에 5통까지만 보낸다 (같은 작업의 재시도는 예외)', async () => {
    const user = await createUser(email('mail-interval'), { password: 'old-password1' });
    const deliver = (retry?: boolean) =>
      auth.deliverAccountMail({ kind: 'RESET_PASSWORD', email: user.email }, { retry });
    const issued = () =>
      prisma.emailToken.count({ where: { userId: user.id, purpose: 'RESET_PASSWORD' } });
    const sent = () =>
      mails.filter((m) => m.to === user.email && m.text.includes('/reset-password')).length;
    /** 지금까지 보낸 기록을 2분 전으로 옮긴다 (1분 간격이 지난 상태) */
    const age = () =>
      prisma.emailToken.updateMany({
        where: { userId: user.id },
        data: { createdAt: new Date(Date.now() - 2 * 60_000) },
      });

    await deliver();
    await deliver();
    await deliver();
    expect(await issued()).toBe(1);
    expect(sent()).toBe(1);
    // 처음 보낸 링크가 무효가 되지 않았다
    expect(
      await prisma.emailToken.count({
        where: { userId: user.id, purpose: 'RESET_PASSWORD', usedAt: null },
      }),
    ).toBe(1);

    // 같은 작업의 재시도(앞 시도가 발송에 실패)는 간격과 관계없이 보낸다
    await deliver(true);
    expect(await issued()).toBe(2);

    // 1분이 지나면 다시 보낸다. 1시간 안에 5통이 되면 더 보내지 않는다
    for (let i = 0; i < 4; i++) {
      await age();
      await deliver();
    }
    expect(await issued()).toBe(5);
    expect(sent()).toBe(5);
  });

  // ---------- 4. 로그아웃 ----------

  describe('로그아웃 (POST /auth/logout)', () => {
    it('refresh 쿠키 없이 로그아웃해도 그 Access Token의 세션이 끝나고, 진행 중인 이메일 변경 링크가 무효가 된다', async () => {
      const user = await createUser(email('logout-no-cookie'), { password: 'old-password1' });
      const s = await session(user.id);
      const token = await startEmailChange(user.id, s.sessionId, email('logout-no-cookie-new'));

      await logout().set('Authorization', `Bearer ${s.access}`).expect(204);

      await me(s.access).expect(401);
      await refresh(s.refresh).expect(401);
      await request(http).post('/api/v1/auth/change-email/confirm').send({ token }).expect(400);
    });

    it('쿠키가 다른 세션 것이어도(같은 브라우저에서 다시 로그인) 두 세션을 모두 끝낸다', async () => {
      const user = await createUser(email('logout-two-tabs'));
      const tabA = await session(user.id);
      const tabB = await session(user.id); // 쿠키는 나중에 로그인한 세션으로 바뀌어 있다
      await logout()
        .set('Authorization', `Bearer ${tabA.access}`)
        .set('Cookie', `refresh_token=${tabB.refresh}`)
        .expect(204);
      for (const s of [tabA, tabB]) {
        await me(s.access).expect(401);
        await refresh(s.refresh).expect(401);
      }
    });

    /** 응답이 refresh 쿠키를 지우는지 (Set-Cookie: refresh_token=; ...) */
    const clearsRefresh = (res: request.Response) =>
      ((res.headers['set-cookie'] as unknown as string[] | undefined) ?? []).some((c) =>
        c.startsWith('refresh_token=;'),
      );

    it('이 탭의 세션이 다른 곳에서 끊겨 Access Token이 무효여도 204이고, 같은 브라우저 쿠키의 세션을 끝내고 쿠키를 지운다', async () => {
      const user = await createUser(email('logout-revoked-tab'));
      const tabA = await session(user.id);
      const tabB = await session(user.id); // 같은 브라우저에서 다시 로그인 → 쿠키는 tabB 세션
      await tokens.revokeSessions(user.id, { familyId: tabA.sessionId }); // 다른 기기에서 tabA를 로그아웃시킴
      await me(tabA.access).expect(401);

      const res = await logout()
        .set('Authorization', `Bearer ${tabA.access}`)
        .set('Cookie', `refresh_token=${tabB.refresh}`)
        .expect(204);
      expect(clearsRefresh(res)).toBe(true);
      await refresh(tabB.refresh).expect(401); // 쿠키의 세션이 끝났다
      await me(tabB.access).expect(401);
    });

    it('만료된 Access Token으로 로그아웃해도 204이고 쿠키의 세션을 끝낸다', async () => {
      const user = await createUser(email('logout-expired'));
      const s = await session(user.id);
      const expired = await app
        .get(JwtService)
        .signAsync(
          { sub: user.publicId, ver: user.tokenVersion, sid: s.sessionId },
          { expiresIn: -60 },
        );
      await me(expired).expect(401);
      const res = await logout()
        .set('Authorization', `Bearer ${expired}`)
        .set('Cookie', `refresh_token=${s.refresh}`)
        .expect(204);
      expect(clearsRefresh(res)).toBe(true);
      await refresh(s.refresh).expect(401);
      await me(s.access).expect(401);
    });

    it('Authorization 헤더 없이 쿠키만으로 로그아웃해도 204이고, 그 세션과 진행 중인 이메일 변경 링크가 끝난다', async () => {
      const user = await createUser(email('logout-cookie-only'), { password: 'old-password1' });
      const s = await session(user.id);
      const other = await session(user.id); // 쿠키와 관계없는 다른 기기는 그대로
      const token = await startEmailChange(user.id, s.sessionId, email('logout-cookie-only-new'));

      const res = await logout().set('Cookie', `refresh_token=${s.refresh}`).expect(204);
      expect(clearsRefresh(res)).toBe(true);
      await me(s.access).expect(401);
      await refresh(s.refresh).expect(401);
      await me(other.access).expect(200);
      await request(http).post('/api/v1/auth/change-email/confirm').send({ token }).expect(400);
    });

    it('쿠키와 Access Token이 서로 다른 계정이면 두 계정의 세션을 각각 끝낸다', async () => {
      const a = await createUser(email('logout-mixed-a'));
      const b = await createUser(email('logout-mixed-b'));
      const tabA = await session(a.id);
      const cookieB = await session(b.id);
      await logout()
        .set('Authorization', `Bearer ${tabA.access}`)
        .set('Cookie', `refresh_token=${cookieB.refresh}`)
        .expect(204);
      for (const s of [tabA, cookieB]) {
        await me(s.access).expect(401);
        await refresh(s.refresh).expect(401);
      }
    });

    it('쿠키도 헤더도 없거나 무효여도 204로 쿠키를 지운다', async () => {
      const none = await logout().expect(204);
      expect(clearsRefresh(none)).toBe(true);
      await logout()
        .set('Authorization', 'Bearer not-a-jwt')
        .set('Cookie', 'refresh_token=unknown-token')
        .expect(204);
    });
  });

  // ---------- 메일 링크를 두 번 보낸 경우 ----------

  describe('메일 링크를 다시 보낸 경우', () => {
    /** 메일 링크 토큰을 DB에 바로 만든다 (메일 큐·발송 간격을 거치지 않게). 원문을 돌려준다 */
    const mailToken = async (
      userId: bigint,
      purpose: 'VERIFY_EMAIL' | 'RESET_PASSWORD' | 'CHANGE_EMAIL',
      newEmail?: string,
    ) => {
      const raw = `mail-link-${run}-${++seq}`;
      await prisma.emailToken.create({
        data: {
          userId,
          purpose,
          tokenHash: sha256(raw),
          newEmail,
          expiresAt: new Date(Date.now() + 60 * 60 * 1000),
        },
      });
      return raw;
    };
    const verify = (token: string) =>
      request(http).post('/api/v1/auth/verify-email').send({ token });
    const confirm = (token: string) =>
      request(http).post('/api/v1/auth/change-email/confirm').send({ token });
    const reset = (token: string, newPassword: string) =>
      request(http).post('/api/v1/auth/password/reset').send({ token, newPassword });
    const errorOf = (res: request.Response) => (res.body as { error: AppErrorBody }).error;

    it('이메일 인증 링크: 인증을 마친 뒤 같은 링크를 다시 보내도 204 (동시에 두 번 보내도 둘 다 204)', async () => {
      const user = await createUser(email('verify-twice'), { verified: false });
      const token = await mailToken(user.id, 'VERIFY_EMAIL');
      const both = await Promise.all([verify(token), verify(token)]);
      expect(both.map((r) => r.status)).toEqual([204, 204]);
      await verify(token).expect(204); // 나중에 다시 눌러도
      const after = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
      expect(after.emailVerifiedAt).not.toBeNull();
      expect(after.tokenVersion).toBe(user.tokenVersion + 1); // 인증 처리(정리)는 한 번만
    });

    it('이메일 인증 링크: 이미 쓴 링크라도 계정이 미인증이면 400', async () => {
      const user = await createUser(email('verify-used-unverified'), { verified: false });
      const token = await mailToken(user.id, 'VERIFY_EMAIL');
      await prisma.emailToken.updateMany({
        where: { tokenHash: sha256(token) },
        data: { usedAt: new Date() },
      });
      const res = await verify(token).expect(400);
      expect(errorOf(res).code).toBe('INVALID_TOKEN');
    });

    it('이메일 변경 확인 링크: 바뀐 뒤 같은 링크를 다시 보내도 204 (동시에 두 번 보내도 둘 다 204)', async () => {
      const user = await createUser(email('confirm-twice'));
      const newEmail = email('confirm-twice-new');
      const token = await mailToken(user.id, 'CHANGE_EMAIL', newEmail);
      const both = await Promise.all([confirm(token), confirm(token)]);
      expect(both.map((r) => r.status)).toEqual([204, 204]);
      await confirm(token).expect(204);
      const after = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
      expect(after.email).toBe(newEmail);
      expect(after.tokenVersion).toBe(user.tokenVersion + 1); // 변경 처리는 한 번만

      // 다른 정리로 무효가 된 링크(계정 이메일이 그 주소가 아님)는 그대로 400
      const other = await mailToken(user.id, 'CHANGE_EMAIL', email('confirm-twice-other'));
      await prisma.emailToken.updateMany({
        where: { tokenHash: sha256(other) },
        data: { usedAt: new Date() },
      });
      await confirm(other).expect(400);
    });

    it('비밀번호 재설정 링크: 다시 보내면 400이지만 "이미 사용한 링크" 안내로 답한다', async () => {
      const user = await createUser(email('reset-twice'), { password: 'old-password1' });
      const token = await mailToken(user.id, 'RESET_PASSWORD');
      await reset(token, 'new-password1').expect(204);
      const again = await reset(token, 'other-password1').expect(400);
      expect(errorOf(again)).toMatchObject({
        code: 'INVALID_TOKEN',
        message: '이미 쓴 링크예요. 비밀번호를 바꿨다면 새 비밀번호로 로그인해 주세요.',
      });
      const after = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
      expect(after.tokenVersion).toBe(user.tokenVersion + 1); // 두 번째 요청은 아무것도 바꾸지 않았다

      // 없는 링크는 지금 문구 그대로
      const unknown = await reset(`unknown-${run}`, 'other-password1').expect(400);
      expect(errorOf(unknown).message).toBe('링크가 만료됐거나 이미 쓴 링크예요.');

      // 동시에 두 번 보내면 하나만 바뀌고 다른 하나는 같은 안내
      const t2 = await mailToken(user.id, 'RESET_PASSWORD');
      const both = await Promise.all([reset(t2, 'third-password1'), reset(t2, 'third-password1')]);
      expect(both.map((r) => r.status).sort()).toEqual([204, 400]);
      expect(errorOf(both.find((r) => r.status === 400)!).message).toContain('이미 쓴 링크');
    });
  });

  // ---------- 비밀번호 변경을 두 번 보낸 경우 ----------

  describe('비밀번호 변경 버튼을 두 번 누른 경우', () => {
    const changePassword = (access: string) =>
      request(http)
        .patch('/api/v1/me/password')
        .set('Authorization', `Bearer ${access}`)
        .send({ currentPassword: 'old-password1', newPassword: 'new-password1' });
    const codeOf = (res: request.Response) => (res.body as { error?: AppErrorBody }).error?.code;

    it('동시에 두 번 보내면 하나는 200, 다른 하나는 401이 아니라 409 PASSWORD_ALREADY_CHANGED', async () => {
      const user = await createUser(email('change-twice'), { password: 'old-password1' });
      const s = await session(user.id);
      const both = await Promise.all([changePassword(s.access), changePassword(s.access)]);
      expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
      expect(codeOf(both.find((r) => r.status === 409)!)).toBe('PASSWORD_ALREADY_CHANGED');
      const ok = both.find((r) => r.status === 200)!;
      await me((ok.body as { data: { accessToken: string } }).data.accessToken).expect(200);
      await me(s.access).expect(401); // 낡은 토큰은 다른 API에서 그대로 거절된다
    });

    it('첫 요청이 끝난 뒤 같은 토큰으로 다시 보내도 409이고, 다른 기기의 낡은 토큰은 401이다', async () => {
      const user = await createUser(email('change-again'), { password: 'old-password1' });
      const s = await session(user.id);
      const other = await session(user.id);
      await changePassword(s.access).expect(200);
      const again = await changePassword(s.access).expect(409);
      expect(codeOf(again)).toBe('PASSWORD_ALREADY_CHANGED');
      await me(s.access).expect(401);
      // 같은 세션이 바꾼 것이 아니면 지금처럼 401 (로그아웃 대상)
      const otherRes = await changePassword(other.access).expect(401);
      expect(codeOf(otherRes)).toBe('UNAUTHORIZED');
      const after = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
      expect(after.tokenVersion).toBe(user.tokenVersion + 1); // 비밀번호는 한 번만 바뀌었다
    });
  });

  // ---------- 5. 토큰 기록 ----------

  it('탈퇴하면 그 계정의 refresh 토큰 행(로그인 기기 IP·User-Agent)이 남지 않는다', async () => {
    const user = await createUser(email('withdraw-rows'), { password: 'old-password1' });
    const s = await session(user.id);
    await users.withdraw(await authUser(user.id, s.sessionId), {
      currentPassword: 'old-password1',
    });
    expect(await prisma.refreshToken.count({ where: { userId: user.id } })).toBe(0);
    await refresh(s.refresh).expect(401);
  });

  it('오래된 토큰 기록 정리: 만료된 지 90일 지난 행을 지우되 살아 있는 세션의 첫 행은 남긴다', async () => {
    const user = await createUser(email('prune'));
    const now = Date.now();
    const row = (familyId: string, expiresDaysAgo: number, createdDaysAgo: number) => ({
      userId: user.id,
      tokenHash: sha256(`${familyId}:${++seq}`),
      familyId,
      expiresAt: new Date(now - expiresDaysAgo * DAY_MS),
      createdAt: new Date(now - createdDaysAgo * DAY_MS),
      revokedAt: new Date(now - createdDaysAgo * DAY_MS),
      ip: '203.0.113.9',
      userAgent: 'old device',
    });
    // 오래전에 시작해 지금도 쓰는 세션: 첫 행·중간 행은 오래됐고 마지막 행은 살아 있다
    const alive = publicId();
    const first = await prisma.refreshToken.create({ data: row(alive, 100, 114) });
    await prisma.refreshToken.create({ data: row(alive, 95, 109) });
    const current = await prisma.refreshToken.create({
      data: { ...row(alive, -14, 0), revokedAt: null },
    });
    // 오래전에 끝난 세션: 모든 행이 오래됐다
    const ended = publicId();
    await prisma.refreshToken.create({ data: row(ended, 120, 134) });
    await prisma.refreshToken.create({ data: row(ended, 119, 133) });
    // 만료된 지 얼마 안 된 행은 남는다 (새 기기 판단에 쓰는 90일 기록)
    const recent = publicId();
    await prisma.refreshToken.create({ data: row(recent, 30, 44) });
    // 메일 토큰: 만료된 지 8일 → 지움, 1일 → 남김
    const mailToken = (expiresDaysAgo: number) =>
      prisma.emailToken.create({
        data: {
          userId: user.id,
          purpose: 'VERIFY_EMAIL',
          tokenHash: sha256(`mail:${++seq}:${run}`),
          expiresAt: new Date(now - expiresDaysAgo * DAY_MS),
        },
      });
    await mailToken(8);
    const keptMail = await mailToken(1);

    const startedBefore = await tokens.sessionStartedAt(user.id, alive);
    expect(startedBefore).toEqual(first.createdAt);

    await tokens.pruneHistory();
    await auth.pruneEmailTokens();

    const left = await prisma.refreshToken.findMany({
      where: { userId: user.id },
      select: { id: true, familyId: true },
      orderBy: { id: 'asc' },
    });
    expect(left.map((r) => r.familyId)).toEqual([alive, alive, recent]);
    expect([left[0].id, left[1].id]).toEqual([first.id, current.id]); // 중간 행만 지워졌다
    // 세션 시작 시각(최근 로그인 확인에 쓰임)은 그대로다
    expect(await tokens.sessionStartedAt(user.id, alive)).toEqual(startedBefore);
    expect(
      (await prisma.emailToken.findMany({ where: { userId: user.id } })).map((t) => t.id),
    ).toEqual([keptMail.id]);
  });
});
