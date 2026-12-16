import { AppException, ErrorBody } from '../../core/errors';
import { LoginAttemptService } from './login-attempt.service';

describe('LoginAttemptService', () => {
  const now = 1_000_000;

  it('15분 안에 5번 틀리면 거부하고, 15분이 지나면 풀린다', () => {
    const s = new LoginAttemptService();
    for (let i = 0; i < 5; i++) s.acquire(i % 2 ? 'A@example.com' : 'a@example.com', 'ip1', now); // 대소문자는 같은 계정으로 센다
    expect(() => s.acquire('a@example.com', 'ip1', now)).toThrow(/5번 실패해서 잠겼어요/);
    expect(() => s.acquire('a@example.com', 'ip1', now + 15 * 60 * 1000)).not.toThrow();
  });

  it('거부할 때 풀릴 때까지 남은 초를 details[0].retryAfterSeconds로 알려 준다 (올림)', () => {
    const s = new LoginAttemptService();
    for (let i = 0; i < 5; i++) s.acquire('e@example.com', 'ip1', now);
    const bodyAt = (t: number) => {
      try {
        s.acquire('e@example.com', 'ip1', t);
      } catch (e) {
        return (e as AppException).getResponse() as ErrorBody;
      }
      throw new Error('거부되지 않음');
    };
    expect(bodyAt(now).details).toEqual([{ retryAfterSeconds: 15 * 60 }]);
    expect(bodyAt(now + 1500).details).toEqual([{ retryAfterSeconds: 15 * 60 - 1 }]); // 898.5초 → 899
  });

  it('결과가 나오기 전의 시도도 횟수에 들어간다 (확인 단계에서 바로 기록)', () => {
    const s = new LoginAttemptService();
    // 비밀번호 확인 결과를 기다리는 시도 5개가 진행 중인 상태
    for (let i = 0; i < 5; i++) s.acquire('c@example.com', 'ip1', now);
    // 6번째는 앞선 시도의 결과와 관계없이 거부된다
    expect(() => s.acquire('c@example.com', 'ip1', now)).toThrow(/5번 실패해서 잠겼어요/);
  });

  it('성공하면 실패 기록이 지워진다', () => {
    const s = new LoginAttemptService();
    for (let i = 0; i < 4; i++) s.acquire('b@example.com', 'ip1', now);
    s.reset('B@example.com', 'ip1');
    for (let i = 0; i < 5; i++) s.acquire('b@example.com', 'ip1', now);
    expect(() => s.acquire('b@example.com', 'ip1', now)).toThrow(/5번 실패해서 잠겼어요/);
  });

  it('같은 주소의 다른 표기(전각 문자 등)는 같은 계정으로 센다', () => {
    const s = new LoginAttemptService();
    for (let i = 0; i < 5; i++)
      s.acquire(i % 2 ? 'ｈong@example.com' : 'hong@example.com', 'ip1', now);
    expect(() => s.acquire('HONG@example.com', 'ip1', now)).toThrow(/5번 실패해서 잠겼어요/);
  });

  it('판단 전에 서버 오류로 끝난 시도는 release로 되돌려 횟수에 남지 않는다', () => {
    const s = new LoginAttemptService();
    // DB 장애 동안 5번 다시 시도했고, 모두 비밀번호를 확인하기 전에 오류로 끝났다
    for (let i = 0; i < 5; i++) {
      s.acquire('d@example.com', 'ip1', now);
      s.release('d@example.com', 'ip1', now);
    }
    expect(() => s.acquire('d@example.com', 'ip1', now)).not.toThrow();
  });

  it('다른 IP에서 남이 틀린 횟수는 주인의 IP를 막지 않는다. 이메일 전체로는 100번에서 막는다', () => {
    const s = new LoginAttemptService();
    for (let i = 0; i < 5; i++) s.acquire('v@example.com', 'attacker', now);
    expect(() => s.acquire('v@example.com', 'attacker', now)).toThrow(/5번 실패해서 잠겼어요/);
    expect(() => s.acquire('v@example.com', 'owner', now)).not.toThrow();
    // 여러 IP를 돌려 써도 이메일 전체 100번에서 막힌다 (위에서 6번 기록됨: 5 + 주인 1)
    for (let i = 0; i < 94; i++) s.acquire('v@example.com', `ip-${i}`, now);
    expect(() => s.acquire('v@example.com', 'another', now)).toThrow(/5번 실패해서 잠겼어요/);
  });

  it('비밀번호 재설정(origin 없이 reset)은 이 이메일의 모든 IP 기록을 지운다', () => {
    const s = new LoginAttemptService();
    for (let i = 0; i < 5; i++) s.acquire('r@example.com', 'x', now);
    s.reset('r@example.com');
    expect(() => s.acquire('r@example.com', 'x', now)).not.toThrow();
  });
});

describe('LoginAttemptService 잠김 안내', () => {
  const now = 2_000_000;
  it('5번째 실패 뒤 lockedFor가 남은 시간을 주고, 잠김 메일은 창마다 한 번만 허락한다', () => {
    const s = new LoginAttemptService();
    for (let i = 0; i < 4; i++) s.acquire('m@example.com', 'ip', now);
    expect(s.lockedFor('m@example.com', 'ip', now)).toBe(0);
    s.acquire('m@example.com', 'ip', now);
    expect(s.lockedFor('m@example.com', 'ip', now)).toBeGreaterThan(0);
    expect(s.claimLockMail('m@example.com', now)).toBe(true);
    expect(s.claimLockMail('M@example.com', now)).toBe(false);
    s.reset('m@example.com'); // 재설정 완료
    expect(s.claimLockMail('m@example.com', now)).toBe(true);
  });
  it("로그인 뒤 비밀번호 확인('session')의 잠김 문구에는 메일 안내가 없다", () => {
    const s = new LoginAttemptService();
    for (let i = 0; i < 5; i++) s.acquire('n@example.com', 'session', now);
    expect(() => s.acquire('n@example.com', 'session', now)).toThrow(/너무 많이 틀렸어요/);
  });
});
