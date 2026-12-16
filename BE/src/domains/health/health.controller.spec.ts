import { Queue } from 'bullmq';
import { Request, Response } from 'express';
import { PrismaService } from '../../core/infra/prisma/prisma.service';
import { HealthController } from './health.controller';

/** 컨트롤러가 정한 상태 코드를 잡아 두는 가짜 응답 (정하지 않으면 Nest 기본값 200) */
function fakeResponse() {
  const sent: { status?: number } = {};
  const res = {
    status(code: number) {
      sent.status = code;
      return this;
    },
  } as unknown as Response;
  return { res, sent };
}

/** DB·Redis 응답을 정해 둔 HealthController */
function controller(opts: { db: 'up' | 'down' | 'hang'; redis: 'up' | 'down' | 'hang' }) {
  const prisma = {
    $queryRaw: () =>
      opts.db === 'up'
        ? Promise.resolve([])
        : opts.db === 'down'
          ? Promise.reject(new Error('db'))
          : new Promise(() => undefined), // DB가 멈춰 답이 오지 않는 경우
  } as unknown as PrismaService;
  // 큐 연결은 Redis가 끊기면 명령을 바로 실패시킨다 (queues.ts의 queueConnection)
  const offline = () => Promise.reject(new Error('enableOfflineQueue options is false'));
  const client = {
    get: () =>
      opts.redis === 'up'
        ? Promise.resolve(null)
        : opts.redis === 'down'
          ? offline()
          : new Promise(() => undefined), // 첫 연결을 기다리며 답이 오지 않는 경우
  };
  const queue = {
    client: Promise.resolve(client),
    qualifiedName: 'test:auth-mail',
  } as unknown as Queue;
  return new HealthController(prisma, queue);
}

// 서버 안에서 직접 부른 요청 (프록시 헤더 없음, 루프백) → 자세한 상태까지
const INTERNAL = { headers: {}, socket: { remoteAddress: '127.0.0.1' } } as unknown as Request;
const OUTSIDE = {
  headers: { 'x-forwarded-for': '203.0.113.5' },
  socket: { remoteAddress: '127.0.0.1' },
} as unknown as Request;

describe('HealthController', () => {
  it('프록시를 거친 바깥 요청에는 상태만 준다 (DB·Redis 구성은 숨김)', async () => {
    const { res } = fakeResponse();
    const body = await controller({ db: 'up', redis: 'up' }).check(OUTSIDE, res);
    expect(body).toEqual({ status: 'ok' });
  });

  it('DB와 Redis가 모두 살아 있으면 200 ok', async () => {
    const { res, sent } = fakeResponse();
    const body = await controller({ db: 'up', redis: 'up' }).check(INTERNAL, res);
    expect(sent.status).toBeUndefined();
    expect(body).toMatchObject({ status: 'ok', db: 'up', redis: 'up' });
  });

  it('Redis가 내려가 있으면 DB가 살아 있어도 503 degraded이고 redis: down', async () => {
    const { res, sent } = fakeResponse();
    const body = await controller({ db: 'up', redis: 'down' }).check(INTERNAL, res);
    expect(sent.status).toBe(503);
    expect(body).toMatchObject({ status: 'degraded', db: 'up', redis: 'down' });
  });

  it('Redis가 답하지 않으면 기다리지 않고 제한 시간 뒤 503 degraded', async () => {
    jest.useFakeTimers();
    try {
      const { res, sent } = fakeResponse();
      const pending = controller({ db: 'up', redis: 'hang' }).check(INTERNAL, res);
      await jest.advanceTimersByTimeAsync(1000);
      const body = await pending;
      expect(sent.status).toBe(503);
      expect(body).toMatchObject({ status: 'degraded', db: 'up', redis: 'down' });
    } finally {
      jest.useRealTimers();
    }
  });

  it('DB가 내려가 있으면 503 degraded이고 db: down (기존 동작 유지)', async () => {
    const { res, sent } = fakeResponse();
    const body = await controller({ db: 'down', redis: 'up' }).check(INTERNAL, res);
    expect(sent.status).toBe(503);
    expect(body).toMatchObject({ status: 'degraded', db: 'down', redis: 'up' });
  });

  it('DB가 답하지 않으면 기다리지 않고 제한 시간(2초) 뒤 503 degraded이고 db: down', async () => {
    jest.useFakeTimers();
    try {
      const { res, sent } = fakeResponse();
      const pending = controller({ db: 'hang', redis: 'up' }).check(INTERNAL, res);
      await jest.advanceTimersByTimeAsync(2000);
      const body = await pending;
      expect(sent.status).toBe(503);
      expect(body).toMatchObject({ status: 'degraded', db: 'down', redis: 'up' });
    } finally {
      jest.useRealTimers();
    }
  });
});
