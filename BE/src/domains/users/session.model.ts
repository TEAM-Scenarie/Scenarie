// 로그인된 기기(세션) 목록 API(GET /me/sessions)의 응답 모양.
//
// [세션 = refresh 토큰 family 하나]
//   로그인 한 번이 family 하나를 만들고, 재발급(회전)할 때마다 같은 family에 새 토큰이 쌓인다 (auth/token.service.ts).
//   그래서 family 하나가 "로그인된 기기 하나"다. 아직 살아 있는(폐기·만료되지 않은) 토큰이 있는 family만 보여준다.
//
// [내보내지 않는 것]
//   토큰 원문·해시, refresh_tokens의 내부 PK는 내보내지 않는다.
//   id에는 familyId를 쓴다. newPublicId()로 만든 ULID라 다른 public_id들과 같은 공개용 식별자이고,
//   이 값만으로는 토큰을 만들거나 세션을 이어 쓸 수 없다. (로그아웃 API도 로그인한 본인의 세션만 찾는다)

/** 로그인된 기기 하나 */
export interface SessionView {
  id: string; // 세션 ID (refresh family, ULID). DELETE /me/sessions/:id 에 쓴다
  device: string; // "Chrome · Windows" 같은 기기 이름 (auth/user-agent.ts). 모르면 "알 수 없는 기기"
  userAgent: string | null; // 마지막으로 쓴 User-Agent 원문 (자세히 보기용)
  ip: string | null; // 마지막으로 쓴 IP
  createdAt: string; // 이 기기에서 로그인한 시각
  lastUsedAt: string; // 마지막으로 토큰을 재발급한 시각 (= 최근 사용). 로그인 직후면 createdAt과 같다
  current: boolean; // 지금 이 요청을 보낸 기기인지
}

/** DELETE /me/sessions 응답 */
export interface RevokedSessions {
  revoked: number; // 로그아웃시킨 기기 수 (지금 기기 제외)
}
