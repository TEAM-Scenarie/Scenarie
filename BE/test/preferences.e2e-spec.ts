// 개인화 설정 API(/me/preferences) e2e 테스트. 실제 앱·DB로 실행한다.
// 실행: npm run test:e2e   (MySQL 필요)
import { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types';
import { hashPassword } from '../src/core/common/utils/password';
import { PrismaService } from '../src/core/infra/prisma/prisma.service';
import { DEFAULT_PREFERENCES, UserPreferences } from '../src/domains/users/preferences';

// 응답 본문 모양 (ResponseInterceptor·AllExceptionsFilter)
type Body = { data: UserPreferences; error: { code: string } };

const run = Date.now();
const PASSWORD = 'candle-sunset-42';

describe('개인화 설정 (e2e)', () => {
  let app: NestExpressApplication;
  let http: App;
  let prisma: PrismaService;
  let token: string;
  let userId: bigint;

  beforeAll(async () => {
    const { AppModule } = await import('../src/app.module');
    const { setupApp } = await import('../src/app.setup');
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication<NestExpressApplication>();
    setupApp(app);
    await app.init();
    http = app.getHttpServer();
    prisma = app.get(PrismaService);

    const email = `prefs.${run}@example.com`;
    const user = await prisma.user.create({
      data: {
        publicId: `01PRF${String(run).slice(-12)}000000001`,
        email,
        name: '설정',
        passwordHash: await hashPassword(PASSWORD),
        emailVerifiedAt: new Date(),
      },
    });
    userId = user.id;
    const login = await request(http)
      .post('/api/v1/auth/login')
      .send({ email, password: PASSWORD })
      .expect(200);
    token = (login.body as { data: { accessToken: string } }).data.accessToken;
  });

  afterAll(async () => {
    await app?.close(); // 앱 시작에 실패했으면 app이 없다 (원래 오류가 가려지지 않게)
  });

  const get = () =>
    request(http).get('/api/v1/me/preferences').set('Authorization', `Bearer ${token}`);
  const patch = (body: unknown) =>
    request(http)
      .patch('/api/v1/me/preferences')
      .set('Authorization', `Bearer ${token}`)
      .send(body as object);

  it('처음에는 모두 기본값이다', async () => {
    const res = await get().expect(200);
    expect((res.body as Body).data).toEqual(DEFAULT_PREFERENCES);
  });

  it('보낸 키만 바뀌고, 다음 요청에서도 그대로다', async () => {
    const res = await patch({ theme: 'dark', emailDeliveryReminders: false }).expect(200);
    expect((res.body as Body).data).toEqual({
      ...DEFAULT_PREFERENCES,
      theme: 'dark',
      emailDeliveryReminders: false,
    });
    await patch({ clock: '12' }).expect(200);
    const again = await get().expect(200);
    expect((again.body as Body).data).toEqual({
      ...DEFAULT_PREFERENCES,
      theme: 'dark',
      emailDeliveryReminders: false,
      clock: '12',
    });
  });

  it('정해진 값이 아니거나, null이거나, 모르는 키면 400이고 저장된 값은 그대로다', async () => {
    for (const body of [
      { theme: 'blue' },
      { wing: 'yes' },
      { underline: null },
      { fontFamily: 'serif' },
    ]) {
      const res = await patch(body).expect(400);
      expect((res.body as Body).error.code).toBe('VALIDATION_FAILED');
    }
    const after = await get().expect(200);
    expect((after.body as Body).data.theme).toBe('dark');
  });

  it('DB에 예전 모양·모르는 키가 남아 있어도 정해진 모양으로 돌려주고, 바꿀 때 모르는 키를 지운다', async () => {
    await prisma.user.update({
      where: { id: userId },
      data: { preferences: { theme: 'sepia', legacy: 1, wing: false } },
    });
    const res = await get().expect(200);
    expect((res.body as Body).data).toEqual({ ...DEFAULT_PREFERENCES, wing: false });
    await patch({ text: 'lg' }).expect(200);
    const row = await prisma.user.findUniqueOrThrow({
      where: { id: userId },
      select: { preferences: true },
    });
    expect(row.preferences).toEqual({ ...DEFAULT_PREFERENCES, wing: false, text: 'lg' });
  });

  it('동시에 다른 키를 바꿔도 둘 다 남는다 (사용자 행 잠금)', async () => {
    await Promise.all([
      patch({ weekStart: 'sun' }).expect(200),
      patch({ start: 'projects' }).expect(200),
    ]);
    const res = await get().expect(200);
    expect((res.body as Body).data).toMatchObject({ weekStart: 'sun', start: 'projects' });
  });

  it('로그인하지 않으면 401', async () => {
    await request(http).get('/api/v1/me/preferences').expect(401);
  });
});
