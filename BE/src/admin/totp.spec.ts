import {
  base32Decode,
  base32Encode,
  hotp,
  openSecret,
  otpauthUri,
  sealSecret,
  totpAt,
  totpStep,
  verifyTotp,
} from './totp';

// RFC 6238 부록 B의 SHA1 시험값: 비밀값 '12345678901234567890'(ASCII), 8자리
const RFC_SECRET = Buffer.from('12345678901234567890', 'ascii');
const RFC_VECTORS: [number, string][] = [
  [59, '94287082'],
  [1111111109, '07081804'],
  [1111111111, '14050471'],
  [1234567890, '89005924'],
  [2000000000, '69279037'],
  [20000000000, '65353130'],
];

describe('TOTP (RFC 6238)', () => {
  it.each(RFC_VECTORS)('시각 %d초 → %s (RFC 시험값)', (sec, code) => {
    expect(totpAt(RFC_SECRET, sec * 1000, 8)).toBe(code);
  });

  it('RFC 4226 HOTP 시험값 (6자리)', () => {
    const want = ['755224', '287082', '359152', '969429', '338314'];
    want.forEach((code, i) => expect(hotp(RFC_SECRET, i)).toBe(code));
  });

  it('base32는 RFC 4648 예시와 같고 되돌릴 수 있다', () => {
    expect(base32Encode(Buffer.from('foobar'))).toBe('MZXW6YTBOI');
    expect(base32Decode('MZXW6YTBOI').toString()).toBe('foobar');
    expect(base32Decode('mzxw 6ytb oi==').toString()).toBe('foobar');
  });

  it('앞뒤 한 칸(30초)까지 받고, 두 칸 밖·이미 쓴 칸·모양이 다른 코드는 받지 않는다', () => {
    const now = 1_700_000_000_000;
    const step = totpStep(now);
    const at = (s: number) => hotp(RFC_SECRET, s);
    expect(verifyTotp(RFC_SECRET, at(step), now)).toBe(step);
    expect(verifyTotp(RFC_SECRET, at(step - 1), now)).toBe(step - 1);
    expect(verifyTotp(RFC_SECRET, at(step + 1), now)).toBe(step + 1);
    expect(verifyTotp(RFC_SECRET, at(step - 2), now)).toBeNull();
    // 같은 칸을 다시 쓰면 거절 (재사용 방지)
    expect(verifyTotp(RFC_SECRET, at(step), now, step)).toBeNull();
    expect(verifyTotp(RFC_SECRET, at(step + 1), now, step)).toBe(step + 1);
    expect(verifyTotp(RFC_SECRET, '12345', now)).toBeNull();
    expect(verifyTotp(RFC_SECRET, '12345a', now)).toBeNull();
  });

  it('otpauth 주소에 base32 비밀값과 발급자가 들어간다', () => {
    const uri = otpauthUri(Buffer.from('foobar'), 'a@b.c');
    expect(uri).toMatch(/^otpauth:\/\/totp\/Scenarie%20Admin%3Aa%40b\.c\?/);
    expect(uri).toContain('secret=MZXW6YTBOI');
    expect(uri).toContain('period=30');
  });
});

describe('비밀값 암호화', () => {
  const KEY = 'k'.repeat(40);

  it('같은 키로 풀면 원래 값, 매번 다른 암호문', () => {
    const plain = Buffer.from('0123456789abcdefghij');
    const a = sealSecret(plain, KEY);
    expect(a).toMatch(/^v1\./);
    expect(a).not.toContain(base32Encode(plain));
    expect(sealSecret(plain, KEY)).not.toBe(a);
    expect(openSecret(a, KEY).equals(plain)).toBe(true);
  });

  it('키가 다르거나 내용이 바뀌면 풀리지 않는다', () => {
    const a = sealSecret(Buffer.from('secret-value'), KEY);
    expect(() => openSecret(a, `${KEY}x`)).toThrow();
    const parts = a.split('.');
    parts[3] = Buffer.from('tampered').toString('base64url');
    expect(() => openSecret(parts.join('.'), KEY)).toThrow();
  });
});
