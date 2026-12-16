// 워커 프로세스 리더 잠금 (worker.ts가 쓴다, #17).
//
// [왜 필요한가]
//   주기 정리(sweeper)·시작 시 채우기(backfill)는 workers.module.ts에 모여 있고, 워커 프로세스에서만 돈다.
//   워커가 두 개 떠 있으면(배포 중 겹침, 손으로 하나 더 띄움, 나중에 여러 대) 같은 정리가 두 번씩 돈다.
//   대부분은 조건부 update라 결과가 틀리지는 않지만(예: generation-sweeper), 같은 일을 두 번 하고
//   메일·알림처럼 "보냈다고 표시하기 전에" 겹치면 두 번 나갈 틈이 생긴다.
//   그래서 sweeper마다 잠금을 붙이는 대신 프로세스 단위로 한 번만 잡는다: 잠금을 쥔 워커만 Nest 앱을 띄운다.
//   (sweeper 13개 각각에 잠금을 넣으면 고칠 곳이 많고, 새 sweeper를 만들 때 빠뜨리기 쉽다)
//
// [동작]
//   SET key token NX PX ttl 로 잡고, ttl의 1/3마다 "내 토큰일 때만" 기한을 늘린다(Lua).
//   늘리기에 실패하면(Redis가 오래 끊김, 다른 워커가 가져감) lost가 풀린다 → worker.ts가 앱을 닫고 종료해
//   compose가 다시 띄우면 처음부터 잠금을 기다린다. 놓을 때도 내 토큰일 때만 지운다.
// shortcut: 잠금을 못 쥔 워커는 큐 작업(AI 생성·메일)도 처리하지 않고 기다리기만 한다. 큐 처리를 여러 대로 나누려면
//   sweeper만 잠금 아래에 두고 @Processor 워커는 모든 프로세스에서 돌도록 모듈을 나눈다
import { randomUUID } from 'node:crypto';
import type Redis from 'ioredis';

const RENEW = `if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('pexpire', KEYS[1], ARGV[2]) else return 0 end`;
const RELEASE = `if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end`;

export interface Leadership {
  /** 잠금을 잃으면 풀린다 (기한 늘리기 실패) */
  lost: Promise<void>;
  /** 잠금을 놓는다 (내 것일 때만 지운다). 여러 번 불러도 된다 */
  release(): Promise<void>;
}

/**
 * 잠금을 잡을 때까지 pollMs마다 다시 시도한다. signal이 끊기면(종료 신호) 기다리기를 그만두고 null을 돌려준다
 */
export async function acquireLeadership(
  redis: Redis,
  key: string,
  opts: { ttlMs: number; pollMs: number; signal?: AbortSignal },
): Promise<Leadership | null> {
  const token = randomUUID();
  while (!opts.signal?.aborted) {
    const ok = await redis.set(key, token, 'PX', opts.ttlMs, 'NX').catch(() => null);
    if (ok === 'OK') break;
    await new Promise((r) => setTimeout(r, opts.pollMs));
  }
  if (opts.signal?.aborted) return null;

  let onLost!: () => void;
  const lost = new Promise<void>((r) => (onLost = r));
  const timer = setInterval(
    () => {
      redis
        .eval(RENEW, 1, key, token, String(opts.ttlMs))
        .then((n) => {
          if (n !== 1) onLost();
        })
        .catch(() => {
          // Redis가 잠깐 끊긴 것만으로는 놓지 않는다. 기한(ttl) 안에 다음 늘리기가 성공하면 그대로 이어진다.
          // 기한이 지나 키가 사라졌으면 다음 늘리기가 0을 받아 위에서 잃은 것으로 처리된다
        });
    },
    Math.max(100, Math.floor(opts.ttlMs / 3)),
  );
  timer.unref();
  void lost.then(() => clearInterval(timer));

  return {
    lost,
    async release() {
      clearInterval(timer);
      await redis.eval(RELEASE, 1, key, token).catch(() => undefined);
    },
  };
}
