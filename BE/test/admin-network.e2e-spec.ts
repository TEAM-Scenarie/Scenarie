// 로컬 관리자 서버(src/admin) e2e 테스트: 허용 대역 밖에서 온 접속은 화면·API 모두 403.
// 테스트 연결은 보통 루프백이라, 이 컴퓨터의 LAN 주소(루프백이 아닌 IPv4)에 서버를 하나 더 열고 그 주소로 접속한다.
// 그러면 소켓 주소가 LAN 주소가 되어 "다른 컴퓨터에서 온 접속"과 같이 보인다. 허용 대역은 문서용 주소(192.0.2.0/24)만 둔다.
// LAN 주소가 없는 환경(일부 CI)에서는 건너뛴다. ZeroTier 카드 찾기·대역 계산은 단위 테스트(admin-access.spec.ts)가 본다.
// 실행: npm run test:e2e   (MySQL 필요)
import { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { createServer, Server } from 'node:http';
import { AddressInfo } from 'node:net';
import { networkInterfaces } from 'node:os';
import request from 'supertest';
import { PrismaService } from '../src/core/infra/prisma/prisma.service';
import { adminLock, createAdmin, LOCK_WAIT_MS, login, XRW } from './admin-login';

// ConfigModule이 모듈을 만들 때 읽으므로 앱을 만들기 전에 넣는다
process.env.ADMIN_WEB_DIR = 'test/__no-admin-build__';
process.env.ADMIN_ZEROTIER = 'off'; // 이 컴퓨터에 ZeroTier가 생겨도 결과가 바뀌지 않게
process.env.ADMIN_ALLOW_CIDRS = '192.0.2.0/24';

const lan = Object.values(networkInterfaces())
  .flat()
  .find((i) => i && i.family === 'IPv4' && !i.internal)?.address;

(lan ? describe : describe.skip)('관리자 서버 접속 주소 확인 (e2e)', () => {
  let app: NestExpressApplication;
  let server: Server;
  let base: string;
  let unlock: () => Promise<void>;
  let cookie: string;

  beforeAll(async () => {
    unlock = await adminLock();
    const { AdminModule, setupAdminApp } = await import('../src/admin/admin.module');
    const moduleRef = await Test.createTestingModule({ imports: [AdminModule] }).compile();
    app = moduleRef.createNestApplication<NestExpressApplication>();
    setupAdminApp(app);
    await app.init();
    // main.ts가 ZeroTier 주소에 여는 것과 같은 방식: 같은 express 앱을 다른 주소의 서버에 붙인다
    server = createServer(app.getHttpAdapter().getInstance() as Parameters<typeof createServer>[1]);
    await new Promise<void>((ok) => server.listen(0, lan, ok));
    base = `http://${lan}:${(server.address() as AddressInfo).port}`;
    // 로그인은 루프백으로 (허용 대역 밖에서는 로그인 API도 막힌다, 아래 첫 테스트)
    const db = app.get(PrismaService);
    cookie = await login(app.getHttpServer(), db, await createAdmin(db, 'OWNER', { tag: 'net' }));
  }, LOCK_WAIT_MS);

  afterAll(async () => {
    await new Promise((ok) => server?.close(ok));
    await app?.close();
    await unlock?.();
  });

  it('허용 대역 밖(LAN 주소)에서 온 접속은 화면도, 로그인한 세션의 API도, 로그인 API도 403. X-Forwarded-For로 루프백인 척해도 403', async () => {
    const page = await request(base).get('/').expect(403);
    expect((page.body as { error: { code: string } }).error.code).toBe('FORBIDDEN');
    await request(base).get('/api/codes').set('Cookie', cookie).expect(403);
    await request(base)
      .get('/api/codes')
      .set('Cookie', cookie)
      .set('X-Forwarded-For', '127.0.0.1')
      .expect(403);
    await request(base)
      .post('/api/auth/login')
      .set(XRW)
      .send({ username: 'nobody', password: 'x' })
      .expect(403);
    await request(base).get('/api/auth/bootstrap').expect(403);
  });

  it('같은 앱도 루프백으로 오면 받는다 (로그인은 여전히 필요)', async () => {
    const http = app.getHttpServer();
    await request(http).get('/api/codes').expect(401);
    await request(http).get('/api/codes').set('Cookie', cookie).expect(200);
  });
});
