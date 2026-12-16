// 키(예: 로그인 이메일)별 실패 횟수 제한. 정해진 시간 안에 너무 많이 틀리면 그 시간이 지날 때까지 막는다.
// (로그인의 이메일별 제한 domains/auth/login-attempt.service.ts와 같은 규칙을 다른 곳에서도 쓰려고 분리한 순수 클래스)
//
// [규칙]  windowMs 안에 maxFailures번 틀리면 그 구간이 끝날 때까지 retryAfterMs()가 0보다 크다.
//   - 성공하면 그 키의 기록을 지운다.
//   - 오래 걸리는 확인(비밀번호 검증 등) 앞에서는 tryAcquire로 시도를 먼저 기록한다 (동시 요청도 횟수에 들어가게).
//     확인하기 전에 서버 쪽 오류(DB 장애 등)로 끝나면 release로 되돌린다. 틀린 시도가 아니기 때문이다.
//   - 영구히 잠그지 않는다 (남이 일부러 틀려서 주인을 계속 못 들어오게 하는 것을 막는다).
// [저장 위치: 서버 메모리]  API 서버가 1대인 지금은 충분하다. 여러 대로 늘리면 Redis로 옮겨야 대수와 관계없이 센다.

interface Attempts {
  failures: number;
  windowEndsAt: number; // 이 시각이 지나면 횟수를 0부터 다시 센다
}

// 서로 다른 키로 계속 시도해도 메모리가 끝없이 늘지 않게 하는 기록 수 상한.
// [왜 상한을 두고 앞에서부터 지우나]  예전에는 1만 개를 넘으면 실패를 기록할 때마다 Map 전체를 훑어 만료된 것을 지웠다.
//   살아 있는 키가 1만 개를 넘으면 매번 전부 훑고도 지울 것이 없어, 키를 바꿔 가며 보내는 요청 하나하나가 O(n)이 됐다.
//   Map은 넣은 순서를 지키고, 새 구간은 항상 지금 + windowMs에 끝나므로 맨 앞이 가장 먼저 끝나는 기록이다.
//   그래서 앞에서부터 만료된 것만 지우다 살아 있는 것을 만나면 멈춘다 (지운 기록마다 한 번씩이라 평균 O(1)).
//   그래도 상한을 넘으면(구간 안에 키가 이만큼 몰림) 가장 오래된 기록을 버린다. 상한을 크게 잡아 두어
//   다른 키를 10만 개 넘게 보내야 남의 잠금 하나를 밀어낼 수 있다 (그 정도 요청은 IP별 요청 제한에 먼저 걸린다).
const MAX_KEYS = 100_000;

export class AttemptLimiter {
  private readonly attempts = new Map<string, Attempts>();

  constructor(
    private readonly windowMs: number,
    private readonly maxFailures: number,
    private readonly maxKeys = MAX_KEYS, // 테스트에서 작게 줄여 확인하려고 받는다
  ) {}

  /** 막혀 있으면 풀릴 때까지 남은 시간(ms), 아니면 0 */
  retryAfterMs(key: string, now = Date.now()): number {
    const a = this.attempts.get(key);
    if (a && a.windowEndsAt > now && a.failures >= this.maxFailures) return a.windowEndsAt - now;
    return 0;
  }

  /**
   * 시도 하나를 시작한다: 막혀 있지 않으면 그 자리에서 실패 1회를 미리 기록하고 0, 막혀 있으면 남은 시간(ms).
   * 성공하면 reset(key)으로 지우고, 실패하면 이미 기록했으므로 따로 할 일이 없다.
   *
   * [왜 미리 기록하나]  비밀번호 확인은 argon2처럼 오래 걸리는(await) 연산이다.
   *   "확인(retryAfterMs) → 검증 대기 → 실패 기록(recordFailure)" 순서면, 같은 키로 동시에 들어온 요청이
   *   모두 기록 0인 상태에서 확인을 통과해 정해진 횟수보다 훨씬 많이 검증까지 간다.
   *   확인과 기록을 같은 동기 구간(그 사이에 await 없음)에서 하면, 진행 중인 시도도 횟수에 들어가
   *   동시에 몇 개가 들어오든 한 구간에 검증까지 가는 시도는 maxFailures개를 넘지 않는다.
   */
  tryAcquire(key: string, now = Date.now()): number {
    const wait = this.retryAfterMs(key, now);
    if (wait > 0) return wait;
    this.recordFailure(key, now);
    return 0;
  }

  recordFailure(key: string, now = Date.now()): void {
    const a = this.attempts.get(key);
    if (!a || a.windowEndsAt <= now) {
      // 지웠다 다시 넣어야 Map의 맨 뒤로 간다 (set만 하면 예전 자리에 남아 "앞일수록 먼저 끝남"이 깨진다)
      this.attempts.delete(key);
      this.attempts.set(key, { failures: 1, windowEndsAt: now + this.windowMs });
      this.evict(now);
    } else {
      a.failures++;
    }
  }

  /** 맨 앞(가장 먼저 끝나는 기록)부터 만료된 것을 지우고, 그래도 상한을 넘으면 가장 오래된 것을 버린다 */
  private evict(now: number): void {
    for (const [k, v] of this.attempts) {
      if (v.windowEndsAt > now && this.attempts.size <= this.maxKeys) break;
      this.attempts.delete(k);
    }
  }

  reset(key: string): void {
    this.attempts.delete(key);
  }

  /** 이 접두어로 시작하는 기록을 모두 지운다 (드물게 쓰는 일괄 해제: 비밀번호 재설정 뒤 그 이메일의 모든 IP 기록) */
  resetPrefix(prefix: string): void {
    for (const k of this.attempts.keys()) if (k.startsWith(prefix)) this.attempts.delete(k);
  }

  /**
   * tryAcquire로 미리 기록한 시도 하나를 되돌린다. 성공도 실패도 아닌 채 끝난 시도에 쓴다.
   * (예: 비밀번호를 확인하기 전에 DB 연결이 끊겨 500으로 끝남. 틀린 비밀번호가 아니므로 실패로 세면 안 된다)
   * 이미 구간이 끝났거나 기록이 없으면 할 일이 없다.
   */
  release(key: string, now = Date.now()): void {
    const a = this.attempts.get(key);
    if (!a || a.windowEndsAt <= now) return;
    a.failures--;
    if (a.failures <= 0) this.attempts.delete(key);
  }
}
