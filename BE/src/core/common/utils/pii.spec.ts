import { isSealed, openPii, piiIndex, sealPii } from './pii';

describe('pii', () => {
  const env = { ...process.env };
  afterEach(() => (process.env = { ...env }));

  it('암호화한 값은 원문과 다르고 다시 풀린다', () => {
    process.env.PII_SECRET_KEY = 'a'.repeat(64);
    const s = sealPii('010-1234-5678');
    expect(s).not.toContain('1234');
    expect(isSealed(s)).toBe(true);
    expect(openPii(s)).toBe('010-1234-5678');
  });

  it('null과 암호화되지 않은 값은 그대로', () => {
    expect(sealPii(null)).toBeNull();
    expect(openPii(null)).toBeNull();
    expect(openPii('010-1234-5678')).toBe('010-1234-5678');
  });

  it('키를 바꾸면 옛 키(PII_SECRET_KEY_OLD)로 푼다', () => {
    process.env.PII_SECRET_KEY = 'a'.repeat(64);
    const s = sealPii('홍길동');
    process.env.PII_SECRET_KEY = 'b'.repeat(64);
    expect(() => openPii(s)).toThrow();
    process.env.PII_SECRET_KEY_OLD = 'a'.repeat(64);
    expect(openPii(s)).toBe('홍길동');
  });

  it('색인은 대소문자·앞뒤 공백과 상관없이 같고, 다른 값이면 다르다', () => {
    process.env.PII_INDEX_KEY = 'c'.repeat(64);
    expect(piiIndex(' Me@Studio.kr ')).toBe(piiIndex('me@studio.kr'));
    expect(piiIndex('me@studio.kr')).not.toBe(piiIndex('you@studio.kr'));
    expect(piiIndex('me@studio.kr')).toMatch(/^[0-9a-f]{64}$/);
  });
});
