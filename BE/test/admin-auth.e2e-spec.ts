// 로컬 관리자 서버 e2e: 관리자 계정 로그인 (첫 관리자 만들기, 이메일·비밀번호 → 2단계 인증 코드, 2단계 인증 필수,
// 틀린 시도 제한·잠금, 세션 수명, 역할별 403, 감사 기록, x-requested-with, 예전 x-admin-token 거절, 계정 관리).
// 실행: npm run test:e2e   (MySQL 필요). 관리자 e2e 파일끼리는 차례로 돈다 (test/admin-login.ts adminLock)
import { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types';
import { PrismaService } from '../src/core/infra/prisma/prisma.service';
import { base32Decode, totpAt } from '../src/admin/totp';
import {
  adminLock,
  as,
  createAdmin,
  freshCode,
  LOCK_WAIT_MS,
  login,
  sessionCookie,
  TestAdmin,
  XRW,
} from './admin-login';

const BOOT_TOKEN = 'e2e-admin-bootstrap-token-0123456789abcdef';
process.env.ADMIN_TOKEN = BOOT_TOKEN;

type Err = { error: { code: string; message: string } };
type Data<T> = { data: T; meta?: { total: number } };
type Me = {
  id: string;
  username: string;
  email: string | null;
  role: string;
  totpEnabled: boolean;
  mustChangePassword: boolean;
};
type AuditRow = {
  action: string;
  admin: { username: string } | null;
  targetId: string | null;
  summary: unknown;
};

const run = String(Date.now()).slice(-10);
const pid = (tag: string) => `01AUT${tag}${run}`.padEnd(26, '0');

describe('로컬 관리자 서버: 관리자 계정 로그인 (e2e)', () => {
  let app: NestExpressApplication;
  let http: App;
  let prisma: PrismaService;
  let unlock: () => Promise<void>;
  const ownerEmail = `owner.${run}@example.invalid`; // 연락용 (선택)
  const ownerName = `owner.${run}`; // 로그인 아이디
  const ownerPassword = 'owner-password-e2e-1';
  let ownerSecret: Buffer;
  let owner: ReturnType<typeof as>;
  let ownerCookie: string;

  beforeAll(async () => {
    unlock = await adminLock();
    const { AdminModule, setupAdminApp } = await import('../src/admin/admin.module');
    const moduleRef = await Test.createTestingModule({ imports: [AdminModule] }).compile();
    app = moduleRef.createNestApplication<NestExpressApplication>();
    setupAdminApp(app);
    await app.init();
    http = app.getHttpServer();
    prisma = app.get(PrismaService);
    // 첫 관리자 만들기는 0명일 때만 된다. 잠금을 쥐고 있어 다른 관리자 e2e 파일은 지금 돌지 않는다
    // 감사·조회 기록이 관리자 행을 가리켜(ON DELETE RESTRICT) 기록부터 비운다. 앱 코드에는 이 표들을 지우는 길이 없다 (테스트 DB만)
    await prisma.adminAccessLog.deleteMany({});
    await prisma.adminAuditLog.deleteMany({});
    // 다른 파일(admin-ops)이 남긴 사이트 공지도 관리자 행을 가리킨다 (ON DELETE RESTRICT). 그림·다시 보지 않기는 CASCADE
    await prisma.siteNotice.deleteMany({});
    await prisma.adminUser.deleteMany({});
  }, LOCK_WAIT_MS);

  afterAll(async () => {
    await app?.close();
    await unlock?.();
  });

  const err = (res: request.Response) => (res.body as Err).error;
  /** 로그인 전 API (x-requested-with만 붙인 POST) */
  const pub = (path: string, body: object) => request(http).post(path).set(XRW).send(body);

  it('관리자가 0명이면 첫 관리자 만들기: x-requested-with·ADMIN_TOKEN이 맞아야 하고, 만든 뒤에는 닫힌다', async () => {
    const state = await request(http).get('/api/auth/bootstrap').expect(200);
    expect((state.body as Data<{ needed: boolean; tokenConfigured: boolean }>).data).toEqual({
      needed: true,
      tokenConfigured: true,
    });
    const body = {
      token: BOOT_TOKEN,
      username: ownerName.toUpperCase(), // 대소문자를 섞어 보내도 소문자로 저장된다
      email: ownerEmail.toUpperCase(),
      name: '대표 관리자',
      password: ownerPassword,
    };
    // x-requested-with가 없으면 403 (다른 사이트가 보낸 요청 막기)
    await request(http).post('/api/auth/bootstrap').send(body).expect(403);
    const bad = await pub('/api/auth/bootstrap', { ...body, token: 'x'.repeat(40) }).expect(401);
    expect(err(bad).code).toBe('INVALID_CREDENTIALS');
    // 짧은 비밀번호(12자 미만)는 400
    await pub('/api/auth/bootstrap', { ...body, password: 'short-pass1' }).expect(400);

    const ok = await pub('/api/auth/bootstrap', body).expect(200);
    const me = (ok.body as Data<{ admin: Me }>).data.admin;
    expect(me).toMatchObject({
      username: ownerName,
      email: ownerEmail,
      role: 'OWNER',
      totpEnabled: false,
    });
    // 아이디 형식이 틀리면 400 (공백·한글·너무 짧음)
    await pub('/api/auth/bootstrap', { ...body, username: 'ab' }).expect(400);
    ownerCookie = sessionCookie(ok);
    expect(ok.headers['set-cookie']?.[0]).toMatch(/HttpOnly/i);
    expect(ok.headers['set-cookie']?.[0]).toMatch(/SameSite=Strict/i);
    owner = as(http, ownerCookie);

    // 한 명이라도 생기면 닫힌다
    await pub('/api/auth/bootstrap', { ...body, username: `b.${ownerName}` }).expect(403);
    const after = await request(http).get('/api/auth/bootstrap').expect(200);
    expect((after.body as Data<{ needed: boolean }>).data.needed).toBe(false);
  });

  it('2단계 인증 전에는 등록 화면 API만: 다른 API는 403 TOTP_SETUP_REQUIRED. 첫 코드를 맞히면 켜진다', async () => {
    const blocked = await owner('get', '/api/overview').expect(403);
    expect(err(blocked).code).toBe('TOTP_SETUP_REQUIRED');
    await owner('get', '/api/auth/me').expect(200);

    const setup = await owner('get', '/api/auth/totp/setup').expect(200);
    const s = (setup.body as Data<{ secret: string; uri: string }>).data;
    expect(s.uri).toMatch(/^otpauth:\/\/totp\//);
    // 다시 열어도 같은 비밀값 (앱에 먼저 넣은 값과 어긋나지 않게)
    const again = await owner('get', '/api/auth/totp/setup').expect(200);
    expect((again.body as Data<{ secret: string }>).data.secret).toBe(s.secret);
    // DB에는 암호화해 둔다
    const row = await prisma.adminUser.findUniqueOrThrow({ where: { username: ownerName } });
    expect(row.totpSecret).not.toContain(s.secret);

    ownerSecret = base32Decode(s.secret);
    await owner('post', '/api/auth/totp/enable').send({ code: '000000' }).expect(400);
    const on = await owner('post', '/api/auth/totp/enable')
      .send({ code: totpAt(ownerSecret, Date.now()) })
      .expect(200);
    expect((on.body as Data<Me>).data.totpEnabled).toBe(true);
    await owner('get', '/api/overview').expect(200);
    await owner('get', '/api/auth/totp/setup').expect(409);
  });

  it('로그인: 비밀번호 → challenge → 코드. 틀린 코드·같은 코드 두 번은 401', async () => {
    const t: TestAdmin = {
      publicId: (await prisma.adminUser.findUniqueOrThrow({ where: { username: ownerName } }))
        .publicId,
      username: ownerName,
      password: ownerPassword,
      secret: ownerSecret,
    };

    const wrongPw = await pub('/api/auth/login', {
      username: ownerName,
      password: 'nope-nope-nope',
    }).expect(401);
    expect(err(wrongPw).code).toBe('INVALID_CREDENTIALS');

    const step1 = await pub('/api/auth/login', {
      username: ownerName,
      password: ownerPassword,
    }).expect(200);
    const c = (step1.body as Data<{ needTotp: boolean; challenge: string }>).data;
    expect(c.needTotp).toBe(true);
    expect(step1.headers['set-cookie']).toBeUndefined(); // 코드 전에는 세션이 없다
    await pub('/api/auth/totp', { challenge: c.challenge, code: '000000' }).expect(401);
    const code = await freshCode(prisma, t);
    const ok = await pub('/api/auth/totp', { challenge: c.challenge, code }).expect(200);
    const cookie = sessionCookie(ok);
    await as(http, cookie)('get', '/api/overview').expect(200);

    // 같은 코드로 다시 (새 challenge) → 401 (엿본 코드 재사용 막기)
    const step2 = await pub('/api/auth/login', {
      username: ownerName,
      password: ownerPassword,
    }).expect(200);
    const c2 = (step2.body as Data<{ challenge: string }>).data;
    await pub('/api/auth/totp', { challenge: c2.challenge, code }).expect(401);

    // 로그아웃: x-requested-with 없이는 403, 있으면 세션이 끊겨 같은 쿠키는 401
    await request(http).post('/api/auth/logout').set('Cookie', cookie).expect(403);
    await as(http, cookie)('post', '/api/auth/logout').expect(200);
    await as(http, cookie)('get', '/api/overview').expect(401);
    // 실패·성공이 감사 기록에 남는다 (비밀번호·코드는 남지 않는다)
    await prisma.adminAuditLog
      .count({ where: { action: 'auth.login.fail' } })
      .then((n) => expect(n).toBeGreaterThanOrEqual(3));
  });

  it('코드를 5번 틀리면 그 challenge는 끝나고, 비밀번호·코드를 합쳐 10번 틀리면 계정이 15분 잠긴다', async () => {
    const a = await createAdmin(prisma, 'SUPPORT', { tag: 'lock' });
    const first = await pub('/api/auth/login', {
      username: a.username,
      password: a.password,
    }).expect(200);
    const ch = (first.body as Data<{ challenge: string }>).data.challenge;
    for (let i = 0; i < 5; i++) {
      await pub('/api/auth/totp', { challenge: ch, code: '000000' }).expect(401);
    }
    const gone = await pub('/api/auth/totp', {
      challenge: ch,
      code: await freshCode(prisma, a),
    }).expect(401);
    expect(err(gone).message).toMatch(/다시/);

    // 비밀번호 5번 더 틀림 → 합쳐서 10번 → 잠김
    for (let i = 0; i < 5; i++) {
      await pub('/api/auth/login', { username: a.username, password: 'wrong-password-x' }).expect(
        401,
      );
    }
    const row = await prisma.adminUser.findUniqueOrThrow({ where: { username: a.username } });
    expect(row.lockedUntil!.getTime()).toBeGreaterThan(Date.now() + 14 * 60 * 1000);
    const locked = await pub('/api/auth/login', {
      username: a.username,
      password: a.password,
    }).expect(429);
    expect(err(locked).message).toMatch(/분 뒤에 다시 해 주세요/);
    expect(
      await prisma.adminAuditLog.count({ where: { action: 'auth.lock', targetId: a.publicId } }),
    ).toBe(1);

    // OWNER가 풀면(enable) 다시 들어올 수 있다
    await owner('post', `/api/admins/${a.publicId}/enable`).expect(200);
  });

  it('세션은 1시간 동안 요청이 없거나 12시간이 지나면 끝난다', async () => {
    const a = await createAdmin(prisma, 'SUPPORT', { tag: 'idle' });
    const cookie = await login(http, prisma, a);
    const api = as(http, cookie);
    await api('get', '/api/overview').expect(200);
    const admin = await prisma.adminUser.findUniqueOrThrow({ where: { username: a.username } });
    await prisma.adminSession.updateMany({
      where: { adminId: admin.id },
      data: { lastSeenAt: new Date(Date.now() - 61 * 60 * 1000) },
    });
    await api('get', '/api/overview').expect(401);

    const cookie2 = await login(http, prisma, a);
    await prisma.adminSession.updateMany({
      where: {
        adminId: admin.id,
        revokedAt: null,
        expiresAt: { gt: new Date() },
        lastSeenAt: { gt: new Date(Date.now() - 60_000) },
      },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    await as(http, cookie2)('get', '/api/overview').expect(401);
  });

  it('역할: 표에 없는 API는 403 FORBIDDEN (해요체), 있는 API는 통과', async () => {
    const roles = {
      SUPPORT: as(http, await login(http, prisma, await createAdmin(prisma, 'SUPPORT'))),
      FINANCE: as(http, await login(http, prisma, await createAdmin(prisma, 'FINANCE'))),
      OPS: as(http, await login(http, prisma, await createAdmin(prisma, 'OPS'))),
    };
    const nobody = pid('U');
    const cases: [keyof typeof roles, 'get' | 'post' | 'put', string, number][] = [
      ['SUPPORT', 'get', '/api/users', 200],
      ['SUPPORT', 'get', '/api/codes', 200],
      ['SUPPORT', 'get', '/api/errors', 200],
      ['SUPPORT', 'post', `/api/users/${nobody}/sessions/revoke`, 404], // 권한은 통과, 없는 사용자
      ['SUPPORT', 'post', `/api/users/${nobody}/unsuspend`, 403],
      ['SUPPORT', 'get', '/api/plans', 403],
      ['SUPPORT', 'get', '/api/admins', 403],
      ['SUPPORT', 'get', '/api/audit', 403],
      ['FINANCE', 'get', '/api/plans', 200],
      ['FINANCE', 'get', '/api/workspaces', 200],
      ['FINANCE', 'get', '/api/users', 200], // 요금제·청구서가 계정 단위라 사용자 상세를 본다
      ['FINANCE', 'get', '/api/codes', 403],
      ['FINANCE', 'post', '/api/codes', 403], // 코드 만들기는 운영
      ['FINANCE', 'get', '/api/audit', 403],
      ['OPS', 'get', '/api/codes', 200],
      ['OPS', 'put', '/api/plans/price', 403], // 월 가격은 재무
      ['OPS', 'get', '/api/admins', 403],
      ['OPS', 'get', '/api/audit', 403],
    ];
    for (const [role, method, path, status] of cases) {
      const res = await roles[role](method, path).send(method === 'get' ? undefined : {});
      expect({ role, path, status: res.status }).toEqual({ role, path, status });
      if (status === 403) {
        expect(err(res)).toMatchObject({ code: 'FORBIDDEN' });
        expect(err(res).message).toMatch(/권한이 없어요/);
      }
    }
  });

  it('관리자 계정 관리 (OWNER): 임시 비밀번호로 만들면 비밀번호부터 바꾸고 2단계 인증을 등록해야 쓸 수 있다', async () => {
    const username = `new-ops.${run}`; // 이메일 없이 아이디만으로 만든다 (이메일은 선택)
    const made = await owner('post', '/api/admins')
      .send({ username, name: '새 운영자', role: 'OPS' })
      .expect(201);
    const { admin, tempPassword } = (made.body as Data<{ admin: Me; tempPassword: string }>).data;
    expect(tempPassword).toHaveLength(16);
    await owner('post', '/api/admins').send({ username, name: '중복', role: 'OPS' }).expect(409);

    const first = await pub('/api/auth/login', { username, password: tempPassword }).expect(200);
    expect((first.body as Data<{ needTotp: boolean; admin: Me }>).data).toMatchObject({
      needTotp: false,
      admin: { mustChangePassword: true, totpEnabled: false },
    });
    const me = as(http, sessionCookie(first));
    expect(err(await me('get', '/api/users').expect(403)).code).toBe('PASSWORD_CHANGE_REQUIRED');
    await me('post', '/api/auth/password')
      .send({ currentPassword: 'wrong', newPassword: 'new-ops-password-1' })
      .expect(400);
    await me('post', '/api/auth/password')
      .send({ currentPassword: tempPassword, newPassword: 'new-ops-password-1' })
      .expect(200);
    expect(err(await me('get', '/api/users').expect(403)).code).toBe('TOTP_SETUP_REQUIRED');
    const s = (await me('get', '/api/auth/totp/setup').expect(200)).body as Data<{
      secret: string;
    }>;
    await me('post', '/api/auth/totp/enable')
      .send({ code: totpAt(base32Decode(s.data.secret), Date.now()) })
      .expect(200);
    await me('get', '/api/users').expect(200);

    // 역할 바꾸기 → 바로 적용 (SUPPORT는 요금제를 못 본다)
    await owner('patch', `/api/admins/${admin.id}`).send({ role: 'SUPPORT' }).expect(200);
    await me('get', '/api/workspaces').expect(200);
    await me('get', '/api/codes').expect(200);
    await me('put', '/api/plans/price').send({}).expect(403);
    // 2단계 인증 초기화 → 세션이 끊긴다
    await owner('post', `/api/admins/${admin.id}/totp/reset`).expect(200);
    await me('get', '/api/users').expect(401);
    // 막기 → 맞는 비밀번호로도 로그인할 수 없다
    await owner('post', `/api/admins/${admin.id}/disable`).expect(200);
    await pub('/api/auth/login', { username, password: 'new-ops-password-1' }).expect(401);

    // 마지막 OWNER 지키기: 나를 막을 수 없고, 혼자 남은 OWNER는 역할을 바꿀 수 없다
    const ownerId = (await prisma.adminUser.findUniqueOrThrow({ where: { username: ownerName } }))
      .publicId;
    await owner('post', `/api/admins/${ownerId}/disable`).expect(403);
    expect(
      err(await owner('patch', `/api/admins/${ownerId}`).send({ role: 'OPS' }).expect(409)).code,
    ).toBe('LAST_OWNER');

    const list = (await owner('get', '/api/admins').expect(200)).body as Data<
      { username: string; disabledAt: string | null }[]
    >;
    expect(list.data.find((a) => a.username === username)?.disabledAt).not.toBeNull();
  });

  it('감사 기록 (OWNER만): 쓰기·로그인이 남고, 요약에 비밀번호·코드·토큰이 없다. 사람·동작·대상으로 거른다', async () => {
    const all = (await owner('get', '/api/audit?size=200').expect(200)).body as Data<AuditRow[]>;
    const actions = new Set(all.data.map((r) => r.action));
    for (const a of [
      'admin.bootstrap',
      'auth.totp.enable',
      'auth.login',
      'auth.login.fail',
      'auth.logout',
      'auth.lock',
      'admin.create',
      'admin.update',
      'admin.totp.reset',
      'admin.disable',
      'admin.enable',
      'auth.password.change',
    ]) {
      expect(actions).toContain(a);
    }
    const text = JSON.stringify(all.data);
    for (const secret of [
      ownerPassword,
      'new-ops-password-1',
      BOOT_TOKEN,
      'wrong-password-x',
      '"tempPassword"',
      'challenge',
    ]) {
      expect(text).not.toContain(secret);
    }

    const ownerId = (await prisma.adminUser.findUniqueOrThrow({ where: { username: ownerName } }))
      .publicId;
    const mine = (await owner('get', `/api/audit?adminId=${ownerId}&action=admin.`).expect(200))
      .body as Data<AuditRow[]>;
    expect(mine.data.length).toBeGreaterThan(0);
    expect(
      mine.data.every((r) => r.action.startsWith('admin.') && r.admin?.username === ownerName),
    ).toBe(true);

    // 운영 쓰기도 남는다 (없는 사용자 세션 끊기는 404라 남지 않으니 실제 사용자로)
    const u = await prisma.user.create({
      data: {
        publicId: pid('V'),
        email: `audit.${run}@example.com`,
        name: '감사',
        emailVerifiedAt: new Date(),
      },
    });
    await owner('post', `/api/users/${u.publicId}/sessions/revoke`).expect(200);
    const byTarget = (await owner('get', `/api/audit?target=${u.publicId}`).expect(200))
      .body as Data<AuditRow[]>;
    expect(byTarget.data).toEqual([
      expect.objectContaining({ action: 'user.sessions.revoke', targetId: u.publicId }),
    ]);
  });

  it('예전 공유 토큰(x-admin-token)은 ADMIN_TOKEN과 같아도 아무 API에도 통하지 않는다', async () => {
    await request(http).get('/api/overview').set('x-admin-token', BOOT_TOKEN).expect(401);
    await request(http).get('/api/admins').set('x-admin-token', BOOT_TOKEN).expect(401);
  });
});
