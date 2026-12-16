// 워커 리더 잠금 (core/infra/leader-lock.ts, #17): 한 번에 한 워커만 잡고, 놓으면 기다리던 쪽이 이어받고,
// 남이 키를 가져가면 잃은 것을 알린다. 앱 없이 실제 Redis(테스트용 DB)로 본다
import Redis from 'ioredis';
import { acquireLeadership } from '../src/core/infra/leader-lock';

describe('acquireLeadership', () => {
  const redis = new Redis(process.env.REDIS_URL!);
  const key = `spec-leader-${Date.now()}`;

  afterAll(async () => {
    await redis.del(key);
    await redis.quit();
  });

  it('한 쪽만 잡고, 놓으면 기다리던 쪽이 이어받는다', async () => {
    const a = await acquireLeadership(redis, key, { ttlMs: 2_000, pollMs: 50 });
    expect(a).not.toBeNull();

    let bGot = false;
    const bWait = acquireLeadership(redis, key, { ttlMs: 2_000, pollMs: 50 }).then((l) => {
      bGot = true;
      return l;
    });
    await new Promise((r) => setTimeout(r, 300));
    expect(bGot).toBe(false); // a가 쥐고 있는 동안은 못 잡는다 (기한 늘리기도 계속된다)

    await a!.release();
    const b = await bWait;
    expect(b).not.toBeNull();
    await b!.release();
  });

  it('키를 남이 가져가면 잃은 것을 알린다', async () => {
    const a = await acquireLeadership(redis, key, { ttlMs: 600, pollMs: 50 });
    await redis.set(key, 'someone-else');
    await expect(
      Promise.race([
        a!.lost.then(() => 'lost'),
        new Promise((r) => setTimeout(() => r('timeout'), 2_000)),
      ]),
    ).resolves.toBe('lost');
    await a!.release(); // 남의 키는 지우지 않는다
    expect(await redis.get(key)).toBe('someone-else');
    await redis.del(key);
  });

  it('기다리는 중 종료 신호가 오면 null', async () => {
    await redis.set(key, 'held', 'PX', 5_000);
    const stop = new AbortController();
    const wait = acquireLeadership(redis, key, { ttlMs: 1_000, pollMs: 50, signal: stop.signal });
    setTimeout(() => stop.abort(), 150);
    await expect(wait).resolves.toBeNull();
    await redis.del(key);
  });
});
