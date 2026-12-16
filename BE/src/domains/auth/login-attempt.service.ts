// 계정(이메일)별 로그인 실패 횟수 제한.
//
// [IP별 제한만으로 부족한 이유]
//   로그인 API는 IP당 분당 5회로 막혀 있지만(auth.controller.ts), 여러 IP에서 같은 계정의 비밀번호를
//   번갈아 시도하면 IP별 제한에는 걸리지 않는다. 그래서 이메일 기준으로도 실패를 센다.
//
// [규칙]  두 단계로 센다 (15분 창).
//   - (이메일, 어디서) 한 쌍: 5번 틀리면 그 쌍만 막는다. 5번째 실패 때 주인에게 비밀번호 재설정 메일을 한 번 보낸다(auth.service.ts login). '어디서'는 로그인이면 접속 IP, 로그인한 뒤의 현재 비밀번호 확인이면 'session'.
//     이메일 하나만 키로 쓰면, 남의 이메일을 아는 사람이 일부러 5번 틀려 주인의 로그인·비밀번호 변경·탈퇴까지 15분씩 계속 막을 수 있었다.
//     쌍으로 세면 공격자 IP만 막히고 주인은 자기 IP(또는 로그인된 세션)에서 그대로 들어온다.
//   - 이메일 전체: 100번 틀리면 그 이메일을 막는다. 여러 IP를 돌려 쓰는 대입 공격을 막는 느슨한 상한이다.
//   - 가입하지 않은 이메일도 똑같이 센다. 다르게 처리하면 응답 차이로 가입 여부가 드러난다.
//   - 로그인에 성공하면 그 이메일의 실패 기록을 지운다.
//   - 계정을 아예 잠그지 않고 시간이 지나면 풀리게 한다. (남이 일부러 틀려서 주인을 영구히 못 들어오게 하는 것 방지)
//   - 아직 결과가 나오지 않은(검증 중인) 시도도 횟수에 넣는다. 아래 acquire 주석 참고.
//
// [구현]  키별 실패 횟수 제한은 core/common/utils/attempt-limiter.ts를 쓴다.
//   (공유 링크 비밀번호는 링크 수명 동안 DB에 누적하는 다른 규칙이다: domains/share-links/unlock-lockout.ts)
//   여기서는 이메일을 키로 맞추고(가입·로그인과 같은 정규화, canonicalEmail) 429 오류를 만드는 일만 한다.
//
// [저장 위치: 서버 메모리]
//   지금은 API 서버가 1대라 메모리로 충분하다. 서버를 여러 대로 늘리면 Redis로 옮겨야 대수와 관계없이 센다.
import { Injectable } from '@nestjs/common';
import { canonicalEmail } from '../../core/common/utils/account-email';
import { AttemptLimiter } from '../../core/common/utils/attempt-limiter';
import { AppException } from '../../core/errors';

const WINDOW_MS = 15 * 60 * 1000;
export const MAX_FAILURES = 5; // (이메일, 어디서) 한 쌍. 사용자 요청(2026-11-20): 5번 틀리면 잠그고 재설정 메일
const MAX_FAILURES_PER_EMAIL = 100; // 이메일 전체 (IP를 돌려 쓰는 대입 공격)

@Injectable()
export class LoginAttemptService {
  private readonly limiter = new AttemptLimiter(WINDOW_MS, MAX_FAILURES);
  private readonly perEmail = new AttemptLimiter(WINDOW_MS, MAX_FAILURES_PER_EMAIL);
  // 잠김 안내 메일은 이메일마다 잠김 창(15분)에 한 번만 보낸다: 공격자가 계속 틀려도 주인 메일함이 넘치지 않게
  private readonly lockMail = new AttemptLimiter(WINDOW_MS, 1);

