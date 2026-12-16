// 예약 이메일 도메인·탈퇴 익명 주소 (reserved-email.ts) 단위 테스트
import { isReservedEmailDomain, withdrawnEmail } from './reserved-email';

describe('isReservedEmailDomain', () => {
  it('.invalid 최상위 도메인 주소는 대소문자와 관계없이 예약 도메인이다', () => {
    expect(isReservedEmailDomain('withdrawn+01abc@deleted.invalid')).toBe(true);
    expect(isReservedEmailDomain('a@Example.INVALID')).toBe(true);
    expect(isReservedEmailDomain('a@invalid')).toBe(true);
  });

  it('일반 도메인은 예약 도메인이 아니다 (이름에 invalid가 들어가도)', () => {
    expect(isReservedEmailDomain('a@example.com')).toBe(false);
    expect(isReservedEmailDomain('a@invalid.com')).toBe(false);
    expect(isReservedEmailDomain('a@notinvalid')).toBe(false);
    expect(isReservedEmailDomain('a.invalid@example.com')).toBe(false);
  });
});

describe('withdrawnEmail', () => {
  it('publicId를 담고, 부를 때마다 다른 예약 도메인 주소를 만든다', () => {
    const a = withdrawnEmail('01JBTEST');
    const b = withdrawnEmail('01JBTEST');
    expect(a).toMatch(/^withdrawn\+01JBTEST\.[A-Za-z0-9_-]{12}@deleted\.invalid$/);
    expect(a).not.toBe(b);
    expect(isReservedEmailDomain(a)).toBe(true);
  });
});
