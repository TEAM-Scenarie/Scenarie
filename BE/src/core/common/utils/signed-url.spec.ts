import {
  bucketedExpiry,
  DOWNLOAD_URL_TTL_SEC,
  EXPIRY_BUCKET_SEC,
  signFileRef,
  verifyFileRef,
} from './signed-url';

describe('signed-url', () => {
  const secret = 'test-secret-test-secret-test-secret';
  const ref = { fileId: '01FILE', variant: 'original', expiresAt: 2_000_000_000 };
  const now = ref.expiresAt - DOWNLOAD_URL_TTL_SEC; // 방금 발급한 URL

  it('같은 값으로 만든 서명은 통과한다', () => {
    expect(verifyFileRef(ref, signFileRef(ref, secret), secret, now)).toBe(true);
  });

  it('파일 ID·종류·만료 시각을 바꾸면 실패한다', () => {
    const sig = signFileRef(ref, secret);
    expect(verifyFileRef({ ...ref, fileId: '01OTHER' }, sig, secret, now)).toBe(false);
    expect(verifyFileRef({ ...ref, variant: 'thumbnail' }, sig, secret, now)).toBe(false);
    expect(verifyFileRef({ ...ref, expiresAt: ref.expiresAt + 3600 }, sig, secret, now)).toBe(
      false,
    );
  });

  it('만료되었거나 비밀키가 다르면 실패한다', () => {
    const sig = signFileRef(ref, secret);
    expect(verifyFileRef(ref, sig, secret, ref.expiresAt + 1)).toBe(false);
    expect(verifyFileRef(ref, sig, 'another-secret-another-secret-xx', now)).toBe(false);
  });

  it('만료 시각이 유효 시간(10분)보다 먼 URL은 서명이 맞아도 거절한다', () => {
    const far = { ...ref, expiresAt: 9_999_999_999 };
    expect(verifyFileRef(far, signFileRef(far, secret), secret, now)).toBe(false);
    // 서버 사이 시계 차이 정도(1분 이내)는 허용한다
    // 5분 단위 올림(EXPIRY_BUCKET_SEC)과 서버 사이 시계 차이(1분 이내)까지는 허용한다
    const skewed = { ...ref, expiresAt: now + DOWNLOAD_URL_TTL_SEC + EXPIRY_BUCKET_SEC + 60 };
    expect(verifyFileRef(skewed, signFileRef(skewed, secret), secret, now)).toBe(true);
    const beyond = { ...ref, expiresAt: now + DOWNLOAD_URL_TTL_SEC + EXPIRY_BUCKET_SEC + 61 };
    expect(verifyFileRef(beyond, signFileRef(beyond, secret), secret, now)).toBe(false);
  });

  it('값 안에 구분자가 들어 있어도 다른 파일ID·종류 조합에 같은 서명이 맞지 않는다', () => {
    const a = { ...ref, fileId: 'a:b', variant: 'c' };
    const b = { ...ref, fileId: 'a', variant: 'b:c' };
    expect(verifyFileRef(b, signFileRef(a, secret), secret, now)).toBe(false);
    expect(verifyFileRef(a, signFileRef(a, secret), secret, now)).toBe(true);
  });

  it('만료 시각은 5분 단위로 맞춰져 5분 안의 발급은 같은 URL이 되고, 늘 지금부터 10~15분 뒤다 (#20)', () => {
    const t = 1_800_000_100; // 5분 경계에서 100초 지난 시각
    const first = bucketedExpiry(t);
    expect(bucketedExpiry(t + 150)).toBe(first); // 같은 5분 안 → 같은 만료 → 같은 서명·URL (브라우저 캐시)
    expect(first - t).toBeGreaterThanOrEqual(DOWNLOAD_URL_TTL_SEC);
    expect(first - t).toBeLessThanOrEqual(DOWNLOAD_URL_TTL_SEC + EXPIRY_BUCKET_SEC);
    const r = { ...ref, expiresAt: first };
    expect(verifyFileRef(r, signFileRef(r, secret), secret, t)).toBe(true); // 막 발급한 URL은 검증을 통과한다
  });
});
