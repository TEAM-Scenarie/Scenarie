// 키별 실패 횟수 제한 (attempt-limiter.ts) 단위 테스트
import { AttemptLimiter } from './attempt-limiter';

describe('AttemptLimiter', () => {
  const WINDOW = 15 * 60_000;
  const now = 1_000_000;

  it('구간 안에서 정해진 횟수만큼 틀리면 구간이 끝날 때까지 막는다', () => {
    const l = new AttemptLimiter(WINDOW, 3);
    l.recordFailure('a', now);
    l.recordFailure('a', now + 1);
    expect(l.retryAfterMs('a', now + 2)).toBe(0);
    l.recordFailure('a', now + 2);
    expect(l.retryAfterMs('a', now + 3)).toBe(WINDOW - 3);
    expect(l.retryAfterMs('b', now + 3)).toBe(0); // 다른 키는 따로 센다
    expect(l.retryAfterMs('a', now + WINDOW)).toBe(0); // 구간이 지나면 풀린다
  });

  it('구간이 지난 뒤의 실패는 처음부터 다시 센다', () => {
    const l = new AttemptLimiter(WINDOW, 2);
    l.recordFailure('a', now);
    l.recordFailure('a', now + WINDOW + 1);
    expect(l.retryAfterMs('a', now + WINDOW + 2)).toBe(0);
  });

  it('성공하면 기록을 지운다', () => {
    const l = new AttemptLimiter(WINDOW, 1);
    l.recordFailure('a', now);
    expect(l.retryAfterMs('a', now)).toBeGreaterThan(0);
    l.reset('a');
    expect(l.retryAfterMs('a', now)).toBe(0);
  });

  it('tryAcquire는 확인과 함께 시도를 기록해서, 결과를 기다리는 시도도 횟수에 들어간다', () => {
    const l = new AttemptLimiter(WINDOW, 3);
    // 결과가 나오기 전에 연달아 시작해도 정해진 횟수까지만 시작할 수 있다
    expect(l.tryAcquire('a', now)).toBe(0);
    expect(l.tryAcquire('a', now)).toBe(0);
    expect(l.tryAcquire('a', now)).toBe(0);
    expect(l.tryAcquire('a', now + 1)).toBe(WINDOW - 1);
    expect(l.tryAcquire('b', now + 1)).toBe(0); // 다른 키는 따로 센다
    // 성공해서 지우면 다시 시작할 수 있다
    l.reset('a');
    expect(l.tryAcquire('a', now + 2)).toBe(0);
    // 막혀 있을 때의 시도는 기록을 늘리지 않는다 (구간이 끝나면 처음부터)
    const m = new AttemptLimiter(WINDOW, 1);
    expect(m.tryAcquire('a', now)).toBe(0);
    expect(m.tryAcquire('a', now + 10)).toBeGreaterThan(0);
    expect(m.tryAcquire('a', now + WINDOW)).toBe(0);
  });

  it('release는 미리 기록한 시도 하나만 되돌린다 (판단 전에 서버 오류로 끝난 시도)', () => {
    const l = new AttemptLimiter(WINDOW, 2);
    expect(l.tryAcquire('a', now)).toBe(0);
    expect(l.tryAcquire('a', now)).toBe(0);
    expect(l.tryAcquire('a', now)).toBeGreaterThan(0); // 진행 중인 시도 2개로 한도
    l.release('a', now); // 하나가 오류로 끝남
    expect(l.tryAcquire('a', now)).toBe(0); // 한 번 더 시도할 수 있다
    expect(l.tryAcquire('a', now)).toBeGreaterThan(0);
    // 기록이 없거나 구간이 끝난 뒤의 release는 아무것도 바꾸지 않는다
    l.release('b', now);
    l.release('a', now + WINDOW);
    expect(l.retryAfterMs('a', now + 1)).toBeGreaterThan(0);
  });

  it('기록 수 상한: 만료된 기록을 앞에서부터 지우고, 그래도 넘으면 가장 오래된 기록을 버린다', () => {
    const l = new AttemptLimiter(WINDOW, 1, 3);
    l.recordFailure('a', now);
    l.recordFailure('b', now + 1);
    l.recordFailure('c', now + 2);
    // 살아 있는 기록이 상한(3)을 넘으면 가장 먼저 넣은 a가 밀려난다
    l.recordFailure('d', now + 3);
    expect(l.retryAfterMs('a', now + 4)).toBe(0);
    expect(l.retryAfterMs('b', now + 4)).toBeGreaterThan(0);
    expect(l.retryAfterMs('d', now + 4)).toBeGreaterThan(0);
    // 구간이 끝난 키를 다시 기록하면 맨 뒤로 가서, 만료된 b·c보다 늦게 지워진다
    l.recordFailure('b', now + WINDOW + 10);
    expect(l.retryAfterMs('b', now + WINDOW + 11)).toBeGreaterThan(0);
    l.recordFailure('e', now + WINDOW + 12);
    l.recordFailure('f', now + WINDOW + 13);
    expect(l.retryAfterMs('b', now + WINDOW + 14)).toBeGreaterThan(0);
  });
});
