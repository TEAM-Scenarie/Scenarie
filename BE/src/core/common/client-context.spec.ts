import { parseClientId } from './client-context';

describe('parseClientId (X-Client-Id 검사)', () => {
  it('uuid 모양은 그대로', () => {
    expect(parseClientId('3f2b1c9e-8a7d-4e6f-9b0a-1c2d3e4f5a6b')).toBe(
      '3f2b1c9e-8a7d-4e6f-9b0a-1c2d3e4f5a6b',
    );
  });
  it('없음·배열·이상한 글자·너무 짧거나 긴 값은 null', () => {
    expect(parseClientId(undefined)).toBeNull();
    expect(parseClientId(['a', 'b'])).toBeNull();
    expect(parseClientId('abc\ndefghij')).toBeNull();
    expect(parseClientId('short')).toBeNull();
    expect(parseClientId('a'.repeat(65))).toBeNull();
  });
});
