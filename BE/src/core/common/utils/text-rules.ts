// 사용자가 입력하는 글(이름·제목·메모 등)에 쓸 수 있는 글자 규칙과, 그 규칙을 확인하는 검증 데코레이터.
//
// [왜 필요한가]
//   JSON 문자열에는 화면에 보이지 않거나 글의 모양을 바꾸는 글자를 얼마든지 넣을 수 있다.
//     - 제어 문자(U+0000~U+001F, U+007F~U+009F): NUL, 줄바꿈(CR·LF), 탭 등.
//       한 줄짜리 값(이름·제목)에 줄바꿈이 들어가면 그 값을 쓰는 메일 제목·본문, CSV, 로그 한 줄의 모양이 바뀐다.
//       예) 이름 "a\r\nBcc: x"는 메일 제목에 들어가면 줄이 나뉘어 보인다. NUL은 DB·외부 프로그램마다 다르게 다룬다.
//     - 글자 방향 제어 문자(U+202A~U+202E, U+2066~U+2069): 뒤따르는 글자를 거꾸로(오른쪽→왼쪽) 보이게 한다.
//       "\u202Egnp.exe"는 화면에 "exe.png"처럼 보여, 이름·제목이 실제 값과 다르게 읽힌다.
//     - 보이지 않는 글자만으로 된 값: 폭 없는 공백(U+200B)처럼 그리는 것이 없는 글자(Default_Ignorable_Code_Point)나
//       공백만 있는 값은 목록·메일에서 빈칸으로 보여 어떤 항목인지 알아볼 수 없다.
//   그래서 저장하기 전에(DTO 검증 단계) 이런 값을 400 VALIDATION_FAILED로 거절한다.
//
// [한 줄 글과 여러 줄 글]
//   @SingleLineText() : 이름·제목처럼 한 줄로 보이는 값. 제어 문자는 줄바꿈·탭을 포함해 모두 받지 않는다.
//                       줄 구분 문자(U+2028·U+2029)도 줄바꿈과 같은 역할이라 받지 않는다.
//   @MultiLineText()  : 메모·설명·요청 사항처럼 여러 줄로 쓰는 값. 줄바꿈(\n, \r\n)과 탭(\t)만 받고
//                       나머지 제어 문자는 받지 않는다.
//                       단, 검증하기 전에 다른 줄바꿈 표기를 \n으로 바꾼다 (normalizeLineBreaks, 아래 [여러 줄 글의 줄바꿈 표기]).
//
// [여러 줄 글의 줄바꿈 표기]
//   Word·PowerPoint에서 복사한 글에는 "줄만 바꾸기"(Shift+Enter)가 세로 탭(U+000B)으로, 쪽 나누기가 폼 피드(U+000C)로 들어 있고,
//   옛 Mac 형식의 글은 줄바꿈이 \r 하나다. 사용자가 보기에는 모두 그냥 줄바꿈이다.
//   이 글자들을 거절하면 붙여 넣은 글이 "제어 문자를 쓸 수 없습니다"로 막히는데, 글 끝에 있으면 앞뒤 공백 자르기(trim)에 지워져 통과해서
//   같은 글자가 위치에 따라 되기도 하고 안 되기도 했다. 그래서 여러 줄 글에서는 이 셋을 \n으로 바꿔 받는다 (\r\n은 그대로).
//   한 줄 글(@SingleLineText)은 줄바꿈 자체를 받지 않으므로 지금처럼 가운데에 있으면 400이다 (앞뒤는 trim이 지운다).
//   두 규칙 모두 글자 방향 제어 문자와 "보이는 글자가 하나도 없는 값"을 받지 않는다.
//   빈 문자열("")은 이 규칙이 아니라 길이 규칙(@Length(1, …) 등)이 판단한다 (선택 입력의 빈 값을 막지 않기 위해).
//
// [받는 것]
//   이모지 조합에 쓰이는 폭 없는 결합자(U+200D), 이형 선택자(U+FE0F) 같은 보이지 않는 글자는 다른 보이는 글자와 함께라면 받는다.
//   가족 이모지(👨 + U+200D + 👩 + U+200D + 👧), "❤️" 같은 정상적인 글자가 이 글자들로 만들어지기 때문이다.
//   오른쪽→왼쪽 글자(아랍어 등)도 그대로 받는다. 막는 것은 방향을 "강제로 바꾸는" 제어 문자뿐이다.
//
// [비밀번호는 쓰지 않는다]
//   비밀번호·공유 링크 비밀번호는 화면에 보이는 값이 아니고, 사용자가 정한 값을 바꾸지 않고 그대로 비교해야 하므로 이 규칙을 걸지 않는다.
import { Transform } from 'class-transformer';
import { ValidateBy, ValidationArguments, ValidationOptions } from 'class-validator';

