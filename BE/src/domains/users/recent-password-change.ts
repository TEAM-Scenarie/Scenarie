// "방금 이 세션에서 비밀번호를 바꿨다"는 기록. 비밀번호 변경 버튼을 두 번 누른 경우를 로그아웃과 구분하는 데 쓴다.
//
// [왜 필요한가]
//   비밀번호 변경(PATCH /me/password)·설정(POST /me/password)은 성공하면 tokenVersion을 올리고 모든 세션을 끊은 뒤,
//   요청한 기기에만 새 세션을 준다. 같은 탭에서 버튼을 두 번 누르면 두 번째 요청은 첫 요청이 끊은 "옛 Access Token"을 들고 온다.
//   그러면 로그인 확인(jwt-auth.guard.ts)이나 변경 트랜잭션(user.service.ts changePassword)이 401 UNAUTHORIZED로 거절하고,
//   프론트는 401을 받으면 로그인 화면으로 보내므로, 첫 요청이 성공해 새 토큰을 받았는데도 사용자가 로그아웃된다.
//   그래서 "같은 세션이 방금(RECENT_PASSWORD_CHANGE_MS 안에) 비밀번호를 바꿔서 이 토큰이 낡았다"는 경우만 골라
//   401 대신 409 PASSWORD_ALREADY_CHANGED로 답한다 (password-changed.filter.ts). 프론트는 이 409에서 로그아웃하지 않는다.
//
// [보안: 낡은 토큰은 그대로 거절된다]
//   이 기록은 오류의 종류(401 → 409)만 바꾼다. 요청은 여전히 실패하고, 낡은 토큰으로 할 수 있는 일은 없다.
//   다른 API에는 적용하지 않으므로 낡은 토큰으로 부른 다른 요청은 지금처럼 401이다.
//   409가 알려 주는 것은 "이 토큰의 세션이 방금 비밀번호를 바꿨다"뿐인데, 그 토큰을 가진 쪽(바로 그 탭)이 이미 아는 사실이다.
//   기록과 맞는지 확인하는 값은 서명이 확인된 Access Token의 사용자·세션·토큰 버전이라, 다른 세션의 토큰이나 위조한 토큰은
//   맞지 않는다.
//
// [기록하는 시점: 변경 트랜잭션 안, 커밋 직전]
//   두 번째 요청이 변경 트랜잭션의 사용자 행 잠금을 기다리고 있다가, 첫 요청이 커밋하는 즉시 이어서 실행될 수 있다.
//   커밋 뒤에 기록하면 그 사이에 두 번째 요청이 기록을 보지 못하고 401로 끝날 수 있어서, 커밋 전에 기록하고
//   트랜잭션이 실패하면 지운다 (forget).
//
// [저장 위치: 서버 메모리]
//   로그인 실패 횟수 제한(domains/auth/login-attempt.service.ts)과 같이, 지금은 API 서버가 1대라 메모리로 충분하다.
//   서버를 여러 대로 늘리면 두 요청이 다른 서버로 갈 수 있다. 그때는 기록을 Redis로 옮겨야 하고, 옮기기 전까지는
//   다른 서버로 간 두 번째 요청이 지금처럼 401을 받는다 (보안상 문제는 없고 안내만 덜 정확해진다).

// "방금"으로 보는 시간. 두 번 누름·응답이 늦어 다시 누름을 덮을 만큼만 둔다.
// 길게 두면 오래 열어 둔 탭의 낡은 토큰도 409를 받아, 로그아웃 처리가 그만큼 늦어진다.
export const RECENT_PASSWORD_CHANGE_MS = 10_000;

interface Entry {
  sessionId: string; // 비밀번호를 바꾼 요청의 세션 (그 요청 Access Token의 sid)
  version: number; // 바꾼 뒤의 tokenVersion
  at: number; // 기록한 시각 (ms)
}

export class RecentPasswordChanges {
  // 키: 사용자 공개 ID (Access Token의 sub)
  private readonly entries = new Map<string, Entry>();

  /** 비밀번호 변경·설정 트랜잭션 안에서, tokenVersion을 올린 직후에 부른다 */
  record(publicId: string, sessionId: string, version: number, now = Date.now()): void {
    this.prune(now);
    this.entries.set(publicId, { sessionId, version, at: now });
  }

  /** 기록한 트랜잭션이 실패(롤백)했을 때 그 기록을 지운다. 그 사이 더 새 기록이 생겼으면 그대로 둔다 */
  forget(publicId: string, version: number): void {
    if (this.entries.get(publicId)?.version === version) this.entries.delete(publicId);
  }

  /**
   * 이 Access Token(사용자·세션·토큰 버전)이 "같은 세션의 방금 전 비밀번호 변경" 때문에 낡은 것인지.
   * 토큰 버전이 정확히 한 단계 낮아야 한다 (그 뒤에 다른 이유로 버전이 또 올랐으면 이 변경 때문만은 아니다).
   */
  matches(publicId: string, sessionId: string, tokenVersion: number, now = Date.now()): boolean {
    const e = this.entries.get(publicId);
    return (
      !!e &&
      e.sessionId === sessionId &&
      e.version === tokenVersion + 1 &&
      now - e.at <= RECENT_PASSWORD_CHANGE_MS
    );
  }

  /** 시간이 지난 기록을 지운다 (기록할 때마다. 남는 기록은 최근 10초 동안 비밀번호를 바꾼 사용자 수만큼뿐이다) */
  private prune(now: number): void {
    for (const [key, e] of this.entries) {
      if (now - e.at > RECENT_PASSWORD_CHANGE_MS) this.entries.delete(key);
    }
  }
}
