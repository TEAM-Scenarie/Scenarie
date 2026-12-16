// class-validator·Nest가 영어로 만드는 검증 오류 문장을 한국어로 바꾼다. (validation.pipe.ts가 오류를 응답으로 만들기 전에 쓴다)
//
// [왜 바꾸나]
//   DTO 규칙 대부분은 문구를 따로 정하지 않고 class-validator 기본 문구("title must be shorter than or equal to 200 characters",
//   "email must be an email", "status must be one of the following values: …")를 쓴다. 이 문장이 details로 그대로 나가면
//   프론트가 사용자에게 보여 줄 수 없고, 화면마다 영어 문장을 다시 해석하는 코드가 필요해진다.
//   규칙마다 { message }를 붙이는 대신 한 곳에서 바꾸면 새 DTO를 만들 때 빠뜨릴 일이 없다.
//
// [어떻게 바꾸나]
//   기본 문구는 "<필드> <설명>" 모양이 정해져 있다 (배열의 각 값을 검사하는 { each: true }면 앞에 "each value in "이 붙는다).
//   필드 이름 뒤의 설명을 아래 표(RULES)의 정규식과 맞춰 한국어 문장으로 바꾼다. 숫자(길이·범위)는 원문에서 그대로 가져온다.
//     "title must be shorter than or equal to 200 characters" → "title은(는) 200자 이하여야 해요."
//     "each value in emails must be an email"                  → "emails의 각 값은 올바른 이메일 주소여야 해요."
//   표에 없는 영어 기본 문구(드물게 쓰는 규칙)도 영어로 나가지 않게 "<필드>의 값이 올바르지 않아요."로 바꾼다.
//   한국어로 직접 정한 문구(@Matches(…, { message: 'dueDate는 YYYY-MM-DD …' }), 글자 규칙 text-rules.ts 등)는
//   "<필드> " 다음이 영어 설명이 아니므로 표에 맞지 않고, 한글이 든 문장은 처음부터 건드리지 않는다.
//
// [필드 이름 표기]
//   필드 이름은 요청에 쓰는 키 그대로 둔다 (프론트가 어느 입력칸의 오류인지 찾을 수 있게). 중첩 필드의 경로("deliverables.0.count")는
//   Nest가 이 문장 앞에 붙인다. 필드 이름이 영문이라 받침을 알 수 없어 조사는 "은(는)"처럼 함께 적는다.
//
// [원문 문구의 출처]  class-validator 0.14 decorator/*의 defaultMessage, Nest ValidationPipe(whitelist·nested)
//   직접 만든 규칙 중 영어 기본 문구와 같은 모양으로 맞춰 둔 것(@MaxCodePoints, @MaxVisibleChars, @IsAccountEmail)도 같이 바뀐다.
//   라이브러리를 올려 원문이 바뀌면 표에 맞지 않게 되지만, 그래도 위의 마지막 문장으로 바뀌어 영어가 새지 않는다
//   (validation-messages.spec.ts가 원문 모양을 확인한다).

/** [원문 설명 정규식, 한국어 설명을 만드는 함수]. 한국어 설명은 "<대상>" 뒤에 이어 붙는다 */
type Rule = [RegExp, (m: RegExpExecArray) => string];