// 제어 문자: C0(U+0000~U+001F), DEL(U+007F), C1(U+0080~U+009F)
const CONTROL = /[\u0000-\u001F\u007F-\u009F]/; // eslint-disable-line no-control-regex
// 여러 줄 글에서 받는 제어 문자(\t, \n, \r\n)를 뺀 나머지 제어 문자. \r은 바로 뒤에 \n이 올 때만 받는다
const CONTROL_EXCEPT_LINE_BREAK = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]|\r(?!\n)/; // eslint-disable-line no-control-regex
// 줄 구분 문자 (LINE SEPARATOR U+2028, PARAGRAPH SEPARATOR U+2029). 한 줄 글에서는 줄바꿈과 같게 본다
const LINE_SEPARATOR = /[\u2028\u2029]/;
// 글자 방향을 강제로 바꾸는 문자: 방향 지정·덮어쓰기(U+202A~U+202E), 방향 격리(U+2066~U+2069)
// 방향 표시(LRM U+200E, RLM U+200F, ALM U+061C)도 함께 막는다. 보이지 않지만 주변 글자의 표시 순서를 바꿀 수 있어
// 이름·제목에서 같은 글자가 다르게 보이게 만들고, 이 서비스의 입력(한국어·영어)에는 쓸 일이 없다
const BIDI_CONTROL = /[\u202A-\u202E\u2066-\u2069\u200E\u200F\u061C]/;
// 제어 문자·줄 구분 문자·글자 방향 제어 문자를 한 번에 찾는 전역(g) 정규식 (stripUnsafeTextChars용)
const UNSAFE_ANYWHERE = new RegExp(
  `${CONTROL.source}|${LINE_SEPARATOR.source}|${BIDI_CONTROL.source}`,
  'g',
);
// 화면에 아무것도 그리지 않는 글자: 공백류(White_Space)와 Default_Ignorable_Code_Point(폭 없는 공백·결합자, 이형 선택자 등)
const INVISIBLE_ONLY = /^[\p{White_Space}\p{Default_Ignorable_Code_Point}]*$/u;
// 짝이 맞지 않는 서로게이트 (UTF-16에서 혼자 남은 반쪽). u 플래그에서는 짝이 맞는 쌍은 한 글자로 읽혀 걸리지 않는다
const LONE_SURROGATE = /\p{Surrogate}/u;

/**
 * 올바른 유니코드 문자열인지 (짝이 맞지 않는 서로게이트가 없는지). String.prototype.isWellFormed와 같다.
 *
 * [왜 따로 두나]
 *   JSON은 "\ud800"처럼 반쪽 서로게이트를 이스케이프로 보낼 수 있다. 이런 문자열은 UTF-8로 바꿀 수 없어서
 *   이메일 형식 검사(encodeURI), DB 쿼리 만들기 같은 곳에서 예외가 난다 (그대로 두면 500).
 *   isWellFormed는 ES2024라 지금 TypeScript 설정(ES2023 lib)의 타입에 없어 같은 일을 정규식으로 한다.
 */
export function isWellFormedText(value: string): boolean {
  return !LONE_SURROGATE.test(value);
}

/** 문자열에서 제어 문자·글자 방향 제어 문자·줄 구분 문자를 지운다 (업로드 파일 원래 이름처럼 거절 대신 정리할 값에 쓴다) */
export function stripUnsafeTextChars(value: string): string {
  return value.replace(UNSAFE_ANYWHERE, '');
}

// 여러 줄 글에서 \n으로 바꿀 줄바꿈 표기: Windows 줄바꿈(\r\n), 짝 없는 \r, 세로 탭(U+000B), 폼 피드(U+000C).
// \r\n도 \n으로 바꿔, 한 값 안에 두 가지 표기가 섞이지 않게 한다 (저장값·비교·글자 수가 줄바꿈 표기에 따라 달라지지 않게)
const OTHER_LINE_BREAK = /\r\n?|[\v\f]/g;

/** 여러 줄 글의 줄바꿈 표기(\r\n, \r 단독, U+000B, U+000C)를 \n 하나로 맞춘다 (위 [여러 줄 글의 줄바꿈 표기]) */
export function normalizeLineBreaks(value: string): string {
  return value.replace(OTHER_LINE_BREAK, '\n');
}

/** @Transform용: 문자열(또는 { each: true } 필드의 문자열 배열)만 바꾸고 그 밖의 값은 그대로 둔다 (타입은 @IsString 등이 본다) */
function normalizeLineBreaksIn({ value }: { value: unknown }): unknown {
  if (typeof value === 'string') return normalizeLineBreaks(value);
  if (Array.isArray(value)) {
    return value.map((v: unknown) => (typeof v === 'string' ? normalizeLineBreaks(v) : v));
  }
  return value;
}

