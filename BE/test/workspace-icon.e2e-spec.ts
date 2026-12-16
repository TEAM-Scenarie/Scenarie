// 작업실 아이콘(POST·DELETE /workspaces/:wid/icon) e2e 테스트. 실제 앱·DB로 실행한다.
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
type WsView = { id: string; icon: string | null };

describe('작업실 아이콘 (e2e)', () => {
  let app: NestExpressApplication;
  let http: App;
  let owner: string;
  let stranger: string;
  let wid: string;

  const login = async (prisma: PrismaService, n: number) => {
    const email = `icon${n}.${run}@example.com`;
    await prisma.user.create({
      data: {
        publicId: `01ICN${String(run).slice(-12)}00000000${n}`,
        email,
        name: `아이콘${n}`,
        passwordHash: await hashPassword(PASSWORD),
        emailVerifiedAt: new Date(),
      },
    });
    const res = await request(http)
      .post('/api/v1/auth/login')
      .send({ email, password: PASSWORD })
      .expect(200);
    return (res.body as Body<{ accessToken: string }>).data.accessToken;
  };

  /** /api/v1 아래 경로로 이 토큰의 요청을 만든다 (body가 있으면 함께 보낸다) */
  const call = (method: 'get' | 'post' | 'delete', token: string, path: string, body?: object) => {
    const req = request(http)[method](`/api/v1${path}`).set('Authorization', `Bearer ${token}`);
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
    const prisma = app.get(PrismaService);
    owner = await login(prisma, 1);
    stranger = await login(prisma, 2);
    const ws = await call('post', owner, '/workspaces', {
      name: '아이콘 스튜디오',
      businessType: 'STUDIO',
    }).expect(201);
    wid = (ws.body as Body<{ id: string }>).data.id;
  });

  afterAll(async () => {
    await app?.close();
  });

  const png = (w: number, h: number) =>
    sharp({ create: { width: w, height: h, channels: 3, background: { r: 200, g: 160, b: 80 } } })
      .png()
      .toBuffer();

  it('그림을 올리면 128×128 WebP data URL로 돌려주고, 내 정보의 작업실 목록에도 보인다', async () => {
    const res = await call('post', owner, `/workspaces/${wid}/icon`)
      .attach('file', await png(300, 200), 'logo.png')
      .expect(201);
    const icon = (res.body as Body<WsView>).data.icon!;
    expect(icon.startsWith('data:image/webp;base64,')).toBe(true);
    const meta = await sharp(Buffer.from(icon.split(',')[1], 'base64')).metadata();
    expect([meta.format, meta.width, meta.height]).toEqual(['webp', 128, 128]);
    const me = await call('get', owner, '/me').expect(200);
    expect(
      (me.body as Body<{ workspaces: WsView[] }>).data.workspaces.find((w) => w.id === wid)?.icon,
    ).toBe(icon);
  });

  it('그림이 아니면 415, 파일이 없으면 400, 아이콘은 그대로', async () => {
    const txt = await call('post', owner, `/workspaces/${wid}/icon`)
      .attach('file', Buffer.from('not an image'), 'a.png')
      .expect(415);
    expect((txt.body as Body<unknown>).error.code).toBe('UNSUPPORTED_FILE_TYPE');
    await call('post', owner, `/workspaces/${wid}/icon`).field('x', '1').expect(400);
    const ws = await call('get', owner, `/workspaces/${wid}`).expect(200);
    expect((ws.body as Body<WsView>).data.icon).not.toBeNull();
  });

  it('멤버가 아니면 바꾸거나 지울 수 없다', async () => {
    const res = await call('post', stranger, `/workspaces/${wid}/icon`).attach(
      'file',
      await png(64, 64),
      'x.png',
    );
    expect([403, 404]).toContain(res.status);
    const del = await call('delete', stranger, `/workspaces/${wid}/icon`);
    expect([403, 404]).toContain(del.status);
  });

  it('지우면 null (이름 첫 글자로 돌아간다)', async () => {
    const res = await call('delete', owner, `/workspaces/${wid}/icon`).expect(200);
    expect((res.body as Body<WsView>).data.icon).toBeNull();
  });
});
