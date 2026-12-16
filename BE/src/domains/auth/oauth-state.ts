// 소셜 로그인 state 쿠키(oauth_state) 값을 만들고 읽는 순수 함수. (oauth.controller.ts, users/me.controller.ts)
//
// [쿠키 값 모양]
//   로그인 : "<제공자>.<state>"                예) google.Xy3...
//   연결   : "<제공자>.<state>.<연결 티켓>"    예) google.Xy3....eyJhbGciOi...(JWT, 점 2개 포함)
//   state는 base64url이라 점(.)이 없고, 연결 티켓은 JWT(점으로 나뉜 3부분)라서 점 개수로 둘을 구분할 수 있다.
//
// [연결 티켓을 쿠키에 담는 이유]
//   로그인 상태에서 구글 계정을 연결할 때(POST /me/providers/google), 콜백은 구글이 브라우저를 돌려보내는 페이지 이동이라
//   Authorization 헤더가 없다. 그래서 "누가 시작한 연결인지"를 시작할 때 서버가 서명한 티켓(JWT)으로 쿠키에 담아 둔다.
//   쿠키는 HttpOnly라 스크립트가 읽거나 바꿀 수 없고, 티켓은 서명돼 있어 내용을 바꾸면 검증에서 거부된다 (oauth.service.ts).
//   state 값도 티켓 안에 같이 서명해서, 다른 연결 시도의 티켓과 섞어 쓸 수 없게 한다.

export interface OAuthStateCookie {
  provider: string;
  state: string;
  linkTicket?: string; // 있으면 "로그인 중 계정 연결" 흐름
}

export function formatOAuthState(provider: string, state: string, linkTicket?: string): string {
  return linkTicket ? `${provider}.${state}.${linkTicket}` : `${provider}.${state}`;
}

/** 쿠키 값 → 구성 요소. 모양이 맞지 않으면 null (콜백에서 OAUTH_STATE_MISMATCH로 처리) */
export function parseOAuthState(value: string | undefined): OAuthStateCookie | null {
  if (!value) return null;
  const parts = value.split('.');
  if (parts.some((p) => p === '')) return null;
  if (parts.length === 2) return { provider: parts[0], state: parts[1] };
  if (parts.length === 5) {
    return { provider: parts[0], state: parts[1], linkTicket: parts.slice(2).join('.') };
  }
  return null;
}
