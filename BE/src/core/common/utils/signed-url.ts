// 파일 다운로드용 "만료형 서명 URL"의 서명 생성·검증. (기능 명세 D-3: 권한 확인 후 10분짜리 URL)
//
// [왜 서명 URL을 쓰나?]
//   <img src="...">나 브라우저 다운로드는 Authorization 헤더를 붙일 수 없다.
//   그래서 권한 확인은 URL을 발급할 때(로그인 필요) 하고,
//   URL 자체에 "이 파일을, 이 시각까지 열어도 된다"는 서명을 넣어 둔다.
//
//   서명 = HMAC-SHA256(비밀키, JSON 배열 ["파일ID", "종류", 만료시각])
//   비밀키를 모르면 서명을 만들 수 없으므로, 파일 ID나 만료 시각을 바꾸면 검증에 실패한다.
//   [왜 ':'로 잇지 않고 JSON 배열인가]  값 안에 구분자(':')가 들어가면 경계가 모호해진다.
//     예) 파일ID "a:b" + 종류 "c"와 파일ID "a" + 종류 "b:c"가 같은 문자열 "a:b:c:…"가 되어, 한 서명이 둘 다에 맞는다.
//     JSON 배열은 각 값을 따옴표·이스케이프로 감싸므로 서로 다른 값 조합이 같은 문자열이 될 수 없다.
import { createHmac, timingSafeEqual } from 'node:crypto';

export interface SignedFileRef {
  fileId: string; // files.public_id
  variant: string; // 'original' | 'thumbnail'
  expiresAt: number; // 유닉스 시각(초)
}

// 서명 URL 유효 시간: 10분 (기능 명세 D-3). 발급(domains/files/file.service.ts)과 검증이 같은 값을 쓴다
export const DOWNLOAD_URL_TTL_SEC = 10 * 60;
// 서버 여러 대의 시계가 조금씩 어긋나도 방금 발급한 URL이 거절되지 않게 두는 여유
const CLOCK_SKEW_SEC = 60;
// 만료 시각을 이 단위(5분)로 올려 맞춘다 (#20). 그러면 같은 파일을 5분 안에 다시 받아도 URL(exp·sig)이 같아서
// 브라우저가 캐시한 이미지를 그대로 쓴다. 매초 바뀌던 예전 방식은 화면을 다시 볼 때마다 이미지를 새로 받았다.
// 그 대가로 URL은 최대 TTL + 5분(15분)까지 유효하다 — 검증(verifyFileRef)의 상한도 그만큼 넓힌다
export const EXPIRY_BUCKET_SEC = 5 * 60;

/** 지금 발급할 서명 URL의 만료 시각(초). 5분 단위로 올림 + TTL → 지금부터 10~15분 뒤 */
export const bucketedExpiry = (nowSec = Math.floor(Date.now() / 1000)): number =>
  Math.ceil(nowSec / EXPIRY_BUCKET_SEC) * EXPIRY_BUCKET_SEC + DOWNLOAD_URL_TTL_SEC;

const payload = (ref: SignedFileRef) => JSON.stringify([ref.fileId, ref.variant, ref.expiresAt]);

export function signFileRef(ref: SignedFileRef, secret: string): string {
  return createHmac('sha256', secret).update(payload(ref)).digest('base64url');
}

/**
 * 서명이 맞고 아직 만료되지 않았으면 true.
 * 만료 시각이 "지금 + 유효 시간"보다 먼 URL도 거절한다. 이 서버는 그런 URL을 발급하지 않으므로,
 * 혹시 서명 키가 새거나 잘못 설정되었을 때 아주 먼 만료 시각을 넣은 URL이 영구히 쓰이는 일을 막는다.
 */
export function verifyFileRef(
  ref: SignedFileRef,
  signature: string,
  secret: string,
  nowSec = Math.floor(Date.now() / 1000),
): boolean {
  if (ref.expiresAt < nowSec) return false;
  if (ref.expiresAt > nowSec + DOWNLOAD_URL_TTL_SEC + EXPIRY_BUCKET_SEC + CLOCK_SKEW_SEC)
    return false;
  const expected = Buffer.from(signFileRef(ref, secret));
  const given = Buffer.from(signature);
  // timingSafeEqual: 비교 시간이 내용과 관계없이 일정해서, 응답 시간으로 서명을 한 글자씩 맞혀보는 공격을 막는다
  return expected.length === given.length && timingSafeEqual(expected, given);
}
