// 계정 이메일 주소를 "한 가지 표기"로 맞추는 규칙과, 계정 이메일로 받을 수 있는 형식 검사.
//
// [왜 필요한가]
//   계정은 이메일 문자열이 "글자 하나하나까지 같을 때만" 같은 계정이어야 한다.
//   유니코드에는 눈으로는 같거나 비슷해 보이지만 다른 글자가 많다.
//     - 전각 문자: "ｖ"(U+FF56)는 "v"와 다른 글자다
//     - 보이지 않는 글자: 폭 없는 공백(U+200B) 같은 글자는 화면에 아무것도 그리지 않는다
//     - 악센트: "í"는 "i"와 다른 글자다
//   DB 비교 규칙(collation)이 이런 차이를 무시하면, 서로 다른 문자열이 "같은 이메일"로 취급된다.
//   그러면 다른 사람이 비슷한 주소로 먼저 가입해 진짜 주소의 가입을 막거나(유일 제약 충돌),
//   구글 로그인이 이메일이 다른 계정에 자동 연결되거나, 로그인 실패 횟수 제한이 표기마다 따로 세어진다.
//   그래서 이메일 컬럼은 글자 그대로 비교하는 규칙(utf8mb4_0900_bin, 마이그레이션 참고)으로 두고,
//   입력은 저장·비교하기 전에 이 파일의 규칙으로 한 가지 표기로 맞춘다.
//
// [맞추는 방법 (canonicalEmail)]
//   1) NFKC 정규화: 전각 문자·합자처럼 "같은 글자의 다른 표기"를 기본 글자로 바꾼다 ("ｖ" → "v")
//   2) 앞뒤 공백 제거
//   3) 소문자로 (Test@Example.com 과 test@example.com 을 같은 계정으로 취급)
//   ASCII 주소(거의 모든 주소)는 1)에서 바뀌지 않으므로 기존 동작과 같다.
//
// [받지 않는 주소 (IsAccountEmail)]
//   - 형식이 이메일이 아닌 것 (class-validator의 isEmail)
//   - @ 앞부분(local part)에 ASCII가 아닌 글자가 있는 주소. 이런 주소는 대부분의 메일 서버가 받지 못하고,
//     악센트 등으로 기존 주소와 비슷하게 만들 수 있다. 도메인은 한글 도메인처럼 ASCII가 아닌 것도 받는다.
//   - 보이지 않는 글자(유니코드 Default_Ignorable_Code_Point: 폭 없는 공백, 소프트 하이픈 등)가 들어간 주소.
//     화면에서는 다른 주소와 똑같이 보이기 때문이다.
import { isEmail, ValidateBy, ValidationOptions } from 'class-validator';
import { isWellFormedText } from './text-rules';

/** 계정 이메일을 한 가지 표기로 맞춘다 (NFKC → 앞뒤 공백 제거 → 소문자). 저장·조회·실패 횟수 키 모두 이 값을 쓴다 */
export function canonicalEmail(raw: string): string {
  return raw.normalize('NFKC').trim().toLowerCase();
}

// 화면에 보이지 않는 글자 (폭 없는 공백 U+200B, 폭 없는 결합자 U+200D, 소프트 하이픈 U+00AD 등)
const INVISIBLE = /\p{Default_Ignorable_Code_Point}/u;

/** 계정 이메일로 받을 수 있는 주소인지. canonicalEmail로 맞춘 값을 넣는다 */
export function isAccountEmail(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    // 짝이 맞지 않는 서로게이트(JSON의 "\ud800" 이스케이프로 보낼 수 있음)가 든 값은 isEmail 안의 encodeURI가 예외(URIError)를 던진다.
    // 요청 단계(core/common/request-input.ts)에서 먼저 400으로 거절하지만, 다른 경로로 들어온 값에도 예외 대신 false가 되게 먼저 본다
    isWellFormedText(value) &&
    !INVISIBLE.test(value) &&
    // allow_utf8_local_part: false → @ 앞부분은 ASCII만 받는다 (기본값 true는 악센트·전각 문자 등도 받는다)
    isEmail(value, { allow_utf8_local_part: false })
  );
}

/**
 * 가입·로그인·비밀번호 찾기·이메일 변경의 이메일 필드용 검사. @IsEmail() 대신 쓴다.
 * 오류 문구는 @IsEmail()과 같게 둔다 ("email must be an email"). 프론트가 받는 응답 모양이 바뀌지 않게 하기 위해서다.
 * (응답에는 전역 ValidationPipe가 @IsEmail()과 같은 한국어 문장 "email은(는) 올바른 이메일 주소여야 해요."로 바꿔 내보낸다, core/common/validation-messages.ts)
 */
export function IsAccountEmail(options?: ValidationOptions): PropertyDecorator {
  return ValidateBy(
    {
      name: 'isAccountEmail',
      validator: {
        validate: (value: unknown) => isAccountEmail(value),
        defaultMessage: (args) => `${args?.property ?? 'email'} must be an email`,
      },
    },
    options,
  );
}