const RULES: Rule[] = [
  // 타입
  [/^must be a string$/, () => '은(는) 문자열이어야 해요.'],
  [/^must be an integer number$/, () => '은(는) 정수여야 해요.'],
  [/^must be a number conforming to the specified constraints$/, () => '은(는) 숫자여야 해요.'],
  [/^must be a boolean value$/, () => '은(는) true 또는 false여야 해요.'],
  [/^must be an array$/, () => '은(는) 배열이어야 해요.'],
  [/^must be an object$/, () => '은(는) 객체여야 해요.'],
  [/^must be an email$/, () => '은(는) 올바른 이메일 주소여야 해요.'],
  [
    /^must be a valid ISO 8601 date string$/,
    () => '은(는) 올바른 날짜·시각(ISO 8601) 형식이어야 해요.',
  ],
  [/^must be a UUID$/, () => '은(는) 올바른 UUID여야 해요.'],
  [/^must be a URL address$/, () => '은(는) 올바른 URL이어야 해요.'],
  [/^must be a positive number$/, () => '은(는) 0보다 커야 해요.'],
  // 빈 값 (@IsNotEmpty, @ArrayNotEmpty 모두 같은 원문)
  [/^should not be empty$/, () => '은(는) 비어 있을 수 없어요.'],
  [/^should not be null or undefined$/, () => '은(는) 꼭 보내야 해요.'],
  // 허용 값 (@IsIn, @IsEnum). 원문의 값 목록 "A, B, C"를 그대로 보여 준다
  [
    /^must be one of the following values: (.*)$/,
    (m) => `은(는) 다음 값 중 하나여야 해요: ${m[1]}`,
  ],
  [/^must be equal to (.*)$/, (m) => `은(는) ${m[1]}이어야 해요.`],
  // 글자 수 (@Length, @MinLength, @MaxLength, @MaxCodePoints, @MaxVisibleChars)
  [
    /^must be longer than or equal to (\d+) and shorter than or equal to (\d+) characters$/,
    (m) => `은(는) ${m[1]}자 이상 ${m[2]}자 이하여야 해요.`,
  ],
  [/^must be shorter than or equal to (\d+) characters$/, (m) => `은(는) ${m[1]}자 이하여야 해요.`],
  [
    /^must be longer than or equal to (\d+) characters$/,
    (m) => `은(는) ${m[1]}자 이상이어야 해요.`,
  ],
  // @MaxVisibleChars: 보이는 글자로는 상한 안이지만 합쳐진 글자가 많아 저장 한도(코드 포인트 수)를 넘은 경우
  [
    /^is too long: emoji sequences and combined characters count as several code points \(at most (\d+) code points\)$/,
    (m) =>
      `이(가) 너무 길어요. 여러 문자가 합쳐진 이모지·결합 문자는 여러 자로 세어요 (코드 포인트 최대 ${m[1]}개).`,
  ],
  // 범위 (@Min, @Max)
  [/^must not be less than (-?[\d.]+)$/, (m) => `은(는) ${m[1]} 이상이어야 해요.`],
  [/^must not be greater than (-?[\d.]+)$/, (m) => `은(는) ${m[1]} 이하여야 해요.`],
  // 배열 크기 (@ArrayMinSize, @ArrayMaxSize)
  [/^must contain at least (\d+) elements$/, (m) => `은(는) ${m[1]}개 이상이어야 해요.`],
  [/^must contain no more than (\d+) elements$/, (m) => `은(는) ${m[1]}개 이하여야 해요.`],
  // 모양 (@Matches를 문구 없이 쓴 경우. 정규식 원문은 보여 주지 않는다)
  [/^must match .* regular expression$/, () => '의 형식이 올바르지 않아요.'],
];

// 한글이 하나라도 들어 있으면 직접 정한 한국어 문구로 보고 바꾸지 않는다
// (U+3131~U+318E 호환 자모, U+AC00~U+D7A3 완성형 음절)
const HANGUL = /[\u3131-\u318E\uAC00-\uD7A3]/;

/** 정규식에 넣을 수 있게 특수 문자를 이스케이프한다 (필드 이름은 영문·숫자지만 안전하게) */
const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * 오류 문장 하나를 한국어로 바꾼다. property는 그 오류가 난 필드 이름(중첩 경로가 붙기 전)이다.
 * 한국어 문구, 모양을 알 수 없는 문장은 그대로 돌려준다.
 */
