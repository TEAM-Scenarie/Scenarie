// 상태 확인 (GET /api/health) e2e: 서버 안에서 직접 부르면 DB·Redis까지, 프록시를 거친 바깥 요청에는 상태만.
// 실행: npm run test:e2e   (MySQL·Redis 필요)
import { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types';

describe('상태 확인 (e2e)', () => {
  let app: NestExpressApplication;
  let http: App;

  beforeAll(async () => {
    const { AppModule } = await import('../src/app.module');
    const { setupApp } = await import('../src/app.setup');
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication<NestExpressApplication>();
    setupApp(app);
    await app.init();
    http = app.getHttpServer();
  });

  afterAll(async () => {
    await app?.close();
  });

  it('서버 안(루프백, 프록시 헤더 없음)에서는 DB·Redis 상태까지 보여 준다 (Docker healthcheck)', async () => {
    const res = await request(http).get('/api/health').expect(200);
    const data = (res.body as { data: Record<string, unknown> }).data;
    expect(data.status).toBe('ok');
    expect(data.db).toBe('up');
    expect(data.redis).toBe('up');
  });

  it('프록시를 거친 바깥 요청에는 상태만 (내부 구성은 알리지 않는다)', async () => {
    const res = await request(http)
      .get('/api/health')
      .set('X-Forwarded-For', '203.0.113.5')
      .expect(200);
    const data = (res.body as { data: Record<string, unknown> }).data;
    expect(data).toEqual({ status: 'ok' });
  });
});
