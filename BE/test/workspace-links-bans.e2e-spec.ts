// 작업실 초대 링크·차단·나가기·배너·알림 단계 e2e 테스트. 실제 앱·DB로 실행한다.
// 실행: npm run test:e2e   (MySQL 필요)
import { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types';
import { hashPassword } from '../src/core/common/utils/password';
import { PrismaService } from '../src/core/infra/prisma/prisma.service';

const run = Date.now();
const PASSWORD = 'candle-sunset-42';
type Body<T> = { data: T; error: { code: string; details: { reason?: string }[] } };
type Link = { id: string; code: string; uses: number; valid: boolean; reason: string | null };
// eslint 규칙(no-unsafe-member-access)을 지키면서 응답 data를 바로 비교하려고 느슨한 모양으로 꺼낸다
const data = (r: { body: unknown }) => (r.body as { data: Record<string, unknown> }).data;

describe('작업실 초대 링크·차단 (e2e)', () => {
  let app: NestExpressApplication;
  let http: App;
  let prisma: PrismaService;
  const token: string[] = [];
  const uid: string[] = [];
  let wid: string;

  const login = async (n: number) => {
    const email = `wlink${n}.${run}@example.com`;
    const publicId = `01WLK${String(run).slice(-12)}00000000${n}`;
    await prisma.user.create({
      data: {
        publicId,
        email,
        name: `링크${n}`,
        passwordHash: await hashPassword(PASSWORD),
        emailVerifiedAt: new Date(),
      },
    });
    const res = await request(http)
      .post('/api/v1/auth/login')
      .send({ email, password: PASSWORD })
      .expect(200);
    uid[n] = publicId;
    token[n] = (res.body as Body<{ accessToken: string }>).data.accessToken;
  };

  const call = (
    method: 'get' | 'post' | 'put' | 'delete',
    n: number | null,
    path: string,
    body?: object,
  ) => {
    let req = request(http)[method](`/api/v1${path}`);
    if (n !== null) req = req.set('Authorization', `Bearer ${token[n]}`);
    return body ? req.send(body) : req;
  };

  beforeAll(async () => {
    const { AppModule } = await import('../src/app.module');
    const { setupApp } = await import('../src/app.setup');
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication<NestExpressApplication>();
    setupApp(app);
    await app.init();
    http = app.getHttpServer();
    prisma = app.get(PrismaService);
    for (const n of [1, 2, 3, 4]) await login(n);
    const ws = await call('post', 1, '/workspaces', {
      name: '링크 스튜디오',
      businessType: 'STUDIO',
    }).expect(201);
    wid = (ws.body as Body<{ id: string }>).data.id;
  });

  afterAll(async () => {
    await app?.close();
  });

  it('링크: 만들기 → 미리보기(로그인 없이) → 들어오기(MEMBER), 횟수를 다 쓰면 used_up', async () => {
    const made = await call('post', 1, `/workspaces/${wid}/invite-links`, { maxUses: 1 }).expect(
      201,
    );
    const link = (made.body as Body<Link>).data;
    expect(link).toMatchObject({ uses: 0, valid: true, reason: null });

    const pre = await call('get', null, `/invite-links/${link.code}`).expect(200);
    expect(data(pre)).toMatchObject({ valid: true, workspace: { id: wid, memberCount: 1 } });

    const joined = await call('post', 2, `/invite-links/${link.code}/join`).expect(200);
    expect(data(joined)).toEqual({ workspaceId: wid, alreadyMember: false });
    // 다시 눌러도 200 (횟수를 쓰지 않는다)
    await call('post', 2, `/invite-links/${link.code}/join`).expect(200);
    const members = await call('get', 1, `/workspaces/${wid}/members`).expect(200);
    expect((members.body as Body<{ userId: string; role: string }[]>).data).toContainEqual(
      expect.objectContaining({ userId: uid[2], role: 'MEMBER' }),
    );

    const full = await call('post', 3, `/invite-links/${link.code}/join`).expect(400);
    expect((full.body as Body<null>).error.details[0].reason).toBe('used_up');
    const list = await call('get', 1, `/workspaces/${wid}/invite-links`).expect(200);
    expect((list.body as Body<Link[]>).data[0]).toMatchObject({
      uses: 1,
      valid: false,
      reason: 'used_up',
    });
  });

  it('링크: 만든 사람이 MEMBER로 내려가면 그 링크는 폐기된다', async () => {
    const setRole = (role: string) =>
      request(http)
        .patch(`/api/v1/workspaces/${wid}/members/${uid[2]}`)
        .set('Authorization', `Bearer ${token[1]}`)
        .send({ role })
        .expect(200);
    await setRole('MANAGER');
    const made = await call('post', 2, `/workspaces/${wid}/invite-links`, {}).expect(201);
    const { code } = (made.body as Body<Link>).data;
    await setRole('MEMBER');
    const pre = await call('get', null, `/invite-links/${code}`).expect(200);
    expect(data(pre).reason).toBe('revoked');
    await call('post', 3, `/invite-links/${code}/join`).expect(400);
  });

  it('링크: 취소하면 revoked, 없는 코드는 not_found. MEMBER는 만들 수 없다', async () => {
    const made = await call('post', 1, `/workspaces/${wid}/invite-links`, {}).expect(201);
    const link = (made.body as Body<Link>).data;
    await call('delete', 1, `/workspaces/${wid}/invite-links/${link.id}`).expect(204);
    const pre = await call('get', null, `/invite-links/${link.code}`).expect(200);
    expect(data(pre)).toEqual({ valid: false, reason: 'revoked', workspace: null });
    const nf = await call('get', null, '/invite-links/nope-nope').expect(200);
    expect(data(nf).reason).toBe('not_found');
    await call('post', 2, `/workspaces/${wid}/invite-links`, {}).expect(403);
    await call('post', 1, `/workspaces/${wid}/invite-links`, {
      expiresAt: '2000-01-01T00:00:00Z',
    }).expect(400);
  });

  it('차단: 내보내고 목록에 남고, 링크로 다시 못 들어오며, 풀면 들어올 수 있다', async () => {
    await call('post', 1, `/workspaces/${wid}/bans`, { userId: uid[2], reason: '도배' }).expect(
      204,
    );
    const bans = await call('get', 1, `/workspaces/${wid}/bans`).expect(200);
    expect(data(bans)).toEqual([
      expect.objectContaining({ user: { id: uid[2], name: '링크2' }, reason: '도배' }),
    ]);
    const made = await call('post', 1, `/workspaces/${wid}/invite-links`, {}).expect(201);
    const { code } = (made.body as Body<Link>).data;
    const res = await call('post', 2, `/invite-links/${code}/join`).expect(403);
    expect((res.body as Body<null>).error.code).toBe('BANNED_FROM_WORKSPACE');
    // 이메일·UID 초대 발송도 막힌다
    await call('post', 1, `/workspaces/${wid}/invitations`, {
      email: `wlink2.${run}@example.com`,
      role: 'MEMBER',
    }).expect(403);

    await call('delete', 1, `/workspaces/${wid}/bans/${uid[2]}`).expect(204);
    await call('delete', 1, `/workspaces/${wid}/bans/${uid[2]}`).expect(404);
    await call('post', 2, `/invite-links/${code}/join`).expect(200);
    await call('post', 1, `/workspaces/${wid}/bans`, { userId: uid[1] }).expect(400); // 나를 차단
  });

  it('나가기: MEMBER는 나가고, 마지막 OWNER는 409', async () => {
    await call('post', 2, `/workspaces/${wid}/leave`).expect(204);
    await call('get', 2, `/workspaces/${wid}`).expect(404);
    await call('post', 1, `/workspaces/${wid}/leave`).expect(409);
  });

  it('알림 단계: 기본 ALL, MUTE면 벨 알림이 오지 않는다', async () => {
    const made = await call('post', 1, `/workspaces/${wid}/invite-links`, {}).expect(201);
    const { code } = (made.body as Body<Link>).data;
    await call('post', 4, `/invite-links/${code}/join`).expect(200);
    // 4를 MANAGER로 올려 작업실 활동을 받게 한다
    await request(http)
      .patch(`/api/v1/workspaces/${wid}/members/${uid[4]}`)
      .set('Authorization', `Bearer ${token[1]}`)
      .send({ role: 'MANAGER' })
      .expect(200);

    const get = await call('get', 4, `/workspaces/${wid}/notification-setting`).expect(200);
    expect(data(get)).toEqual({ level: 'ALL' });
    await call('put', 4, `/workspaces/${wid}/notification-setting`, { level: 'LOUD' }).expect(400);
    await call('put', 4, `/workspaces/${wid}/notification-setting`, { level: 'MUTE' }).expect(200);
    expect(data(await call('get', 4, `/workspaces/${wid}/notification-setting`)).level).toBe(
      'MUTE',
    );

    const user4 = await prisma.user.findUniqueOrThrow({ where: { publicId: uid[4] } });
    const before = await prisma.notification.count({ where: { userId: user4.id } });
    await call('post', 3, `/invite-links/${code}/join`).expect(200); // member.joined → MANAGER에게 가는 알림
    expect(await prisma.notification.count({ where: { userId: user4.id } })).toBe(before);

    await call('put', 4, `/workspaces/${wid}/notification-setting`, { level: 'ALL' }).expect(200);
    await call('post', 3, `/workspaces/${wid}/leave`).expect(204);
    expect(await prisma.notification.count({ where: { userId: user4.id } })).toBeGreaterThan(
      before,
    );
  });
});