/** 규칙에 어긋난 이유. 맞으면 null */
export type TextProblem = 'control' | 'bidi' | 'invisible';

/** 한 줄 글 규칙(@SingleLineText)에 어긋난 이유. 문자열이 아니거나 빈 문자열이면 null (다른 규칙이 판단) */
export function singleLineTextProblem(value: unknown): TextProblem | null {
  if (typeof value !== 'string' || value === '') return null;
  if (CONTROL.test(value) || LINE_SEPARATOR.test(value)) return 'control';
  return commonProblem(value);
}

/** 여러 줄 글 규칙(@MultiLineText)에 어긋난 이유. 문자열이 아니거나 빈 문자열이면 null */
export function multiLineTextProblem(value: unknown): TextProblem | null {
  if (typeof value !== 'string' || value === '') return null;
  if (CONTROL_EXCEPT_LINE_BREAK.test(value)) return 'control';
  return commonProblem(value);
}

function commonProblem(value: string): TextProblem | null {
  if (BIDI_CONTROL.test(value)) return 'bidi';
  if (INVISIBLE_ONLY.test(value)) return 'invisible';
  return null;
}

/**
 * 오류 문구. details에 필드별로 나간다.
 * { each: true }(배열의 각 값)일 때는 "각 값"이라고 밝힌다 (class-validator 기본 문구의 "each value in"과 같은 역할)
 */
function problemMessage(kind: 'single' | 'multi', each: boolean | undefined) {
  const problemOf = kind === 'single' ? singleLineTextProblem : multiLineTextProblem;
  return (args: ValidationArguments): string => {
    // 배열 검증(each)일 때 args.value는 배열 전체다. 어긋난 요소를 찾아 이유를 고른다
    const reason =
      each && Array.isArray(args.value)
        ? ((args.value as unknown[]).map(problemOf).find((p) => p !== null) ?? null)
        : problemOf(args.value);
    const target = each ? `${args.property}의 각 값` : args.property;
    if (reason === 'bidi') return `${target}에는 글자 방향 제어 문자를 쓸 수 없어요.`;
    if (reason === 'invisible') return `${target}에 보이는 글자가 없어요.`;
    return kind === 'single'
      ? `${target}에는 줄바꿈·탭 같은 제어 문자를 쓸 수 없어요.`
      : `${target}에는 줄바꿈·탭 외의 제어 문자를 쓸 수 없어요.`;
  };
}

/**
 * 이름·제목처럼 한 줄로 보이는 값의 글자 규칙 (위 [한 줄 글과 여러 줄 글]).
 * 문자열 여부·길이는 @IsString·@Length가 따로 본다. 사용: @Length(1, 100) 옆에 @SingleLineText()
 */
export function SingleLineText(options?: ValidationOptions): PropertyDecorator {
  return ValidateBy(
    {
      name: 'singleLineText',
      validator: {
        validate: (value: unknown) => singleLineTextProblem(value) === null,
        defaultMessage: problemMessage('single', options?.each),
      },
    },
    options,
  );
}

/**
 * 메모·설명처럼 여러 줄로 쓰는 값의 글자 규칙. 줄바꿈(\n·\r\n)과 탭만 받는다. 사용: @MaxLength(2000) 옆에 @MultiLineText()
 *
 * 검증 규칙과 함께 변환(@Transform)도 건다: 검증 전에 \r 단독·U+000B·U+000C를 \n으로 바꾼다 (위 [여러 줄 글의 줄바꿈 표기]).
 * 데코레이터 하나에 묶어 둔 이유: 여러 줄 글 필드마다 변환을 따로 붙이게 하면 빠뜨린 필드만 붙여 넣은 글을 거절하게 된다.
 * @Transform은 class-validator 검증보다 먼저 적용되므로(전역 ValidationPipe의 transform: true) 길이·글자 규칙은 바꾼 값을 본다.
 * 같은 필드의 다른 @Transform(trimString 등)과 함께 써도 된다: 바꾸는 글자가 모두 공백류라 순서와 관계없이 결과가 같다.
 */
export function MultiLineText(options?: ValidationOptions): PropertyDecorator {
  const normalize = Transform(normalizeLineBreaksIn);
  const validate = ValidateBy(
    {
      name: 'multiLineText',
      validator: {
        validate: (value: unknown) => multiLineTextProblem(value) === null,
        defaultMessage: problemMessage('multi', options?.each),
      },
    },
    options,
  );
  return (target: object, propertyKey: string | symbol) => {
    normalize(target, propertyKey);
    validate(target, propertyKey);
  };
}
