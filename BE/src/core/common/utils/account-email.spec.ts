// 계정 이메일 정규화·형식 검사 (account-email.ts) 단위 테스트
import { canonicalEmail, isAccountEmail } from './account-email';

describe('canonicalEmail', () => {
  it('앞뒤 공백을 지우고 소문자로 맞춘다 (ASCII 주소는 그 외에 바뀌지 않는다)', () => {
    expect(canonicalEmail('  Test.User+tag@Example.COM ')).toBe('test.user+tag@example.com');
  });

  it('전각 문자처럼 같은 글자의 다른 표기는 기본 글자로 바꿔 같은 주소가 된다', () => {
    expect(canonicalEmail('ｈong@ｇmail.com')).toBe('hong@gmail.com');
    expect(canonicalEmail('　a@b.com')).toBe('a@b.com'); // 전각 공백도 지워진다
  });

  it('악센트 글자는 다른 글자로 남는다 (같은 주소로 합치지 않는다)', () => {
    expect(canonicalEmail('hóng@gmail.com')).not.toBe('hong@gmail.com');
  });
});

describe('isAccountEmail', () => {
  it('일반 주소와 한글 도메인 주소는 받는다', () => {
    expect(isAccountEmail('hong@gmail.com')).toBe(true);
    expect(isAccountEmail('a.b+c@sub.example.co.kr')).toBe(true);
    expect(isAccountEmail('user@한국.kr')).toBe(true);
  });

  it('@ 앞부분에 ASCII가 아닌 글자가 있으면 받지 않는다', () => {
    expect(isAccountEmail('hóng@gmail.com')).toBe(false);
    expect(isAccountEmail('홍길동@example.com')).toBe(false);
  });

  it('보이지 않는 글자가 들어간 주소는 위치와 관계없이 받지 않는다', () => {
    expect(isAccountEmail('vic​tim@gmail.com')).toBe(false);
    expect(isAccountEmail('hong@gm​ail.com')).toBe(false);
    expect(isAccountEmail('hong@gm­ail.com')).toBe(false);
    expect(isAccountEmail('hong‍@gmail.com')).toBe(false);
  });

  it('짝이 맞지 않는 서로게이트가 든 값은 예외(URIError) 없이 false다', () => {
    const lone = String.fromCharCode(0xd800);
    for (const value of [`a${lone}b@example.com`, `hong@ex${lone}ample.com`, lone]) {
      expect(() => isAccountEmail(value)).not.toThrow();
      expect(isAccountEmail(value)).toBe(false);
    }
  });

  it('이메일 형식이 아니거나 문자열이 아니면 받지 않는다', () => {
    expect(isAccountEmail('not-an-email')).toBe(false);
    expect(isAccountEmail('a@')).toBe(false);
    expect(isAccountEmail(123)).toBe(false);
  });
});
