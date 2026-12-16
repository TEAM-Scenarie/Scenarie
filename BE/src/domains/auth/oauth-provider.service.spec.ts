// 제공자 이메일 정리 (oauth-provider.service.ts의 profileEmail) 단위 테스트
import { challengeOf, profileEmail } from './oauth-provider.service';

describe('profileEmail', () => {
  it('가입·로그인과 같은 규칙으로 맞춘다 (공백·대소문자·전각 문자)', () => {
    expect(profileEmail(' User@Example.COM ')).toBe('user@example.com');
    expect(profileEmail('ｕser@example.com')).toBe('user@example.com');
  });

  it('계정 이메일로 받을 수 없는 주소는 이메일을 받지 못한 것(null)으로 본다', () => {
    expect(profileEmail('úser@example.com')).toBeNull();
    expect(profileEmail('us​er@example.com')).toBeNull();
    expect(profileEmail('not-an-email')).toBeNull();
  });

  it('이메일이 없으면 null', () => {
    expect(profileEmail(undefined)).toBeNull();
    expect(profileEmail(null)).toBeNull();
    expect(profileEmail('')).toBeNull();
  });
});

describe('challengeOf (PKCE S256)', () => {
  it('RFC 7636 부록 B의 예시 값과 같다', () => {
    expect(challengeOf('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk')).toBe(
      'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
    );
  });
});
