import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { IsNewPassword, isCommonPassword } from './password-policy';

class Dto {
  @IsNewPassword()
  password: string;
}

const errors = (password: unknown) =>
  validateSync(plainToInstance(Dto, { password })).flatMap((e) =>
    Object.values(e.constraints ?? {}),
  );

describe('password-policy', () => {
  it('흔한 비밀번호와 한 글자 반복은 흔한 비밀번호로 본다 (대소문자 무시)', () => {
    expect(isCommonPassword('Password123')).toBe(true);
    expect(isCommonPassword('aaaaaaaa')).toBe(true);
    expect(isCommonPassword('candle-sunset-42')).toBe(false);
  });

  it('차례대로 이어지거나 짧은 덩어리를 되풀이한 비밀번호도 거부한다', () => {
    for (const p of [
      '23456789',
      'abcdefghij',
      '98765432',
      'zyxwvuts',
      '12121212',
      'abcabcabc',
      'qwer1234',
      'dkssudgk',
    ])
      expect(isCommonPassword(p)).toBe(true);
    for (const p of ['candle-sunset-42', 'Gx9!tree-river', '13572468'])
      expect(isCommonPassword(p)).toBe(false);
  });

  it('IsNewPassword: 8~128자이고 흔하지 않아야 한다', () => {
    expect(errors('candle-sunset-42')).toEqual([]);
    expect(errors('short')).not.toEqual([]);
    expect(errors('x'.repeat(129))).not.toEqual([]);
    expect(errors('qwerty123')).toContain(
      '너무 흔하거나 단순한 비밀번호예요. 다른 비밀번호를 사용해 주세요.',
    );
    // 한 글자만 반복한 비밀번호도 같은 검사·같은 문구로 거부한다 (최대 길이 128자까지)
    expect(errors('b'.repeat(128))).toEqual([
      '너무 흔하거나 단순한 비밀번호예요. 다른 비밀번호를 사용해 주세요.',
    ]);
  });
});
