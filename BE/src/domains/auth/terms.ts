// 서비스 이용약관·개인정보 수집·이용 동의. (가입 두 경로가 같이 쓴다)
//
// [어디서 받나]
//   1) 이메일 가입      : POST /auth/signup의 agreeTerms·agreePrivacy (auth.schema.ts TermsConsentDto)
//   2) 구글로 처음 가입 : 콜백에서 바로 계정을 만들지 않고 동의 화면을 거친 뒤 POST /auth/oauth/complete-signup (oauth.service.ts)
//   두 경로 모두 둘 다 true여야만 계정을 만든다. 개인정보 수집·이용 동의는 약관과 따로 받는 것이 국내 관례(개인정보 보호법)라 필드를 나눈다.
// [무엇을 남기나]
//   동의한 시각 둘과 약관 판(TERMS_VERSION). 나중에 약관을 바꾸면 "옛 판에 동의한 사람"을 골라 다시 동의를 받을 수 있게 하려는 것이다.

/**
 * 지금 약관 판. 약관 문서를 바꾸면 이 값을 올린다 (날짜 형식).
 * schema.prisma의 User.termsVersion 기본값도 같은 값이어야 한다 (테스트 준비 데이터용 기본값)
 */
export const TERMS_VERSION = '2026-11-11';

/** 가입할 때 users 행에 넣는 동의 기록. 두 동의를 같은 요청에서 받으므로 시각도 같다 */
export function consentData(now = new Date()) {
  return { termsAgreedAt: now, privacyAgreedAt: now, termsVersion: TERMS_VERSION };
}
