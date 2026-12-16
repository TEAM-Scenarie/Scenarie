// 요청 횟수 제한(@nestjs/throttler)의 기록을 Redis에 둔다 (app.module.ts ThrottlerModule).
//
// [왜 메모리가 아니라 Redis인가?]
//   기본 저장소는 프로세스 메모리라 서버를 다시 켜면 횟수가 0으로 돌아가고, API 컨테이너가 둘 이상이면
//   컨테이너마다 따로 세어 한도가 그 수만큼 늘어난다. Redis에 두면 재시작·여러 대에서도 같은 한도가 지켜진다.
// [왜 외부 패키지가 아니라 직접?]
//   쓸 만한 패키지(@nest-lab/throttler-storage-redis)는 Nest 11까지만 지원한다고 적혀 있어 Nest를 올릴 때 막힌다.
//   필요한 일은 "창(ttl) 안의 횟수 세기 + 넘으면 막기" 하나라 Lua 한 덩어리로 끝난다.
// [동작] 고정 창: 키의 첫 요청에서 ttl만큼 수명을 건다. 한도를 넘으면 막힘 키를 blockDuration만큼 둔다.
//   Lua로 한 번에 실행해 동시 요청이 몰려도 세는 값이 어긋나지 않는다. 시간 값은 기본 저장소처럼 초(올림)로 돌려준다.
import type { ThrottlerStorage } from '@nestjs/throttler';
import type Redis from 'ioredis';

const SCRIPT = `
local hits = redis.call('INCR', KEYS[1])
if hits == 1 then redis.call('PEXPIRE', KEYS[1], ARGV[1]) end
local ttl = redis.call('PTTL', KEYS[1])
local blocked = redis.call('PTTL', KEYS[2])
if blocked <= 0 and hits > tonumber(ARGV[2]) then
  redis.call('SET', KEYS[2], '1', 'PX', ARGV[3])
  blocked = tonumber(ARGV[3])
end
return {hits, ttl, blocked}
`;

// ioredis에 스크립트를 명령으로 등록해 두면 EVALSHA(스크립트 해시)만 보내고, Redis가 처음 보는 경우에만 EVAL로 다시 보낸다 (#19).
// 모든 요청이 이 경로를 지나는데, eval은 매번 스크립트 본문 전체를 보내고 Redis가 해시를 다시 계산했다
type ThrottleRedis = Redis & {
  throttleHit(
    hitsKey: string,
    blockKey: string,
    ttl: number,
    limit: number,
    block: number,
  ): Promise<[number, number, number]>;
};

export class RedisThrottlerStorage implements ThrottlerStorage {
  private readonly redis: ThrottleRedis;

  constructor(redis: Redis) {
    if (!('throttleHit' in redis))
      redis.defineCommand('throttleHit', { numberOfKeys: 2, lua: SCRIPT });
    this.redis = redis as ThrottleRedis;
  }

  async increment(
    key: string,
    ttl: number,
    limit: number,
    blockDuration: number,
    throttlerName: string,
  ) {
    const base = `throttle:${throttlerName}:${key}`;
    const [hits, ttlMs, blockMs] = await this.redis.throttleHit(
      `${base}:hits`,
      `${base}:block`,
      ttl,
      limit,
      blockDuration,
    );
    const sec = (ms: number) => Math.max(0, Math.ceil(ms / 1000));
    return {
      totalHits: hits,
      timeToExpire: sec(ttlMs),
      isBlocked: blockMs > 0,
      timeToBlockExpire: sec(blockMs),
    };
  }
}
