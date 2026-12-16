// 새 비밀번호 규칙: 길이 8~128 + "너무 흔하거나 단순한 비밀번호"(흔한 비밀번호 목록, 한 글자만 반복) 거부.
//
// [대문자·특수문자 강제 규칙을 두지 않는 이유]
//   NIST SP 800-63B·OWASP 권고: 조합 규칙은 "Password1!" 같은 예측 가능한 변형만 늘린다.
//   대신 길이를 충분히 받고, 유출 사전 공격에서 가장 먼저 시도되는 흔한 비밀번호를 거부한다.
//
// 사용: 새 비밀번호를 받는 DTO 필드에 @IsNewPassword() (가입·재설정·변경)
//   로그인 비밀번호에는 쓰지 않는다. 규칙을 알려주면 "이런 비밀번호는 없다"는 힌트가 되기 때문이다.
import { applyDecorators } from '@nestjs/common';
import { IsString, Length, ValidateBy, ValidationOptions } from 'class-validator';

// 유출 비밀번호 순위 상위권 중 8자 이상인 것 + 서비스 이름. 소문자로 비교한다
const COMMON_PASSWORDS = new Set([
  '12345678',
  '123456789',
  '1234567890',
  '87654321',
  '11111111',
  '00000000',
  '88888888',
  'password',
  'password1',
  'password12',
  'password123',
  'passw0rd',
  'qwerty12',
  'qwerty123',
  'qwertyui',
  'qwertyuiop',
  '1q2w3e4r',
  '1q2w3e4r5t',
  'q1w2e3r4',
  'asdfghjk',
  'asdf1234',
  'zxcvbnm1',
  'abcd1234',
  'iloveyou',
  'sunshine',
  'princess',
  'football',
  'baseball',
  'welcome1',
  'admin123',
  'letmein1',
  'aa123456',
  'a1234567',
  'scenarie',
  'scenarie1',
  'scenarie123',
  // 국내 유출 목록에서 자주 보이는 것
  'qwer1234',
  'qwer1234!',
  '1q2w3e4r!',
  '1q2w3e4r5t6y',
  'zxcv1234',
  'asdf1234!',
  'qwerasdf',
  'qweasdzxc',
  'love1234',
  'korea123',
  'korea1234',
  'samsung1',
  'dkssudgk', // '안녕하' 한글 자판
  'dkssudgktpdy', // '안녕하세요'
  'tkfkdgo1', // '사랑해1'
  'p@ssw0rd',
  'p@ssword',
  'password!',
  'password1!',
  'admin1234',
  'test1234',
  'abc12345',
  'abcd12345',
  'abc123456',
  'qwerty1234',
  'iloveyou1',
  'superman',
  'whatever',
  'trustno1',
]);

// 숫자·알파벳이 차례대로 이어지거나(12345678, abcdefgh, 98765432) 짧은 덩어리를 되풀이한(12121212, abcabcabc) 비밀번호.
// 목록에 하나하나 넣지 않아도 사전 공격이 먼저 시도하는 모양을 막는다
const RUNS = ['abcdefghijklmnopqrstuvwxyz', '01234567890'];
function isSimplePattern(lower: string): boolean {
  if (RUNS.some((r) => r.includes(lower) || [...r].reverse().join('').includes(lower))) return true;
  return /^(.{1,4})\1+$/.test(lower); // 1~4글자 덩어리를 되풀이 (한 글자 반복 포함)
}

/** 너무 흔하거나 한 글자만 반복한 비밀번호인지 */
export function isCommonPassword(password: string): boolean {
  const lower = password.toLowerCase();
  return COMMON_PASSWORDS.has(lower) || isSimplePattern(lower);
}

/** 새 비밀번호 필드용 데코레이터: 문자열 + 8~128자 + 흔한 비밀번호 거부 */
export function IsNewPassword(options?: ValidationOptions): PropertyDecorator {
  return applyDecorators(
    IsString(),
    // 상한은 너무 긴 입력으로 해시 계산을 오래 붙잡는 것을 막기 위함
    Length(8, 128),
    ValidateBy(
      {
        name: 'isNewPassword',
        validator: {
          validate: (value: unknown) => typeof value === 'string' && !isCommonPassword(value),
          // 흔한 비밀번호 목록과 한 글자만 반복한 비밀번호(bbbbbbbb 등)를 같은 검사로 거부하므로, 문구도 둘을 모두 가리키게 한다
          defaultMessage: () => '너무 흔하거나 단순한 비밀번호예요. 다른 비밀번호를 사용해 주세요.',
        },
      },
      options,
    ),
  );
}