export function translateValidationMessage(message: string, property: string): string {
  if (HANGUL.test(message)) return message;
  const p = escapeRegExp(property);
  // 사용자가 보는 오류라 영문 필드 이름 대신 한국어 이름을 쓴다 (예: agreeTerms → 이용약관 동의).
  // 표에 없는 필드는 "prompt 항목"처럼 '항목'을 붙인다: 한글로 끝나야 조사를 고를 수 있어 "prompt은(는)" 같은 깨진 조사가 사라진다
  const name = FIELD_LABELS[property] ?? `${property} 항목`;

  // Nest ValidationPipe의 forbidNonWhitelisted: DTO에 없는 필드 (화면이 보낼 일이 없는 칸이라 '알 수 없는 항목'으로 말한다)
  if (new RegExp(`^property ${p} should not exist$`).test(message)) {
    return FIELD_LABELS[property]
      ? name + fixParticle(name, '은(는) 여기서 보낼 수 없어요.')
      : `알 수 없는 항목(${property})은 보낼 수 없어요.`;
  }
  // @ValidateNested인데 객체·배열이 아닌 값
  if (new RegExp(`^nested property ${p} must be either object or array$`).test(message)) {
    return name + fixParticle(name, '은(는) 객체 또는 배열이어야 해요.');
  }
  // @ArrayUnique ("All tags's elements must be unique")
  if (new RegExp(`^(each value in )?All ${p}'s elements must be unique$`).test(message)) {
    return `${name}에 같은 값이 여러 번 들어 있어요.`;
  }
  // 객체가 아닌 값이 DTO로 왔을 때 (forbidUnknownValues)
  if (message === 'an unknown value was passed to the validate function') {
    return '요청 값의 형식이 올바르지 않아요.';
  }

  const head = new RegExp(`^(each value in )?${p} (.+)$`).exec(message);
  if (!head) return message;
  const target = head[1] ? `${name}의 각 값` : name;
  const rest = head[2];
  for (const [pattern, build] of RULES) {
    const m = pattern.exec(rest);
    if (m) return target + fixParticle(target, build(m));
  }
  // 표에 없는 영어 기본 문구: 영어 문장 대신 일반 문장으로 (위 [원문 문구의 출처])
  return `${target}의 값이 올바르지 않아요.`;
}

/**
 * "<대상>" 뒤에 붙는 조사를 대상에 맞춘다. 배열의 각 값("…의 각 값")은 받침이 있는 "값"으로 끝나므로
 * "은(는)"·"이(가)"를 "은"·"이"로 줄인다. 필드 이름(영문)은 받침을 알 수 없어 둘 다 적은 그대로 둔다.
 */
function fixParticle(target: string, text: string): string {
  const last = target.charCodeAt(target.length - 1);
  // 대상이 한글로 끝나야 받침을 안다 (영문 필드 이름은 "은(는)"처럼 둘 다 적은 그대로)
  if (last < 0xac00 || last > 0xd7a3) return text;
  const batchim = (last - 0xac00) % 28 !== 0;
  return text
    .replace(/^은\(는\)/, batchim ? '은' : '는')
    .replace(/^이\(가\)/, batchim ? '이' : '가');
}

/**
 * 오류 문장에 보일 필드 이름. 사용자 화면에서 자주 보내는 칸만 적는다 (DTO 속성 이름 → 화면의 칸 이름).
 * 없으면 영문 이름이 그대로 나간다. 화면 오류 줄에 "agreeTerms은(는) 꼭 보내야 해요"처럼 보이던 것을 막는다
 */
const FIELD_LABELS: Record<string, string> = {
  email: '이메일',
  password: '비밀번호',
  newPassword: '새 비밀번호',
  currentPassword: '지금 비밀번호',
  name: '이름',
  nickname: '닉네임',
  title: '제목',
  body: '내용',
  text: '내용',
  note: '메모',
  reason: '사유',
  description: '설명',
  clientName: '광고주 회사 이름',
  dueDate: '마감일',
  agreeTerms: '이용약관 동의',
  agreePrivacy: '개인정보 처리방침 동의',
  agreeAge: '만 14세 이상 확인',
  code: '코드',
  uid: 'UID',
  role: '역할',
  amountKrw: '금액',
  count: '개수',
  phone: '전화번호',
  username: '아이디',
  month: '달',
};
