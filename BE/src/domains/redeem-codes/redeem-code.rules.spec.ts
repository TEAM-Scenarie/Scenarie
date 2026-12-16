import {
  KEY_ALPHABET,
  KEY_LENGTH,
  codeShapeOk,
  formatCode,
  generateKey,
  normalizeCode,
} from './redeem-code.rules';

describe('코드 규칙 (redeem-code.rules)', () => {
  it('제품 키는 25자이고 헷갈리는 글자(O·0·I·1)를 쓰지 않는다', () => {
    expect(KEY_ALPHABET).toHaveLength(32);
    expect(KEY_ALPHABET).not.toMatch(/[O0I1]/);
    for (let i = 0; i < 200; i++) {
      const k = generateKey();
      expect(k).toMatch(/^[A-HJ-NP-Z2-9]{25}$/);
      expect(codeShapeOk('key', k)).toBe(true);
    }
  });

  it('뽑을 때마다 다른 키가 나온다', () => {
    const keys = new Set(Array.from({ length: 500 }, generateKey));
    expect(keys.size).toBe(500);
  });

  it('제품 키는 다섯 글자씩 -로 나눠 보여 주고, 프로모션 코드는 그대로 둔다', () => {
    expect(formatCode('ABCDEFGHJKLMNPQRSTUVWXYZ2')).toBe('ABCDE-FGHJK-LMNPQ-RSTUV-WXYZ2');
    expect(formatCode('WELCOME2026')).toBe('WELCOME2026');
    expect(formatCode('A'.repeat(KEY_LENGTH)).split('-')).toHaveLength(5);
  });

  it('받은 코드는 대문자로, -와 공백을 빼서 맞춘다', () => {
    expect(normalizeCode(' welcome2026 ')).toBe('WELCOME2026');
    expect(normalizeCode('abcde-fghjk-lmnpq-rstuv-wxyz2')).toBe('ABCDEFGHJKLMNPQRSTUVWXYZ2');
  });

  it('모양 확인: 프로모션 4~32자, 제품 키 정확히 25자 (영문·숫자만)', () => {
    expect(codeShapeOk('promo', 'ABCD')).toBe(true);
    expect(codeShapeOk('promo', 'A'.repeat(32))).toBe(true);
    expect(codeShapeOk('promo', 'ABC')).toBe(false);
    expect(codeShapeOk('promo', 'A'.repeat(33))).toBe(false);
    expect(codeShapeOk('promo', 'WELCOME_2026')).toBe(false);
    expect(codeShapeOk('promo', '웰컴2026')).toBe(false);
    expect(codeShapeOk('key', 'A'.repeat(24))).toBe(false);
    expect(codeShapeOk('key', 'A'.repeat(26))).toBe(false);
    // 받을 때는 O·0·I·1도 모양으로는 받는다 (없는 키 → INVALID_CODE)
    expect(codeShapeOk('key', 'O0I1A'.repeat(5))).toBe(true);
  });
});
