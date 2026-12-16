// 공유 링크 비밀번호 확인 실패 제한 규칙 (unlock-lockout.ts) 단위 테스트
import {
  finishUnlockAttempt,
  startUnlockAttempt,
  unlockBlockMs,
  UnlockState,
} from './unlock-lockout';

const MIN = 60_000;
const HOUR = 60 * MIN;

/** 막히지 않은 동안 확인을 count번 시작한다 (모두 틀렸다고 보고 상태를 이어 간다) */
function attempts(state: UnlockState, now: Date, count: number): UnlockState {
  let s = state;
  for (let i = 0; i < count; i++) {
    const r = startUnlockAttempt(s, now);
    if (!('next' in r)) throw new Error(`${i + 1}번째 시도가 막혔다`);
    s = r.next;
  }
  return s;
}

describe('unlock-lockout', () => {
  const t0 = new Date('2026-10-31T00:00:00.000Z');
  const at = (ms: number) => new Date(t0.getTime() + ms);
  const fresh: UnlockState = { failures: 0, blockedUntil: null };

  it('10번째 시도가 시작되면 15분 동안 막고, 막힌 동안은 횟수를 늘리지 않는다', () => {
    const s = attempts(fresh, t0, 10);
    expect(s.failures).toBe(10);
    expect(s.blockedUntil?.getTime()).toBe(t0.getTime() + 15 * MIN);
    expect(startUnlockAttempt(s, at(MIN))).toEqual({ blockedForMs: 14 * MIN });
  });

  it('9번째까지는 막지 않는다', () => {
    const s = attempts(fresh, t0, 9);
    expect(s.blockedUntil).toBeNull();
    expect('next' in startUnlockAttempt(s, t0)).toBe(true);
  });

  it('막는 시간은 15분부터 두 배씩 늘고 24시간을 넘지 않는다', () => {
    expect(unlockBlockMs(1)).toBe(15 * MIN);
    expect(unlockBlockMs(2)).toBe(30 * MIN);
    expect(unlockBlockMs(3)).toBe(HOUR);
    expect(unlockBlockMs(7)).toBe(16 * HOUR);
    expect(unlockBlockMs(8)).toBe(24 * HOUR);
    expect(unlockBlockMs(1000)).toBe(24 * HOUR);
  });

  it('풀린 뒤에도 횟수는 이어서 세고, 20번째에 30분 막는다 (15분마다 처음부터 세지 않는다)', () => {
    let s = attempts(fresh, t0, 10);
    const later = at(15 * MIN);
    s = attempts(s, later, 10);
    expect(s.failures).toBe(20);
    expect(s.blockedUntil?.getTime()).toBe(later.getTime() + 30 * MIN);
  });

  it('90일 동안 계속 시도해도 4자리 숫자(1만 가지)의 일부만 시도할 수 있다', () => {
    let s = fresh;
    let now = t0.getTime();
    const end = now + 90 * 24 * HOUR;
    while (now < end) {
      const r = startUnlockAttempt(s, new Date(now));
      if ('next' in r) s = r.next;
      else now += r.blockedForMs; // 풀리는 순간 바로 다시 시도
    }
    expect(s.failures).toBeLessThan(1_000);
  });

  describe('실패가 아닌 결과로 끝난 시도 (finishUnlockAttempt)', () => {
    it('9번 틀린 뒤 10번째로 맞히면 횟수는 9로 돌아가고, 그 시도가 만든 막힘도 사라진다', () => {
      const started = attempts(fresh, t0, 10); // 10번째(맞힐 시도)가 시작되며 막는 시각이 정해진다
      expect(started.blockedUntil).not.toBeNull();
      const done = finishUnlockAttempt(started, at(100));
      expect(done).toEqual({ failures: 9, blockedUntil: null });
      // 다음 사람은 바로 확인할 수 있고, 그 시도가 다시 10번째라 시작하는 동안은 막는다 (동시 검증 상한은 그대로)
      const next = startUnlockAttempt(done, at(200));
      expect(next).toEqual({ next: { failures: 10, blockedUntil: at(200 + 15 * MIN) } });
    });

    it('함께 세어진 다른 시도가 아직 검증 중이어도, 다음 시도가 다시 10에 닿으면 곧바로 막힌다', () => {
      // 8번 틀림 + 검증 중인 시도 1개 + 맞힐 시도 1개 = 10 → 막힘. 맞힌 시도를 빼면 9 (검증 중인 1개는 남는다)
      const done = finishUnlockAttempt(attempts(fresh, t0, 10), at(10));
      expect(done.failures).toBe(9);
      const r = startUnlockAttempt(done, at(20));
      expect('next' in r && r.next.failures).toBe(10);
      // 막혔으므로 그 뒤 시도는 검증까지 가지 않는다
      expect('next' in r && 'blockedForMs' in startUnlockAttempt(r.next, at(30))).toBe(true);
    });

    it('막는 단계는 횟수로 정하므로, 맞힌 시도 때문에 다음 막는 시간이 늘지 않는다 (20번째 → 30분)', () => {
      let s = attempts(fresh, t0, 10);
      const later = at(15 * MIN);
      s = finishUnlockAttempt(attempts(s, later, 10), later); // 20번째(맞힘)가 만든 30분 막힘을 거둔다
      expect(s).toEqual({ failures: 19, blockedUntil: null });
      const r = startUnlockAttempt(s, later);
      expect(r).toEqual({
        next: { failures: 20, blockedUntil: new Date(later.getTime() + 30 * MIN) },
      });
    });

    it('막히지 않은 상태에서 맞히면 횟수만 1 줄고, 이미 지난 막는 시각은 그대로 둔다', () => {
      const expired = { failures: 13, blockedUntil: t0 };
      expect(finishUnlockAttempt(expired, at(MIN))).toEqual({ failures: 12, blockedUntil: t0 });
      expect(finishUnlockAttempt(fresh, t0)).toEqual(fresh); // 0 아래로 내려가지 않는다
    });

    it('뺀 뒤에도 횟수가 10의 배수면 막힘을 남긴다', () => {
      const s = { failures: 11, blockedUntil: at(10 * MIN) };
      expect(finishUnlockAttempt(s, t0)).toEqual({ failures: 10, blockedUntil: at(10 * MIN) });
    });
  });
});
