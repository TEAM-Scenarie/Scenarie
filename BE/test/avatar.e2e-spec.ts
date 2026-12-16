// 프로필 사진(POST·DELETE /me/avatar) e2e 테스트. 실제 앱·DB로 실행한다.
// 실행: npm run test:e2e   (MySQL 필요)
import { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import sharp from 'sharp';
import request from 'supertest';
import type { App } from 'supertest/types';
import { hashPassword } from '../src/core/common/utils/password';
import { PrismaService } from '../src/core/infra/prisma/prisma.service';

const run = Date.now();
const PASSWORD = 'candle-sunset-42';
type Body<T> = { data: T; error: { code: string } };
type Me = { id: string; avatar: string | null };

describe('프로필 사진 (e2e)', () => {
  let app: NestExpressApplication;
  let http: App;
  let token: string;
  let wid: string;

  beforeAll(async () => {
    const { AppModule } = await import('../src/app.module');
    const { setupApp } = await import('../src/app.setup');
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication<NestExpressApplication>();
    setupApp(app);
    await app.init();
    http = app.getHttpServer();
    const email = `avatar.${run}@example.com`;
    await app.get(PrismaService).user.create({
      data: {
        publicId: `01AVT${String(run).slice(-12)}000000001`,
        email,
        name: '사진',
        passwordHash: await hashPassword(PASSWORD),
        emailVerifiedAt: new Date(),
      },
    });
    const res = await request(http)
      .post('/api/v1/auth/login')
      .send({ email, password: PASSWORD })
      .expect(200);
    token = (res.body as Body<{ accessToken: string }>).data.accessToken;
    const ws = await request(http)
      .post('/api/v1/workspaces')
      .set('Authorization', `Bearer ${token}`)
      .send({ name: '사진 스튜디오', businessType: 'STUDIO' })
      .expect(201);
    wid = (ws.body as Body<{ id: string }>).data.id;
  });

  afterAll(async () => {
    await app?.close();
  });

  const auth = (r: request.Test) => r.set('Authorization', `Bearer ${token}`);
  const upload = (file: Buffer, name: string) =>
    auth(request(http).post('/api/v1/me/avatar')).attach('file', file, name);

  let avatar: string;

  it('그림을 올리면 128×128 WebP data URL로 돌려주고, 팀원 목록에도 보인다', async () => {
    const png = await sharp({
      create: { width: 300, height: 200, channels: 3, background: { r: 80, g: 160, b: 200 } },
    })
      .png()
      .toBuffer();
    const res = await upload(png, 'me.png').expect(201);
    avatar = (res.body as Body<Me>).data.avatar!;
    expect(avatar.startsWith('data:image/webp;base64,')).toBe(true);
    const meta = await sharp(Buffer.from(avatar.split(',')[1], 'base64')).metadata();
    expect([meta.format, meta.width, meta.height]).toEqual(['webp', 128, 128]);

    const list = await auth(request(http).get(`/api/v1/workspaces/${wid}/members`)).expect(200);
    expect((list.body as Body<{ avatar: string | null }[]>).data[0].avatar).toBe(avatar);
  });

  it('그림이 아니면 415, 사진은 그대로', async () => {
    const res = await upload(Buffer.from('not an image'), 'a.png').expect(415);
    expect((res.body as Body<unknown>).error.code).toBe('UNSUPPORTED_FILE_TYPE');
    const me = await auth(request(http).get('/api/v1/me')).expect(200);
    expect((me.body as Body<Me>).data.avatar).toBe(avatar);
  });

  it('지우면 null', async () => {
    const res = await auth(request(http).delete('/api/v1/me/avatar')).expect(200);
    expect((res.body as Body<Me>).data.avatar).toBeNull();
  });
});
