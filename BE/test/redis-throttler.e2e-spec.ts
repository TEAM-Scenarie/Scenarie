// Redis 요청 횟수 저장소 (core/infra/redis-throttler.storage.ts): 한도까지는 통과, 넘으면 막힘, 창이 지나면 다시 통과.
// 앱 테스트는 메모리 저장소를 쓰므로(app.module.ts) Lua 스크립트는 여기서 실제 Redis(테스트용 1번 DB)로 따로 본다
import Redis from 'ioredis';
import { RedisThrottlerStorage } from '../src/core/infra/redis-throttler.storage';

describe('RedisThrottlerStorage', () => {
  const redis = new Redis(process.env.REDIS_URL!);
  const storage = new RedisThrottlerStorage(redis);
  const key = `spec-${Date.now()}`;

  afterAll(async () => {
    const keys = await redis.keys(`throttle:t:${key}*`);
    if (keys.length) await redis.del(...keys);
    await redis.quit();
  });

  it('한도까지 통과하고, 넘으면 막고, 창이 지나면 다시 센다', async () => {
    const hit = () => storage.increment(key, 300, 2, 300, 't');
    expect((await hit()).isBlocked).toBe(false);
    const second = await hit();
    expect(second).toMatchObject({ totalHits: 2, isBlocked: false, timeToExpire: 1 });
    const third = await hit();
    expect(third).toMatchObject({ totalHits: 3, isBlocked: true, timeToBlockExpire: 1 });
    await new Promise((r) => setTimeout(r, 350));
    expect(await hit()).toMatchObject({ totalHits: 1, isBlocked: false });
  });
});
