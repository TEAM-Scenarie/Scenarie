// 비밀번호가 있는 공유 링크의 "열람 토큰". (POST /shared/:token/unlock 이 발급, GET /shared/:token 이 X-Share-Access 헤더로 확인)
//
// [왜 필요한가?]
//   공유 페이지는 파일 URL(10분)이 만료되면 GET /shared/:token 을 다시 부른다. 그때마다 비밀번호를 다시 보내게 하면
//   프론트가 비밀번호를 계속 들고 있어야 하고, 서버도 매번 느린 비밀번호 검증(argon2)을 해야 한다.
//   그래서 비밀번호를 한 번 확인하면 짧은 시간(ACCESS_TTL_SEC) 동안 쓸 수 있는 서명된 토큰을 준다.
//
// [쿠키가 아니라 헤더인 이유]
//   공유 페이지(프론트)와 API의 주소가 달라서, 쿠키를 쓰려면 SameSite=None 등 다른 사이트에서도 실리는 쿠키가 필요하다.
//   헤더로 보내면 프론트가 그 페이지에서만 들고 있다가 버리면 되고, 다른 사이트가 사용자 몰래 실어 보낼 수도 없다.
//
// [형식]  "<만료 유닉스초>.<서명>"   서명 = HMAC-SHA256(비밀키, "share-access:<링크ID>:<만료>:<비밀번호 해시>")
//   - 링크 ID가 들어가서 다른 링크에 쓸 수 없다.
//   - 비밀번호 해시가 들어가서, 비밀번호가 바뀌면(나중에 변경 기능이 생겨도) 이미 준 토큰은 바로 무효가 된다.
//   - 링크의 취소·만료는 토큰과 관계없이 열람할 때마다 DB에서 다시 확인한다.
// DB를 쓰지 않는 순수 함수라 단위 테스트(share-access-token.spec.ts)로 확인한다.
import { createHmac, timingSafeEqual } from 'node:crypto';

/** 열람 토큰 유효 시간: 30분 */
export const ACCESS_TTL_SEC = 30 * 60;

const signature = (secret: string, linkId: string, exp: number, passwordHash: string) =>
  createHmac('sha256', secret)
    .update(`share-access:${linkId}:${exp}:${passwordHash}`)
    .digest('base64url');

/** 열람 토큰 발급 */
export function signShareAccess(
  secret: string,
  link: { publicId: string; passwordHash: string },
  nowSec = Math.floor(Date.now() / 1000),
): { accessToken: string; expiresAt: string } {
  const exp = nowSec + ACCESS_TTL_SEC;
  return {
    accessToken: `${exp}.${signature(secret, link.publicId, exp, link.passwordHash)}`,
    expiresAt: new Date(exp * 1000).toISOString(),
  };
}

/** 서명이 맞고 아직 만료되지 않았으면 true. 형식이 틀리면 false (예외 없음) */
export function verifyShareAccess(
  secret: string,
  link: { publicId: string; passwordHash: string },
  token: string | undefined,
  nowSec = Math.floor(Date.now() / 1000),
): boolean {
  if (!token) return false;
  const m = /^(\d{1,12})\.([A-Za-z0-9_-]{43})$/.exec(token);
  if (!m) return false;
  const exp = Number(m[1]);
  if (exp < nowSec) return false;
  const expected = Buffer.from(signature(secret, link.publicId, exp, link.passwordHash));
  const given = Buffer.from(m[2]);
  // 비교 시간이 내용과 관계없이 일정하게 (signed-url.ts와 같은 이유)
  return expected.length === given.length && timingSafeEqual(expected, given);
}
