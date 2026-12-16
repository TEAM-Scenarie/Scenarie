// 계정 보안 기능 e2e 테스트: 로그인된 기기 목록·로그아웃, refresh 회전 유예, 보안 알림 메일,
// 이메일 주소 변경, 로그인 중 구글 계정 연결, 소셜 전용 계정의 비밀번호 설정.
// 실제 앱·DB로 실행하고, 구글 서버와의 통신(fetch)과 메일 발송만 가짜로 바꾼다.
// 실행: npm run test:e2e   (MySQL·Redis 필요)
//
// [분당 5회 제한(STRICT)이 걸린 API]
//   로그인·비밀번호 설정·이메일 변경 요청은 같은 IP에서 API별로 분당 5회까지만 받는다.
//   그래서 HTTP로는 꼭 필요한 경우만 부르고, 나머지 경우는 서비스를 직접 불러 확인한다.
import { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { PrismaClient } from '../src/generated/prisma/client';
import { prismaAdapter } from '../src/core/infra/prisma/prisma.service';
import { Job, Queue } from 'bullmq';
import request from 'supertest';
import type { App } from 'supertest/types';
import { AuthUser } from '../src/core/common/types/auth-user';
import { AppException, ErrorBody as AppErrorBody } from '../src/core/errors';
import { sha256 } from '../src/core/common/utils/crypto';
import { hashPassword, verifyPassword } from '../src/core/common/utils/password';
import { Mail, MailService } from '../src/core/infra/mail/mail.service';
import { PrismaService } from '../src/core/infra/prisma/prisma.service';
import { AuthMailJobData } from '../src/core/infra/queue/queues';
import { AuthService } from '../src/domains/auth/auth.service';
import { OAuthLoginError, OAuthService } from '../src/domains/auth/oauth.service';
import { TokenService } from '../src/domains/auth/token.service';
import { UserService } from '../src/domains/users/user.service';

process.env.GOOGLE_CLIENT_ID = 'test-google';
process.env.GOOGLE_CLIENT_SECRET = 'test-google-secret';
process.env.OAUTH_CALLBACK_BASE_URL = 'http://api.test/api/v1/auth/oauth';
process.env.APP_WEB_URL = 'http://web.test';
process.env.REFRESH_REUSE_GRACE_SECONDS = '10'; // 기본값을 명시 (개발자 .env 값과 관계없이)

const run = Date.now();
const email = (name: string) => `sec-${name}.${run}@example.com`;
let seq = 0;
const publicId = () => `01SEC${String(run).slice(-12)}${String(++seq).padStart(9, '0')}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const UA = {
  chromeWin:
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
  safariIphone:
    'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
};

let googleProfile: unknown;
const mails: Mail[] = [];
// 이 주소로 가는 다음 메일 한 통은 메일 서버 오류로 실패시킨다 (첫 발송 실패 → 워커의 다시 시도 상황 만들기)
const failNextMailTo = new Set<string>();

type Body<T> = { data: T };
type ErrorBody = { error: { code: string } };
interface SessionItem {
  id: string;
  device: string;
  userAgent: string | null;
  ip: string | null;
  createdAt: string;
  lastUsedAt: string;
  current: boolean;
}

describe('계정 보안: 세션·회전 유예·알림·이메일 변경·계정 연결 (e2e)', () => {
  let app: NestExpressApplication;
  let http: App;
  let prisma: PrismaService;
  let auth: AuthService;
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
    users = app.get(UserService);
    oauth = app.get(OAuthService);

    jest.spyOn(MailService.prototype, 'send').mockImplementation((m: Mail) => {
      if (failNextMailTo.delete(m.to)) return Promise.reject(new Error('smtp unavailable'));
      mails.push(m);
      return Promise.resolve();
    });
    jest.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const url = String(input instanceof Request ? input.url : input);
      const json = (body: unknown) => Promise.resolve(new Response(JSON.stringify(body)));
      if (url.includes('oauth2.googleapis.com')) return json({ access_token: 'provider-token' });
      return json(googleProfile);
    });
  });

  afterAll(async () => {
    jest.restoreAllMocks();
    await app?.close(); // 앱 시작에 실패했으면 app이 없다 (원래 오류가 가려지지 않게)
  });

  // ---------- 도우미 ----------

  const createUser = async (
    name: string,
    opts: { password?: string; verified?: boolean; googleSub?: string } = {},
  ) =>
    prisma.user.create({
      data: {
        publicId: publicId(),
        email: email(name),
        name,
        passwordHash: opts.password ? await hashPassword(opts.password) : null,
        emailVerifiedAt: opts.verified === false ? null : new Date(),
        ...(opts.googleSub && {
          authProviders: {
            create: { provider: 'GOOGLE', providerUserId: opts.googleSub, email: email(name) },
          },
        }),
      },
    });

  /** 로그인 API(분당 5회 제한)를 거치지 않고 세션을 만든다. userAgent로 기기를 흉내 낸다 */
  const session = async (userId: bigint, userAgent?: string) => {
    const user = await prisma.user.findUniqueOrThrow({ where: { id: userId } });
    const r = await auth.startSession(user, { userAgent, ip: '203.0.113.10' });
    return { access: r.accessToken, refresh: r.refresh.token, sessionId: r.refresh.familyId };
  };

  /** 서비스를 직접 부를 때 쓰는 로그인 사용자 정보 (가드가 req.user에 넣는 값과 같은 모양) */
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

  const get = (path: string, access: string) =>
    request(http).get(`/api/v1${path}`).set('Authorization', `Bearer ${access}`);
  const del = (path: string, access: string) =>
    request(http).delete(`/api/v1${path}`).set('Authorization', `Bearer ${access}`);
  const refresh = (token: string) =>
    request(http).post('/api/v1/auth/refresh').set('Cookie', `refresh_token=${token}`);
  const refreshCookie = (res: request.Response) =>
    ((res.headers['set-cookie'] as unknown as string[] | undefined) ?? [])
      .find((c) => c.startsWith('refresh_token=') && !c.startsWith('refresh_token=;'))
      ?.split(';')[0]
      .slice('refresh_token='.length);
  const errorCode = (res: request.Response) => (res.body as ErrorBody).error.code;
  /** 서비스를 직접 불렀을 때 던진 AppException의 오류 코드 (성공하면 'OK') */
  const failCode = (p: Promise<unknown>) =>
    p.then(
      () => 'OK',
      (e: AppException) => (e.getResponse() as AppErrorBody).code,
    );

  /** 조건에 맞는 메일이 올 때까지 기다린다 (계정 메일은 큐를 거쳐 워커가 보낸다) */
  const waitForMail = async (pred: (m: Mail) => boolean, timeoutMs = 5000) => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const found = mails.find(pred);
      if (found) return found;
      if (Date.now() > deadline) throw new Error('메일이 오지 않음');
      await sleep(50);
    }
  };
  const noticeTo = (to: string, subject: string) => (m: Mail) =>
    m.to === to && m.subject.includes(subject);
  /** 그 주소로 온 비밀번호 재설정 메일의 링크 토큰 (from: mails의 이 위치부터 온 메일만 본다) */
  const resetMailToken = async (to: string, from = 0) => {
    const mail = await waitForMail(
      (m) => mails.indexOf(m) >= from && m.to === to && m.text.includes('/reset-password'),
    );
    return mail.text.match(/reset-password\?token=([A-Za-z0-9_-]+)/)![1];
  };
  const confirmEmailChange = (token: string) =>
    request(http).post('/api/v1/auth/change-email/confirm').send({ token });
  /** 현재 비밀번호 old-password1 → new-password1 (서비스 직접 호출) */
  const changePassword = (userId: bigint) =>
    users.changePassword(
      userId,
      { currentPassword: 'old-password1', newPassword: 'new-password1' },
      {},
    );
  /** 세션 시작 시각을 과거로 옮긴다 ("최근 로그인"이 아닌 세션 만들기) */
  const ageSession = (sessionId: string, minutes: number) =>
    prisma.refreshToken.updateMany({
      where: { familyId: sessionId },
      data: { createdAt: new Date(Date.now() - minutes * 60 * 1000) },
    });

  // ---------- 1. 로그인된 기기 목록·로그아웃 ----------

  describe('로그인된 기기', () => {
    it('목록은 세션마다 한 줄, 지금 기기가 맨 앞이고 토큰·내부 ID는 내보내지 않는다', async () => {
      const user = await createUser('sessions-list');
      const phone = await session(user.id, UA.safariIphone);
      const pc = await session(user.id, UA.chromeWin);
      await refresh(phone.refresh).set('User-Agent', UA.safariIphone).expect(200); // 회전해도 같은 세션

      const res = await get('/me/sessions', pc.access).expect(200);
      const list = (res.body as Body<SessionItem[]>).data;
      expect(list).toHaveLength(2);
      expect(list[0]).toMatchObject({
        id: pc.sessionId,
        current: true,
        device: 'Chrome · Windows',
      });
      expect(list[1]).toMatchObject({
        id: phone.sessionId,
        current: false,
        device: 'Safari · iOS',
      });
      expect(Object.keys(list[0]).sort()).toEqual(
        ['createdAt', 'current', 'device', 'id', 'ip', 'lastUsedAt', 'userAgent'].sort(),
      );
      expect(JSON.stringify(res.body)).not.toContain(sha256(pc.refresh));
      expect(new Date(list[1].lastUsedAt) >= new Date(list[1].createdAt)).toBe(true);
    });

    it('기기 하나를 로그아웃시키면 그 기기의 Access Token·refresh가 바로 막히고 나머지는 그대로다', async () => {
      const user = await createUser('sessions-revoke');
      const a = await session(user.id, UA.chromeWin);
      const b = await session(user.id, UA.safariIphone);

      await del(`/me/sessions/${b.sessionId}`, a.access).expect(204);
      await get('/me', b.access).expect(401); // Access Token 만료를 기다리지 않는다
      await refresh(b.refresh).expect(401);
      await get('/me', a.access).expect(200);
      // 이미 끝난 세션·형식이 틀린 id
      await del(`/me/sessions/${b.sessionId}`, a.access).expect(404);
      await del('/me/sessions/not-a-session', a.access).expect(400);
    });

    it('남의 세션 id로는 로그아웃시킬 수 없다 (404)', async () => {
      const me = await createUser('sessions-mine');
      const other = await createUser('sessions-other');
      const mine = await session(me.id);
      const theirs = await session(other.id);
      await del(`/me/sessions/${theirs.sessionId}`, mine.access).expect(404);
      await get('/me', theirs.access).expect(200);
    });

    it('지금 기기를 고르면 지금 기기 로그아웃이 되고 refresh 쿠키도 지운다', async () => {
      const user = await createUser('sessions-self');
      const a = await session(user.id);
      const res = await del(`/me/sessions/${a.sessionId}`, a.access).expect(204);
      const cookies = (res.headers['set-cookie'] as unknown as string[]) ?? [];
      expect(cookies.some((c) => c.startsWith('refresh_token=;'))).toBe(true);
      await get('/me', a.access).expect(401);
    });

    it('나머지 모두 로그아웃은 지금 기기만 남긴다', async () => {
      const user = await createUser('sessions-others');
      const keep = await session(user.id, UA.chromeWin);
      const x = await session(user.id, UA.safariIphone);
      const y = await session(user.id);

      const res = await del('/me/sessions', keep.access).expect(200);
      expect((res.body as Body<{ revoked: number }>).data.revoked).toBe(2);
      await get('/me', keep.access).expect(200);
      await refresh(keep.refresh).expect(200);
      for (const s of [x, y]) {
        await get('/me', s.access).expect(401);
        await refresh(s.refresh).expect(401);
      }
      const list = (await get('/me/sessions', keep.access)).body as Body<SessionItem[]>;
      expect(list.data.map((s) => s.id)).toEqual([keep.sessionId]);
    });

    it('로그아웃(POST /auth/logout)한 기기의 Access Token도 바로 막힌다', async () => {
      const user = await createUser('logout-access');
      const s = await session(user.id);
      await request(http)
        .post('/api/v1/auth/logout')
        .set('Authorization', `Bearer ${s.access}`)
        .set('Cookie', `refresh_token=${s.refresh}`)
        .expect(204);
      await get('/me', s.access).expect(401);
    });
  });

  // ---------- 2. refresh 회전 유예 ----------

  describe('refresh 회전 유예', () => {
    it('방금 회전된 토큰이 다시 와도 세션을 끊지 않고 새 토큰을 준다', async () => {
      const user = await createUser('grace-replay');
      const s = await session(user.id);
      const first = await refresh(s.refresh).expect(200);
      const second = await refresh(s.refresh).expect(200); // 다른 탭이 같은 쿠키로 조금 늦게 보냄
      // 두 응답의 토큰 모두 살아 있다 (어느 쪽 쿠키가 브라우저에 남아도 로그아웃되지 않게)
      await refresh(refreshCookie(first)!).expect(200);
      await refresh(refreshCookie(second)!).expect(200);
      const list = (await get('/me/sessions', s.access)).body as Body<SessionItem[]>;
      expect(list.data).toHaveLength(1); // 여전히 한 기기
    });

    it('같은 토큰으로 동시에 여러 번 재발급해도 모두 성공한다', async () => {
      const user = await createUser('grace-concurrent');
      const s = await session(user.id);
      const results = await Promise.all([1, 2, 3].map(() => refresh(s.refresh)));
      expect(results.map((r) => r.status)).toEqual([200, 200, 200]);
      await get('/me', s.access).expect(200);
    });

    it('유예 시간이 지난 뒤에 다시 오면 재사용으로 보고 세션 전체를 끊는다', async () => {
      const user = await createUser('grace-expired');
      const s = await session(user.id);
      const next = refreshCookie(await refresh(s.refresh).expect(200))!;
      await prisma.refreshToken.update({
        where: { tokenHash: sha256(s.refresh) },
        data: { revokedAt: new Date(Date.now() - 60_000) },
      });
      await refresh(s.refresh).expect(401);
      await refresh(next).expect(401); // 같은 세션의 새 토큰까지 폐기
    });

    it('이미 로그아웃된 세션이면 유예 시간 안이어도 거부한다', async () => {
      const user = await createUser('grace-revoked');
      const s = await session(user.id);
      const next = refreshCookie(await refresh(s.refresh).expect(200))!;
      await request(http)
        .post('/api/v1/auth/logout')
        .set('Authorization', `Bearer ${s.access}`)
        .set('Cookie', `refresh_token=${next}`)
        .expect(204);
      await refresh(s.refresh).expect(401);
    });

    // 유예로 한 토큰에서 새 토큰이 둘(c1, g) 나온 뒤의 동작. 브라우저는 쿠키 하나만 남기므로 둘 중 하나만 계속 쓰인다.
    // 정상 회전 때 나머지를 폐기하므로 체인은 하나만 이어지고, 폐기된 쪽이 유예 시간이 지난 뒤 다시 오면 세션 전체가 끊긴다.
    /** 이 세션에서 지금까지 폐기된 토큰의 폐기 시각을 1분 전으로 옮긴다 (유예 시간 10초가 지난 뒤를 흉내 냄) */
    const passGrace = (sessionId: string) =>
      prisma.refreshToken.updateMany({
        where: { familyId: sessionId, revokedAt: { not: null } },
        data: { revokedAt: new Date(Date.now() - 60_000) },
      });
    const aliveTokens = (sessionId: string) =>
      prisma.refreshToken.count({
        where: { familyId: sessionId, revokedAt: null, expiresAt: { gt: new Date() } },
      });

    it('유예로 갈라진 두 토큰 중 하나로 정상 회전하면 다른 하나는 폐기되어 체인이 하나만 이어진다', async () => {
      const user = await createUser('grace-fork');
      const s = await session(user.id);
      const c1 = refreshCookie(await refresh(s.refresh).expect(200))!;
      const g = refreshCookie(await refresh(s.refresh).expect(200))!; // 유예로 하나 더
      expect(g).not.toBe(c1);
      expect(await aliveTokens(s.sessionId)).toBe(2);

      await passGrace(s.sessionId);
      const c2 = refreshCookie(await refresh(c1).expect(200))!; // 정상 회전 → g도 함께 폐기
      expect(await aliveTokens(s.sessionId)).toBe(1);
      const c3 = refreshCookie(await refresh(c2).expect(200))!; // 남은 체인은 그대로 이어진다

      // 갈라졌던 쪽(g)이 유예 시간이 지난 뒤 오면 재사용으로 보고 세션 전체를 끊는다 (남은 체인·Access Token까지)
      await passGrace(s.sessionId);
      await refresh(g).expect(401);
      await refresh(c3).expect(401);
      await get('/me', s.access).expect(401);
    });

    it('폐기된 쪽이 유예 시간 안에 오면 새 토큰을 받지만, 다음 정상 회전에서 다시 하나만 남는다', async () => {
      const user = await createUser('grace-fork-late');
      const s = await session(user.id);
      const c1 = refreshCookie(await refresh(s.refresh).expect(200))!;
      const g = refreshCookie(await refresh(s.refresh).expect(200))!;
      const c2 = refreshCookie(await refresh(c1).expect(200))!; // 정상 회전 → g 폐기 (방금)
      // 탭의 응답 순서가 엇갈린 경우처럼 g가 바로 다시 오면 유예로 처리한다 (세션을 끊지 않음)
      const gg = refreshCookie(await refresh(g).expect(200))!;
      expect(await aliveTokens(s.sessionId)).toBe(2); // c2, gg
      const c3 = refreshCookie(await refresh(c2).expect(200))!; // 정상 회전 → gg 폐기
      expect(await aliveTokens(s.sessionId)).toBe(1);

      await passGrace(s.sessionId);
      await refresh(gg).expect(401);
      await refresh(c3).expect(401); // 세션 전체 폐기
      await get('/me/sessions', s.access).expect(401);
    });
  });

  // ---------- 3. 보안 알림 메일 ----------

  describe('보안 알림 메일', () => {
    it('비밀번호를 바꾸면 계정 주인에게 알림이 간다', async () => {
      const user = await createUser('notice-password', { password: 'old-password1' });
      const s = await session(user.id);
      await request(http)
        .patch('/api/v1/me/password')
        .set('Authorization', `Bearer ${s.access}`)
        .send({ currentPassword: 'old-password1', newPassword: 'new-password1' })
        .expect(200);
      const mail = await waitForMail(noticeTo(user.email, '비밀번호가 변경됐어요'));
      expect(mail.text).not.toMatch(/token=/);
    });

    it('알림을 큐에 넣지 못해도 원래 요청은 성공한다', async () => {
      const user = await createUser('notice-queue-down', { password: 'old-password1' });
      const s = await session(user.id);
      const spy = jest
        .spyOn(Queue.prototype, 'add')
        .mockRejectedValueOnce(new Error('redis unavailable'));
      try {
        const res = await changePassword(user.id);
        expect(res.accessToken).toBeDefined();
      } finally {
        spy.mockRestore();
      }
      const after = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
      expect(await verifyPassword(after.passwordHash, 'new-password1')).toBe(true);
      await get('/me', s.access).expect(401); // 비밀번호 변경의 다른 처리(다른 기기 로그아웃)도 그대로
    });

    it('최근에 쓰지 않던 기기(브라우저·OS)에서 로그인하면 알리고, 쓰던 기기면 알리지 않는다', async () => {
      const user = await createUser('notice-device');
      await session(user.id, UA.chromeWin); // 첫 로그인: 알림 없음
      await session(user.id, UA.chromeWin.replace('130.0.0.0', '131.0.0.0')); // 버전만 바뀜: 알림 없음
      await session(user.id, UA.safariIphone); // 새 기기
      const mail = await waitForMail(noticeTo(user.email, '새 기기에서 로그인'));
      expect(mail.text).toContain('Safari · iOS');
      expect(mail.text).toContain('203.0.113.10');
      await sleep(500);
      expect(mails.filter(noticeTo(user.email, '새 기기에서 로그인'))).toHaveLength(1);
    });

    it('90일 넘게 로그인하지 않은 계정은 예전에 쓰던 기기로 들어와도 새 기기로 알리고, 첫 로그인은 알리지 않는다', async () => {
      const user = await createUser('notice-dormant');
      await session(user.id, UA.chromeWin); // 첫 로그인: 알림 없음
      // 마지막 사용이 100일 전인 계정으로 만든다 (세션 기록·마지막 로그인 시각을 과거로)
      const old = new Date(Date.now() - 100 * 24 * 60 * 60 * 1000);
      await prisma.refreshToken.updateMany({
        where: { userId: user.id },
        data: { createdAt: old },
      });
      await prisma.user.update({ where: { id: user.id }, data: { lastLoginAt: old } });

      await session(user.id, UA.chromeWin);
      const mail = await waitForMail(noticeTo(user.email, '새 기기에서 로그인'));
      expect(mail.text).toContain('Chrome · Windows');

      // 처음 로그인하는 계정은 기기 기록이 없어도 알리지 않는다
      const fresh = await createUser('notice-first-login');
      await session(fresh.id, UA.safariIphone);
      await sleep(500);
      expect(mails.filter(noticeTo(fresh.email, '새 기기에서 로그인'))).toHaveLength(0);
    });

    it('구글 계정 연결을 해제하면 알린다', async () => {
      const user = await createUser('notice-unlink', {
        password: 'old-password1',
        googleSub: `unlink-${run}`,
      });
      const s = await session(user.id);
      await del('/me/providers/google', s.access).expect(204);
      await waitForMail(noticeTo(user.email, '구글 계정 연결이 해제됐어요'));
    });

    it('비밀번호를 바꾼 뒤 지금 기기의 새 세션 발급이 실패해도 변경 알림은 간다', async () => {
      const user = await createUser('notice-session-fail', { password: 'old-password1' });
      const spy = jest
        .spyOn(auth, 'startSession')
        .mockRejectedValueOnce(new AppException('UNAUTHORIZED', 'session failed'));
      try {
        expect(await failCode(changePassword(user.id))).toBe('UNAUTHORIZED');
      } finally {
        spy.mockRestore();
      }
      // 비밀번호는 이미 바뀌었으므로 알림이 가야 한다
      const after = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
      expect(await verifyPassword(after.passwordHash, 'new-password1')).toBe(true);
      await waitForMail(noticeTo(user.email, '비밀번호가 변경됐어요'));
    });
  });

  // ---------- 4. 이메일 주소 변경 ----------

  describe('이메일 주소 변경', () => {
    const confirmToken = async (to: string) => {
      const mail = await waitForMail(
        (m) => m.to === to && m.text.includes('/confirm-email-change'),
      );
      return mail.text.match(/confirm-email-change\?token=([A-Za-z0-9_-]+)/)![1];
    };

    it('새 주소의 링크로 확인하면 바뀌고, 모든 기기 로그아웃 + 이전 주소로 알림이 간다', async () => {
      const user = await createUser('change-email', { password: 'old-password1' });
      const s = await session(user.id);
      const newEmail = email('change-email-new');

      // 비밀번호 계정은 현재 비밀번호가 필요하다
      const noPassword = await request(http)
        .post('/api/v1/me/email')
        .set('Authorization', `Bearer ${s.access}`)
        .send({ newEmail })
        .expect(400);
      expect(errorCode(noPassword)).toBe('INVALID_PASSWORD');

      // 바꾸기 전에 이전 주소로 나간 비밀번호 재설정 링크
      await request(http).post('/api/v1/auth/password/forgot').send({ email: user.email });
      const resetToken = await resetMailToken(user.email);

      await request(http)
        .post('/api/v1/me/email')
        .set('Authorization', `Bearer ${s.access}`)
        .send({ newEmail: `  ${newEmail.toUpperCase()} `, currentPassword: 'old-password1' })
        .expect(204);
      const token = await confirmToken(newEmail);
      // 링크를 누르기 전에는 바뀌지 않는다
      expect((await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).email).toBe(
        user.email,
      );

      await confirmEmailChange(token).expect(204);
      const after = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
      expect(after.email).toBe(newEmail);
      expect(after.emailVerifiedAt).not.toBeNull();
      await get('/me', s.access).expect(401); // 모든 기기 로그아웃
      await refresh(s.refresh).expect(401);
      // 이전 주소로 나간 재설정 링크는 더 이상 쓸 수 없다
      await request(http)
        .post('/api/v1/auth/password/reset')
        .send({ token: resetToken, newPassword: 'other-password1' })
        .expect(400);
      // 같은 링크를 다시 보내면 이미 그 주소이므로 204이고, 다시 처리하지 않는다 (로그아웃·tokenVersion 그대로)
      await confirmEmailChange(token).expect(204);
      expect((await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).tokenVersion).toBe(
        after.tokenVersion,
      );
      // 이전 주소로 알림 (새 주소는 가림)
      const notice = await waitForMail(noticeTo(user.email, '이메일 주소가 변경됐어요'));
      expect(notice.text).not.toContain(newEmail);
      // 새 주소로 로그인된다
      await request(http)
        .post('/api/v1/auth/login')
        .send({ email: newEmail, password: 'old-password1' })
        .expect(200);
      await request(http)
        .post('/api/v1/auth/login')
        .send({ email: user.email, password: 'old-password1' })
        .expect(401);
    });

    it('재설정 요청이 사용자 행을 잠그기 직전에 이메일 변경이 끝나면, 이전 주소로 받은 링크로는 비밀번호가 바뀌지 않는다', async () => {
      const user = await createUser('reset-vs-change', { password: 'old-password1' });
      await request(http).post('/api/v1/auth/password/forgot').send({ email: user.email });
      const resetToken = await resetMailToken(user.email);
      const newEmail = email('reset-vs-change-new');

      // 재설정이 사용자 행을 잠그려는 순간, 그 직전에 이메일 변경 확인(confirmEmailChange)과 같은 변경
      // (주소 변경 + 쓰지 않은 링크 무효화)이 다른 트랜잭션에서 먼저 커밋되게 한다
      // 앱과 다른 DB 클라이언트로 커밋한다 (재설정 트랜잭션이 쥔 앱 쪽 커넥션을 기다리지 않게)
      const other = new PrismaClient({ adapter: prismaAdapter() });
      const spy = jest
        .spyOn(TokenService.prototype, 'lockUser')
        .mockImplementationOnce(async function (this: TokenService, tx, userId) {
          await other.$transaction(async (o) => {
            await o.$queryRaw`SELECT id FROM users WHERE id = ${user.id} FOR UPDATE`;
            await o.user.update({ where: { id: user.id }, data: { email: newEmail } });
            await o.emailToken.updateMany({
              where: { userId: user.id, usedAt: null },
              data: { usedAt: new Date() },
            });
          });
          spy.mockRestore(); // 원래 메서드로 되돌린 뒤 이어서 실제로 잠근다
          return this.lockUser(tx, userId);
        });
      try {
        expect(
          await failCode(auth.resetPassword({ token: resetToken, newPassword: 'other-password1' })),
        ).toBe('INVALID_TOKEN');
      } finally {
        spy.mockRestore();
        await other.$disconnect();
      }
      // 비밀번호는 그대로다
      const after = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
      expect(await verifyPassword(after.passwordHash, 'old-password1')).toBe(true);
    });

    it('요청 단계의 거부: 같은 주소 400, 틀린 비밀번호 400, 이미 쓰는 주소 409, 미인증 계정 403', async () => {
      const user = await createUser('change-reject', { password: 'old-password1' });
      const taken = await createUser('change-taken');
      const me = await authUser(user.id, (await session(user.id)).sessionId);
      const call = (newEmail: string, currentPassword?: string) =>
        users.requestEmailChange(me, { newEmail, currentPassword });

      expect(await failCode(call(user.email, 'old-password1'))).toBe('VALIDATION_FAILED');
      expect(await failCode(call(email('x'), 'wrong-password1'))).toBe('INVALID_PASSWORD');
      expect(await failCode(call(taken.email, 'old-password1'))).toBe('EMAIL_ALREADY_EXISTS');
      const unverified = await createUser('change-unverified', { verified: false });
      expect(
        await failCode(
          users.requestEmailChange(
            await authUser(unverified.id, (await session(unverified.id)).sessionId),
            { newEmail: email('y') },
          ),
        ),
      ).toBe('EMAIL_NOT_VERIFIED');
    });

    it('확인하는 사이 다른 계정이 그 주소로 가입했으면 409이고 바뀌지 않는다', async () => {
      const user = await createUser('change-race', { password: 'old-password1' });
      const target = email('change-race-target');
      await users.requestEmailChange(await authUser(user.id, (await session(user.id)).sessionId), {
        newEmail: target,
        currentPassword: 'old-password1',
      });
      const token = await confirmToken(target);
      await prisma.user.create({ data: { publicId: publicId(), email: target, name: 'late' } });
      const res = await confirmEmailChange(token).expect(409);
      expect(errorCode(res)).toBe('EMAIL_ALREADY_EXISTS');
      expect((await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).email).toBe(
        user.email,
      );
    });

    it('비밀번호 없는 계정은 최근 로그인(10분 안)한 세션에서만 요청할 수 있다', async () => {
      const user = await createUser('change-social', { googleSub: `change-social-${run}` });
      const s = await session(user.id);
      const me = await authUser(user.id, s.sessionId);
      const newEmail = email('change-social-new');

      await ageSession(s.sessionId, 20);
      expect(await failCode(users.requestEmailChange(me, { newEmail }))).toBe(
        'RECENT_LOGIN_REQUIRED',
      );
      await ageSession(s.sessionId, 1);
      await users.requestEmailChange(me, { newEmail });
      await confirmToken(newEmail);
    });

    it('비밀번호 변경·재설정, 다른 기기 로그아웃 뒤에는 그 전에 받은 변경 링크로 바꿀 수 없다', async () => {
      const cases: [string, (userId: bigint, userEmail: string) => Promise<void>][] = [
        [
          'change-pw',
          async (userId) => {
            await changePassword(userId);
          },
        ],
        [
          'reset-pw',
          async (_userId, userEmail) => {
            await auth.forgotPassword(userEmail);
            const token = await resetMailToken(userEmail);
            await request(http)
              .post('/api/v1/auth/password/reset')
              .send({ token, newPassword: 'new-password1' })
              .expect(204);
          },
        ],
        [
          'revoke-others',
          async (userId) => {
            const other = await session(userId, UA.safariIphone);
            await del('/me/sessions', other.access).expect(200);
          },
        ],
      ];
      for (const [name, cleanUp] of cases) {
        const user = await createUser(`change-cancel-${name}`, { password: 'old-password1' });
        const s = await session(user.id);
        const newEmail = email(`change-cancel-${name}-new`);
        await users.requestEmailChange(await authUser(user.id, s.sessionId), {
          newEmail,
          currentPassword: 'old-password1',
        });
        const token = await confirmToken(newEmail);

        await cleanUp(user.id, user.email);

        await confirmEmailChange(token).expect(400);
        expect((await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).email).toBe(
          user.email,
        );
      }
    });

    it('큐에서 기다리던 변경 확인 메일은 요청 뒤 비밀번호가 바뀌었거나 요청한 세션이 끝났으면 보내지 않는다', async () => {
      const user = await createUser('change-queued', { password: 'old-password1' });
      const s = await session(user.id);
      const newEmail = email('change-queued-new');
      // 작업의 세대 번호(seq)는 따로 주지 않으면 지금 계정의 값 = 요청 뒤 취소가 없었던 작업
      const currentSeq = async () =>
        (await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).emailChangeSeq;
      const job = async (ver: number, sid: string) =>
        auth.deliverAccountMail({
          kind: 'CHANGE_EMAIL',
          userId: user.publicId,
          newEmail,
          ver,
          sid,
          seq: await currentSeq(),
        });
      const issued = () =>
        prisma.emailToken.count({ where: { userId: user.id, purpose: 'CHANGE_EMAIL' } });

      // 요청 뒤 tokenVersion이 바뀜 (비밀번호 변경·재설정과 같은 효과)
      await job(user.tokenVersion - 1, s.sessionId);
      // 요청한 세션이 로그아웃됨
      const ended = await session(user.id);
      await del(`/me/sessions/${ended.sessionId}`, s.access).expect(204);
      await job(user.tokenVersion, ended.sessionId);
      // 요청 뒤 세대 번호가 바뀜 (새 요청 또는 취소)
      await auth.deliverAccountMail({
        kind: 'CHANGE_EMAIL',
        userId: user.publicId,
        newEmail,
        ver: user.tokenVersion,
        sid: s.sessionId,
        seq: (await currentSeq()) - 1,
      });
      expect(await issued()).toBe(0);
      expect(mails.some((m) => m.to === newEmail)).toBe(false);

      // 요청 때 상태 그대로면 보낸다
      await job(user.tokenVersion, s.sessionId);
      expect(await issued()).toBe(1);
      await confirmToken(newEmail);
    });

    it('첫 발송이 실패한 뒤 다른 기기를 로그아웃시키면 다시 시도한 작업은 링크를 만들지 않고, 새로 요청하면 다시 동작한다', async () => {
      const user = await createUser('change-retry-cancel', { password: 'old-password1' });
      // 같은 기기 정보로 두 세션을 만든다 (새 기기 알림 메일이 섞이지 않게)
      const a = await session(user.id, UA.chromeWin);
      const b = await session(user.id, UA.chromeWin);
      const newEmail = email('change-retry-cancel-new');
      const unused = () =>
        prisma.emailToken.count({
          where: { userId: user.id, purpose: 'CHANGE_EMAIL', usedAt: null },
        });

      // A에서 요청한 확인 메일 작업을 워커에 넘기지 않고 잡아 둔다 (워커의 첫 시도·다시 시도를 차례로 직접 실행하려고).
      // 다른 작업(보안 알림 등)은 그대로 큐에 넣는다.
      // 아래에서 add.apply(this, args)로 this를 직접 넘겨 호출하므로 메서드를 떼어내도 안전하다
      // eslint-disable-next-line @typescript-eslint/unbound-method
      const add = Queue.prototype.add;
      const captured: AuthMailJobData[] = [];
      const addSpy = jest.spyOn(Queue.prototype, 'add').mockImplementation(function (
        this: Queue,
        ...args: Parameters<Queue['add']>
      ) {
        const data = args[1] as AuthMailJobData;
        if (data.kind === 'CHANGE_EMAIL' && data.newEmail === newEmail) {
          captured.push(data);
          return Promise.resolve({} as Job);
        }
        return add.apply(this, args);
      });
      try {
        await users.requestEmailChange(await authUser(user.id, a.sessionId), {
          newEmail,
          currentPassword: 'old-password1',
        });
      } finally {
        addSpy.mockRestore();
      }
      expect(captured).toHaveLength(1);
      const job = captured[0];

      // 1) 첫 시도: 링크 토큰을 만든 뒤 메일 서버 오류로 실패 (워커는 예외를 보고 다시 시도한다)
      failNextMailTo.add(newEmail);
      await expect(auth.deliverAccountMail(job)).rejects.toThrow('smtp unavailable');
      expect(await unused()).toBe(1);

      // 2) 요청하지 않은 기기 B를 로그아웃시킨다 → 진행 중인 변경 취소
      await del(`/me/sessions/${b.sessionId}`, a.access).expect(204);
      expect(await unused()).toBe(0);

      // 3) 워커의 다시 시도: 요청한 기기 A는 그대로 로그인돼 있지만, 취소된 요청이라 링크를 만들지도 보내지도 않는다
      await auth.deliverAccountMail(job, { retry: true });
      expect(await unused()).toBe(0);
      expect(mails.some((m) => m.to === newEmail)).toBe(false);
      await get('/me', a.access).expect(200); // A는 로그아웃되지 않았다 (tokenVersion을 올리지 않음)

      // 4) 새로 요청하면 확인 메일이 가고 그 링크로 바꿀 수 있다.
      //    그 뒤에 늦게 처리된 이전 요청의 작업은 새 링크를 무효로 하지 않는다
      await users.requestEmailChange(await authUser(user.id, a.sessionId), {
        newEmail,
        currentPassword: 'old-password1',
      });
      const token = await confirmToken(newEmail);
      await auth.deliverAccountMail(job, { retry: true });
      expect(mails.filter((m) => m.to === newEmail)).toHaveLength(1);
      await confirmEmailChange(token).expect(204);
      expect((await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).email).toBe(
        newEmail,
      );
    });

    it('비밀번호 찾기 처리 중에 이메일이 바뀌었으면 이전 주소로 재설정 링크를 만들지 않는다', async () => {
      const user = await createUser('reset-moved', { password: 'old-password1' });
      // 워커가 이전 주소로 사용자를 찾은 직후에 이메일 변경 확인이 끝난 상황
      await prisma.user.update({
        where: { id: user.id },
        data: { email: email('reset-moved-new') },
      });
      const spy = jest
        .spyOn(
          auth as unknown as { findActiveByEmail: (e: string) => Promise<unknown> },
          'findActiveByEmail',
        )
        .mockResolvedValueOnce(user);
      try {
        await auth.deliverAccountMail({ kind: 'RESET_PASSWORD', email: user.email });
      } finally {
        spy.mockRestore();
      }
      expect(
        await prisma.emailToken.count({ where: { userId: user.id, purpose: 'RESET_PASSWORD' } }),
      ).toBe(0);
      expect(mails.some((m) => m.to === user.email && m.text.includes('/reset-password'))).toBe(
        false,
      );
    });
  });

  // ---------- 5. 로그인 중 구글 연결, 비밀번호 설정 ----------

  describe('로그인 중 구글 계정 연결', () => {
    // 연결 시작 API는 IP당 분당 5회 제한이 있어, HTTP로는 콜백까지 이어지는 흐름과 요청 형식만 확인하고
    // 나머지 시작 단계 확인은 서비스를 직접 부른다.
    /** 연결 시작을 서비스로 직접 부른다 (컨트롤러가 넘기는 것과 같은 본인 확인 함수를 넘긴다) */
    const startLink = async (userId: bigint, sessionId: string, currentPassword?: string) => {
      const me = await authUser(userId, sessionId);
      return oauth.startLink(userId, sessionId, 'google', (current) =>
        users.confirmOwner(me, current, currentPassword),
      );
    };

    /** HTTP로 연결을 시작한다. 구글로 보낼 주소와 연결 티켓(state·쿠키)을 돌려준다 */
    const beginLink = async (access: string) => {
      const started = await request(http)
        .post('/api/v1/me/providers/google')
        .set('Authorization', `Bearer ${access}`)
        .send({ currentPassword: 'old-password1' })
        .expect(200);
      const url = new URL((started.body as Body<{ url: string }>).data.url);
      const stateCookie = (started.headers['set-cookie'] as unknown as string[])
        .find((c) => c.startsWith('oauth_state='))!
        .split(';')[0];
      return { url, state: url.searchParams.get('state')!, stateCookie };
    };
    const linkCallback = (state: string, cookie: string) =>
      request(http)
        .get('/api/v1/auth/oauth/google/callback')
        .query({ code: 'c', state })
        .set('Cookie', cookie)
        .expect(302);

    /** 연결 시작 → (구글) → 콜백. 콜백 결과 주소와 응답을 돌려준다 */
    async function linkFlow(access: string, tamper?: (cookie: string) => string) {
      const { url, state, stateCookie } = await beginLink(access);
      expect(url.searchParams.get('prompt')).toBe('select_account');
      const cb = await linkCallback(state, tamper ? tamper(stateCookie) : stateCookie);
      return { redirect: new URL(cb.headers.location), res: cb };
    }

    it('이메일이 다른 구글 계정도 연결되고, 세션은 새로 만들지 않으며 알림이 간다', async () => {
      const user = await createUser('link-ok', { password: 'old-password1' });
      const s = await session(user.id);
      googleProfile = {
        sub: `link-ok-${run}`,
        email: email('link-ok-gmail'),
        email_verified: true,
      };
      const { redirect, res } = await linkFlow(s.access);
      expect(redirect.origin + redirect.pathname).toBe('http://web.test/oauth/callback');
      expect(redirect.searchParams.get('mode')).toBe('link');
      expect(redirect.searchParams.get('linked')).toBe('true');
      const cookies = (res.headers['set-cookie'] as unknown as string[]) ?? [];
      expect(
        cookies.some((c) => c.startsWith('refresh_token=') && !c.startsWith('refresh_token=;')),
      ).toBe(false);

      const providers = (await get('/me/providers', s.access).expect(200)).body as Body<
        { provider: string; email: string }[]
      >;
      expect(providers.data).toEqual([
        expect.objectContaining({ provider: 'google', email: email('link-ok-gmail') }),
      ]);
      await waitForMail(noticeTo(user.email, '구글 계정이 연결됐어요'));

      // 이미 연결돼 있으면 시작 단계에서 409
      expect(await failCode(startLink(user.id, s.sessionId, 'old-password1'))).toBe(
        'PROVIDER_ALREADY_LINKED',
      );
    });

    it('다른 사용자에게 연결된 구글 계정이면 PROVIDER_ALREADY_LINKED', async () => {
      await createUser('link-owner', { googleSub: `link-taken-${run}` });
      const user = await createUser('link-taker', { password: 'old-password1' });
      const s = await session(user.id);
      googleProfile = {
        sub: `link-taken-${run}`,
        email: email('link-owner'),
        email_verified: true,
      };
      const { redirect } = await linkFlow(s.access);
      expect(redirect.searchParams.get('mode')).toBe('link');
      expect(redirect.searchParams.get('error')).toBe('PROVIDER_ALREADY_LINKED');
      expect(await prisma.authProvider.count({ where: { userId: user.id } })).toBe(0);
    });

    it('연결 티켓을 바꾸거나, 시작한 뒤 비밀번호가 바뀌면 연결하지 않는다', async () => {
      const user = await createUser('link-guard', { password: 'old-password1' });
      const s = await session(user.id);
      googleProfile = {
        sub: `link-guard-${run}`,
        email: email('link-guard'),
        email_verified: true,
      };

      const tampered = await linkFlow(s.access, (c) => `${c.slice(0, -2)}xx`);
      expect(tampered.redirect.searchParams.get('error')).toBe('OAUTH_STATE_MISMATCH');

      // 시작 → (그 사이 tokenVersion 증가: 비밀번호 변경·재설정과 같은 효과) → 콜백
      const { state, stateCookie } = await beginLink(s.access);
      await prisma.user.update({
        where: { id: user.id },
        data: { tokenVersion: { increment: 1 } },
      });
      const cb = await linkCallback(state, stateCookie);
      expect(new URL(cb.headers.location).searchParams.get('error')).toBe('OAUTH_STATE_MISMATCH');
      expect(await prisma.authProvider.count({ where: { userId: user.id } })).toBe(0);
    });

    it('이메일 미인증 계정은 연결을 시작할 수 없다 (403)', async () => {
      const user = await createUser('link-unverified', { verified: false });
      const s = await session(user.id);
      expect(await failCode(startLink(user.id, s.sessionId))).toBe('EMAIL_NOT_VERIFIED');
    });

    it('비밀번호 계정은 현재 비밀번호를 확인한 뒤에만 연결을 시작한다', async () => {
      const user = await createUser('link-password', { password: 'old-password1' });
      const s = await session(user.id);
      const res = await request(http)
        .post('/api/v1/me/providers/google')
        .set('Authorization', `Bearer ${s.access}`)
        .expect(400);
      expect(errorCode(res)).toBe('INVALID_PASSWORD');
      expect(res.headers['set-cookie']).toBeUndefined(); // 연결 티켓 쿠키를 굽지 않는다
      expect(await failCode(startLink(user.id, s.sessionId, 'wrong-password1'))).toBe(
        'INVALID_PASSWORD',
      );
      expect(await failCode(startLink(user.id, s.sessionId, 'old-password1'))).toBe('OK');
    });

    it('비밀번호 없는 계정은 최근 로그인(10분 안)한 세션에서만 연결을 시작한다', async () => {
      const user = await createUser('link-no-password');
      const s = await session(user.id);
      await ageSession(s.sessionId, 20);
      expect(await failCode(startLink(user.id, s.sessionId))).toBe('RECENT_LOGIN_REQUIRED');
      await ageSession(s.sessionId, 1);
      expect(await failCode(startLink(user.id, s.sessionId))).toBe('OK');
    });

    it('같은 인증 이메일의 구글 로그인이라도 이미 다른 구글 계정이 연결된 계정에는 자동 연결하지 않는다', async () => {
      const user = await createUser('auto-link-dup', {
        password: 'old-password1',
        googleSub: `auto-link-dup-a-${run}`,
      });
      const code = await oauth
        .login(
          {
            provider: 'GOOGLE',
            providerUserId: `auto-link-dup-b-${run}`,
            email: user.email,
            emailVerified: true,
            name: null,
          },
          {},
        )
        .then(
          () => 'OK',
          (e: OAuthLoginError) => e.code,
        );
      expect(code).toBe('PROVIDER_ALREADY_LINKED');
      const links = await prisma.authProvider.findMany({ where: { userId: user.id } });
      expect(links.map((l) => l.providerUserId)).toEqual([`auto-link-dup-a-${run}`]);
    });
  });

  describe('소셜 전용 계정의 비밀번호 설정', () => {
    const setPassword = (access: string, newPassword: string) =>
      request(http)
        .post('/api/v1/me/password')
        .set('Authorization', `Bearer ${access}`)
        .send({ newPassword });

    it('최근 로그인한 세션에서 설정하면 다른 기기는 로그아웃되고, 그 뒤로는 비밀번호로 로그인된다', async () => {
      const user = await createUser('setpw', { googleSub: `setpw-${run}` });
      const other = await session(user.id, UA.safariIphone);
      const s = await session(user.id);

      const res = await setPassword(s.access, 'candle-sunset-42').expect(200);
      const newAccess = (res.body as Body<{ accessToken: string }>).data.accessToken;
      await get('/me', newAccess).expect(200);
      await get('/me', other.access).expect(401);
      const me = (await get('/me', newAccess)).body as Body<{ hasPassword: boolean }>;
      expect(me.data.hasPassword).toBe(true);
      await waitForMail(noticeTo(user.email, '비밀번호가 설정됐어요'));

      // 이미 비밀번호가 있으면 409
      const again = await setPassword(newAccess, 'candle-sunset-43').expect(409);
      expect(errorCode(again)).toBe('PASSWORD_ALREADY_SET');
      // 이제 구글 연결을 해제할 수 있다 (비밀번호가 로그인 수단으로 남음)
      await del('/me/providers/google', newAccess).expect(204);
    });

    it('로그인한 지 오래된 세션이면 403 RECENT_LOGIN_REQUIRED', async () => {
      const user = await createUser('setpw-old', { googleSub: `setpw-old-${run}` });
      const s = await session(user.id);
      await ageSession(s.sessionId, 20);
      const res = await setPassword(s.access, 'candle-sunset-42').expect(403);
      expect(errorCode(res)).toBe('RECENT_LOGIN_REQUIRED');
      expect(
        (await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).passwordHash,
      ).toBeNull();
    });

    it('이메일 미인증 계정은 설정할 수 없다', async () => {
      const user = await createUser('setpw-unverified', {
        verified: false,
        googleSub: `setpw-unverified-${run}`,
      });
      const s = await session(user.id);
      expect(
        await failCode(
          users.setPassword(
            await authUser(user.id, s.sessionId),
            { newPassword: 'candle-sunset-42' },
            {},
          ),
        ),
      ).toBe('EMAIL_NOT_VERIFIED');
    });
  });

  // ---------- 6. 비밀번호 변경·설정 뒤의 재설정 링크 ----------

  describe('비밀번호 변경·설정 뒤의 재설정 링크', () => {
    /**
     * 비밀번호 찾기 메일을 받아 링크의 token을 꺼낸다. 이 함수를 부른 뒤에 도착한 메일만 본다
     * (같은 주소로 앞서 받은 재설정 메일과 섞이지 않게). HTTP 분당 5회 제한을 피해 서비스를 직접 부른다.
     */
    const resetTokenFor = async (to: string) => {
      const start = mails.length;
      await auth.forgotPassword(to);
      return resetMailToken(to, start);
    };
    const resetWith = (token: string, newPassword: string) =>
      request(http).post('/api/v1/auth/password/reset').send({ token, newPassword });
    const login = (userEmail: string, password: string) =>
      request(http).post('/api/v1/auth/login').send({ email: userEmail, password });

    it('비밀번호를 바꾸면 그 전에 받은 재설정 링크는 이미 쓴 링크와 같이 거절되고, 바꾼 비밀번호가 그대로 동작한다', async () => {
      const user = await createUser('reset-after-change', { password: 'old-password1' });
      const before = await resetTokenFor(user.email);

      await changePassword(user.id);

      // 변경 전에 받은 링크로는 비밀번호를 다시 정할 수 없다 (이미 쓴·만료된 링크와 같은 응답)
      const res = await resetWith(before, 'other-password1').expect(400);
      expect(errorCode(res)).toBe('INVALID_TOKEN');
      await login(user.email, 'new-password1').expect(200);
      const after = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
      expect(await verifyPassword(after.passwordHash, 'other-password1')).toBe(false);

      // 변경 뒤에 새로 받은 링크는 정상 동작한다 (비밀번호 찾기 자체는 막히지 않는다)
      const fresh = await resetTokenFor(user.email);
      await resetWith(fresh, 'third-password1').expect(204);
      const reset = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
      expect(await verifyPassword(reset.passwordHash, 'third-password1')).toBe(true);
    });

    it('소셜 전용 계정이 비밀번호를 처음 정하면 그 전에 받은 재설정 링크는 거절되고, 정한 비밀번호가 그대로 동작한다', async () => {
      const user = await createUser('reset-after-set', { googleSub: `reset-after-set-${run}` });
      const before = await resetTokenFor(user.email);
      const s = await session(user.id); // 방금 로그인한 세션 (비밀번호 설정의 본인 확인)

      await users.setPassword(
        await authUser(user.id, s.sessionId),
        { newPassword: 'candle-sunset-42' },
        {},
      );

      const res = await resetWith(before, 'other-password1').expect(400);
      expect(errorCode(res)).toBe('INVALID_TOKEN');
      await login(user.email, 'candle-sunset-42').expect(200);
    });

    it('비밀번호를 바꿔도 이메일 인증 링크는 남는다 (인증은 로그인 수단을 만들거나 바꾸지 않으므로)', async () => {
      const user = await createUser('verify-after-change', { password: 'old-password1' });
      // 인증 링크가 살아 있는 상태를 직접 만든다 (인증된 계정에는 인증 메일을 보내지 않으므로)
      await prisma.emailToken.create({
        data: {
          userId: user.id,
          purpose: 'VERIFY_EMAIL',
          tokenHash: sha256(`verify-after-change-${run}`),
          expiresAt: new Date(Date.now() + 60_000),
        },
      });

      await changePassword(user.id);

      const left = await prisma.emailToken.findMany({
        where: { userId: user.id, usedAt: null },
        select: { purpose: true },
      });
      expect(left.map((t) => t.purpose)).toEqual(['VERIFY_EMAIL']);
    });
  });

  // ---------- 여러 사용자의 세션 변경이 동시에 몰릴 때 ----------
  // 세션 ID(family_id)는 만든 시각 순서라, 비슷한 때 만든 다른 사용자들의 세션은 refresh_tokens 인덱스에서 서로 붙어 있다.
  // 재발급(회전)·로그아웃·로그인이 서로 다른 사용자에게서 동시에 일어나도, 남의 세션 때문에 실패(교착 → 500)하면 안 된다.
  // (교착은 인덱스에서 붙어 있는 키와 실행 순서가 맞아야 생겨서 이 테스트로 매번 재현되지는 않는다. 세션 트랜잭션을
  //  READ COMMITTED로 여는 이유는 token.service.ts SESSION_TX_OPTIONS 주석에 있고, 이 테스트는 동시 부하에서 실패가 없는지 확인한다)
  describe('여러 사용자의 세션 변경이 동시에 몰릴 때', () => {
    it('다른 사용자들의 재발급·로그아웃·로그인이 겹쳐도 모두 성공한다', async () => {
      const tokens = app.get(TokenService);
      const users = await Promise.all(
        Array.from({ length: 20 }, (_, i) => createUser(`burst-${i}`)),
      );
      // 사용자마다 세션 둘: 하나는 계속 재발급하고, 하나는 로그아웃한 뒤 새로 로그인한다
      const state = await Promise.all(
        users.map(async (u) => ({ user: u, keep: await session(u.id), drop: await session(u.id) })),
      );
      const failures: string[] = [];
      for (let round = 0; round < 5; round++) {
        await Promise.all(
          state
            .flatMap((st) => [
              tokens
                .rotate(st.keep.refresh, { userAgent: 'burst', ip: '203.0.113.20' })
                .then((r) => {
                  st.keep.refresh = r.refresh.token;
                }),
              tokens
                .revokeSessions(st.user.id, { familyId: st.drop.sessionId })
                .then(() => session(st.user.id))
                .then((next) => {
                  st.drop = next;
                }),
            ])
            .map((p) => p.catch((e: unknown) => void failures.push(String(e).slice(0, 200)))),
        );
      }
      expect(failures).toEqual([]);
    });
  });

  describe('로그인 5번 실패 잠김', () => {
    // 로그인 API는 IP당 분당 5회 제한이 따로 있어 서비스를 직접 부른다 (같은 (이메일, IP) 쌍의 실패 횟수 규칙만 본다)
    const tryLogin = (mail: string, password: string, ip: string) =>
      auth.login({ email: mail, password }, { ip, userAgent: 'jest' });

    it('5번째 실패에서 잠기고 재설정 메일이 한 번만 가며, 6번째도 잠겨 있고, 재설정하면 풀린다', async () => {
      const user = await createUser('lock5', { password: 'right-password1' });
      const ip = '198.51.100.7';
      for (let i = 0; i < 4; i++)
        expect(await failCode(tryLogin(user.email, 'wrong-password', ip))).toBe(
          'INVALID_CREDENTIALS',
        );
      const start = mails.length;
      expect(await failCode(tryLogin(user.email, 'wrong-password', ip))).toBe('TOO_MANY_REQUESTS');
      const token = await resetMailToken(user.email, start);
      const sent = mails.slice(start).filter((m) => m.to === user.email);
      expect(sent).toHaveLength(1);
      expect(sent[0].text).toContain('5번 실패해서 잠겼어요');
      // 6번째: 맞는 비밀번호도 잠겨 있고, 메일은 더 가지 않는다
      expect(await failCode(tryLogin(user.email, 'right-password1', ip))).toBe('TOO_MANY_REQUESTS');
      await sleep(300);
      expect(mails.slice(start).filter((m) => m.to === user.email)).toHaveLength(1);
      // 재설정하면 바로 풀린다
      await request(http)
        .post('/api/v1/auth/password/reset')
        .send({ token, newPassword: 'brand-new-pass1' })
        .expect(204);
      expect(await failCode(tryLogin(user.email, 'brand-new-pass1', ip))).toBe('OK');
    });

    it('가입하지 않은 이메일도 같은 문구로 잠기지만 메일은 가지 않는다', async () => {
      const ghost = email('lock5-ghost');
      const ip = '198.51.100.8';
      const start = mails.length;
      const msgs: string[] = [];
      for (let i = 0; i < 5; i++)
        await tryLogin(ghost, 'whatever-pass', ip).catch((e: AppException) =>
          msgs.push((e.getResponse() as AppErrorBody).message),
        );
      expect(msgs[4]).toContain('5번 실패해서 잠겼어요');
      await sleep(300);
      expect(mails.slice(start).filter((m) => m.to === ghost)).toHaveLength(0);
    });
  });
});
