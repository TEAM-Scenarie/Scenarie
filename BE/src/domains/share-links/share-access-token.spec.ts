// 공유 링크 열람 토큰 (share-access-token.ts) 단위 테스트
import { ACCESS_TTL_SEC, signShareAccess, verifyShareAccess } from './share-access-token';

describe('share access token', () => {
  const secret = 's'.repeat(40);
  const link = { publicId: '01JSHARE0000000000000000AA', passwordHash: '$argon2id$v=19$abc' };
  const now = 1_800_000_000;

  it('발급한 토큰은 만료 전까지 그 링크에서만 통한다', () => {
    const { accessToken, expiresAt } = signShareAccess(secret, link, now);
    expect(new Date(expiresAt).getTime()).toBe((now + ACCESS_TTL_SEC) * 1000);
    expect(verifyShareAccess(secret, link, accessToken, now)).toBe(true);
    expect(verifyShareAccess(secret, link, accessToken, now + ACCESS_TTL_SEC)).toBe(true);
    expect(verifyShareAccess(secret, link, accessToken, now + ACCESS_TTL_SEC + 1)).toBe(false);
    expect(verifyShareAccess(secret, { ...link, publicId: 'OTHER' }, accessToken, now)).toBe(false);
  });

  it('비밀번호(해시)가 바뀌거나 비밀키가 다르면 통하지 않는다', () => {
    const { accessToken } = signShareAccess(secret, link, now);
    expect(verifyShareAccess(secret, { ...link, passwordHash: 'new' }, accessToken, now)).toBe(
      false,
    );
    expect(verifyShareAccess('x'.repeat(40), link, accessToken, now)).toBe(false);
  });

  it('만료 시각을 바꾸거나 형식이 틀린 토큰은 거절한다', () => {
    const { accessToken } = signShareAccess(secret, link, now);
    const [, sig] = accessToken.split('.');
    expect(verifyShareAccess(secret, link, `${now + 999_999}.${sig}`, now)).toBe(false);
    for (const bad of [undefined, '', 'abc', `${now}.`, `${now}.${sig}x`, `-1.${sig}`]) {
      expect(verifyShareAccess(secret, link, bad, now)).toBe(false);
    }
  });
});
