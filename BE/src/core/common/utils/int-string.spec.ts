import { toIntIfNumeric } from './int-string';

const t = (value: unknown) => toIntIfNumeric({ value });

describe('toIntIfNumeric', () => {
  it('0 또는 0으로 시작하지 않는 자연수 표기의 문자열만 숫자로 바꾼다', () => {
    expect(t('2')).toBe(2);
    expect(t('10')).toBe(10);
    expect(t('0')).toBe(0);
  });

  it('공백·앞자리 0·부호·소수·지수 표기는 바꾸지 않아 정수 검증(@IsInt)이 400으로 거절하게 한다', () => {
    for (const raw of [' 2', '2 ', '02', '00', '+2', '-2', '2.0', '1e3', '', ' ', '٣']) {
      expect(t(raw)).toBe(raw);
    }
  });

  it('JSON 숫자·null·undefined·불리언은 그대로 둔다', () => {
    expect(t(3)).toBe(3);
    expect(t(null)).toBeNull();
    expect(t(undefined)).toBeUndefined();
    expect(t(true)).toBe(true);
  });
});