  /**
   * 비밀번호를 확인하기 "직전에" 호출한다. 한도를 넘었으면 429, 아니면 이 시도를 실패 1회로 미리 기록한다.
   * 비밀번호가 맞으면 reset으로 기록을 지우고, 틀리면 이미 기록했으므로 따로 할 일이 없다.
   * 실패: 429 TOO_MANY_REQUESTS (details[0].retryAfterSeconds: 풀릴 때까지 남은 초)
   *
   * [retryAfterSeconds를 같이 주는 이유]
   *   다른 429(초대 재발송 간격, 공유 링크 비밀번호)와 같은 모양으로 남은 시간을 숫자로 알려, 프론트가 문구를 해석하지 않고도
   *   "몇 분 뒤 다시 시도" 안내나 버튼 비활성화 시간을 정할 수 있게 한다. 로그인 API는 같은 값을 Retry-After 헤더로도 보낸다
   *   (core/errors/all-exceptions.filter.ts [Retry-After]). 이 정보로 가입 여부가 드러나지는 않는다: 가입하지 않은 이메일도 똑같이 세고 똑같이 응답한다.
   *
   * [왜 확인과 기록을 한 번에 하나]
   *   비밀번호 확인(argon2)은 오래 걸리는 await 연산이다. "한도 확인 → 확인 대기 → 틀리면 기록" 순서면,
   *   같은 이메일로 동시에 들어온 요청이 모두 기록 0인 상태에서 한도 확인을 통과해, 15분에 10번보다 훨씬 많이 확인까지 간다.
   *   확인과 기록을 같은 동기 구간(사이에 await 없음)에서 하면 진행 중인 시도도 횟수에 들어가,
   *   동시에 몇 개가 들어오든 한 구간에 비밀번호 확인까지 가는 시도는 10번을 넘지 않는다. (AttemptLimiter.tryAcquire)
   */
  acquire(email: string, origin: string, now = Date.now()): void {
    // 쌍 먼저: 쌍에서 막히면 이메일 전체 횟수는 올리지 않는다 (막힌 시도로 주인 쪽 상한을 채우지 않게)
    let retryAfterMs = this.limiter.tryAcquire(this.pair(email, origin), now);
    if (retryAfterMs === 0) {
      retryAfterMs = this.perEmail.tryAcquire(this.key(email), now);
      if (retryAfterMs > 0) this.limiter.release(this.pair(email, origin), now);
    }
    if (retryAfterMs > 0) {
      const minutes = Math.ceil(retryAfterMs / 60_000);
      // 초 단위는 올림한다. 내림하면 그 시각에 다시 보내도 아직 막혀 있을 수 있다 (공유 링크 429와 같은 계산)
      const retryAfterSeconds = Math.ceil(retryAfterMs / 1000);
      // 로그인한 뒤의 현재 비밀번호 확인('session')에는 재설정 메일을 보내지 않으므로 메일 안내를 넣지 않는다
      const message =
        origin === 'session'
          ? `비밀번호를 너무 많이 틀렸어요. ${minutes}분 뒤에 다시 시도하거나 비밀번호 찾기를 이용해 주세요.`
          : lockedMessage(minutes);
      throw new AppException('TOO_MANY_REQUESTS', message, [{ retryAfterSeconds }]);
    }
  }

  /**
   * 방금 틀린 시도로 이 (이메일, 어디서) 쌍이 잠겼는지. 잠겼으면 풀릴 때까지 남은 ms, 아니면 0.
   * login이 비밀번호가 틀린 뒤에 불러, 5번째 실패에서 401 대신 잠김 안내(429)와 재설정 메일을 보낸다
   */
  lockedFor(email: string, origin: string, now = Date.now()): number {
    return this.limiter.retryAfterMs(this.pair(email, origin), now);
  }

  /** 이 이메일로 잠김 안내 메일을 보내도 되는지 (잠김 창마다 한 번). 처음이면 true를 주고 기록한다 */
  claimLockMail(email: string, now = Date.now()): boolean {
    return this.lockMail.tryAcquire(this.key(email), now) === 0;
  }

  /** 비밀번호가 맞았을 때 (로그인 성공, 현재 비밀번호 확인 성공, 비밀번호 재설정 완료) */
  reset(email: string, origin?: string): void {
    // 비밀번호 재설정(메일로 본인 증명)은 어디서든 풀리게 origin 없이 부른다: 이메일 전체와 이 이메일의 모든 쌍
    if (origin === undefined) this.limiter.resetPrefix(`${this.key(email)}|`);
    else this.limiter.reset(this.pair(email, origin));
    this.perEmail.reset(this.key(email));
    if (origin === undefined) this.lockMail.reset(this.key(email)); // 재설정으로 풀렸으면 다음 잠김에 다시 알린다
  }

  /**
   * acquire로 미리 기록한 시도를 되돌린다. 비밀번호가 맞는지 틀리는지 판단하기 전에 서버 쪽 오류(DB 장애,
   * 해시 계산 오류 등)로 끝났을 때 부른다. 그런 시도까지 실패로 세면, 장애 동안 다시 시도한 사용자가
   * 장애가 끝난 뒤에도 맞는 비밀번호로 최대 15분 동안 로그인하지 못한다.
   * (DB 장애는 요청하는 쪽이 마음대로 일으킬 수 없으므로, 되돌려도 횟수 제한이 느슨해지지 않는다)
   */
  release(email: string, origin: string, now = Date.now()): void {
    this.limiter.release(this.pair(email, origin), now);
    this.perEmail.release(this.key(email), now);
  }

  private pair(email: string, origin: string): string {
    return `${this.key(email)}|${origin}`;
  }

  // 키는 가입·로그인과 같은 규칙으로 맞춘 이메일 (core/common/utils/account-email.ts의 canonicalEmail).
  // 로그인은 입력(DTO에서 이미 맞춘 값), 현재 비밀번호 확인·재설정은 DB의 이메일로 부르므로, 같은 규칙이어야 같은 계정이 같은 키가 된다.
  private key(email: string): string {
    return canonicalEmail(email);
  }
}

/**
 * 잠김 안내 문구. 가입 여부와 관계없이 같은 문장이다(가입하지 않은 이메일엔 메일이 가지 않지만 문장으로 드러내지 않는다)
 */
export function lockedMessage(minutes: number): string {
  return `로그인을 ${MAX_FAILURES}번 실패해서 잠겼어요. 메일로 비밀번호 재설정 링크를 보냈어요. ${minutes}분 뒤에 다시 시도할 수도 있어요.`;
}
