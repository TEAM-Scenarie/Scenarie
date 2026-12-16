// 긴 글·키워드의 글자 수를 "보이는 글자"(그래핌 클러스터) 기준으로 세는 검증 데코레이터.
//
// [어떤 필드에 쓰나]
//   API 문서 공통의 "보이는 글자에 가깝게 센다"는 필드: 브리프의 제품 특징·목적·메모·결과물 항목 메모·키워드,
//   시안 요청(지시)·의견·수정 요청·승인 메모, 납품 설명·수령 확인·수정 요청 메모, 주문 메모.
//   이름·제목·이메일처럼 짧은 값은 DB VARCHAR와 같은 코드 포인트로 센다 (max-code-points.ts). 기준이 다른 이유는 아래.
//
// [왜 class-validator의 Length·MaxLength로는 부족한가?]
//   Length·MaxLength(validator.js isLength)는 서로게이트 쌍을 1글자로, 이형 선택자(U+FE0E·U+FE0F)를 0글자로 셀 뿐이다.
//   화면에서 한 글자로 보이지만 코드 포인트 여러 개로 이뤄진 글자는 여러 글자로 센다.
//     - 가족 이모지 👨‍👩‍👧 = 사람 이모지 3개 + 이음 문자(ZWJ) 2개 → 5글자
//     - 국기 🇰🇷 = 지역 표시 문자 2개 → 2글자,  피부색 👍🏽 = 이모지 + 피부색 수정자 → 2글자
//     - 결합 문자 é(e + U+0301) → 2글자,  옛한글·자모로 조합한 한 음절(ᄀ+ᅡ+ᆨ) → 3글자
//   그래서 "30자" 키워드에 가족 이모지 30개를 넣으면 150자로 보고 거절했다. 사용자가 세는 글자 수와 맞도록
//   Intl.Segmenter의 그래핌 클러스터(사람이 한 글자로 인식하는 단위)로 센다.
//
// [코드 포인트 상한을 함께 두는 이유: DB 컬럼 크기]
//   그래핌 하나에 들어갈 수 있는 코드 포인트 수에는 끝이 없다 (예: "a" 뒤에 결합 문자 수천 개 = 보이는 글자 1자).
//   긴 글은 MySQL TEXT 컬럼(최대 65,535바이트)에 저장되는데, 보이는 글자 수만 보면 상한 안의 값이라도
//   바이트로는 컬럼을 넘어 저장 단계에서 실패한다 (STRICT 모드 → 400이 아니라 500).
//   예) 가족 이모지 1개 = UTF-8 18바이트라 5000자 메모를 모두 가족 이모지로 채우면 90,000바이트.
//   그래서 코드 포인트 수에도 상한(codePointCap)을 둔다.
//     - 기본값은 "보이는 글자 상한 × 10": 가장 긴 축에 드는 이모지 묶음(예: 👩🏽‍❤️‍💋‍👨🏻 = 코드 포인트 10개)으로 상한까지
//       채워도 통과하는 크기다. 그래서 일반 글·이모지만으로는 이 상한에 닿지 않는다.
//     - 단, TEXT_MAX_CODE_POINTS(16,000)를 넘지 않게 한다. utf8mb4 한 코드 포인트는 최대 4바이트라
//       16,000 × 4 = 64,000바이트 ≤ TEXT 65,535바이트 → 이 상한 안이면 어떤 글자든 TEXT 컬럼에 들어간다.
//       (5000자 필드는 16,000개에서 막힌다: 가족 이모지면 3,200개까지. 그보다 많으면 어차피 TEXT에 들어가지 않는 크기다)
//   이 상한에 걸리는 것은 결합 문자를 비정상적으로 많이 붙인 입력뿐이고, 오류 메시지로 구분해 알려 준다.
//
// 사용: @MaxVisibleChars(5000)  /  배열 요소에는 @MaxVisibleChars(30, { each: true })
//   하한(빈 값 거부)과 문자열 여부는 IsNotEmpty·IsString이 따로 맡는다.
import { ValidateBy, ValidationArguments, ValidationOptions } from 'class-validator';
import { codePointLength } from './max-code-points';

/** 어떤 글자로 채워도 MySQL TEXT(65,535바이트)에 들어가는 코드 포인트 수 (4바이트 × 16,000 = 64,000바이트) */
export const TEXT_MAX_CODE_POINTS = 16_000;

// 보이는 글자 한 자에 허용하는 코드 포인트 수 (위 [코드 포인트 상한] 참고)
const CODE_POINTS_PER_VISIBLE_CHAR = 10;

// 서식 규칙이 언어마다 조금씩 달라 한국어로 고정한다 (그래핌 경계는 사실상 언어와 관계없이 같다)
const graphemes = new Intl.Segmenter('ko', { granularity: 'grapheme' });

/** 보이는 글자(그래핌 클러스터) 수. 예: "👨‍👩‍👧" = 1, "🇰🇷" = 1, "é" = 1, "캔들" = 2 */
export function visibleLength(value: string): number {
  // 입력은 요청 본문 상한(JSON 100KB) 안의 값이라 조각 배열을 만들어 세도 부담이 작다
  return Array.from(graphemes.segment(value)).length;
}

/** 보이는 글자 상한 max에 맞춰 함께 적용하는 코드 포인트 상한 (위 [코드 포인트 상한을 함께 두는 이유]) */
export function codePointCapFor(max: number): number {
  return Math.min(max * CODE_POINTS_PER_VISIBLE_CHAR, TEXT_MAX_CODE_POINTS);
}

/** 보이는 글자 수 max 이하, 코드 포인트 수 codePointCapFor(max) 이하인지. 문자열이 아니면 통과 (IsString이 따로 본다) */
export function isWithinVisibleLength(value: unknown, max: number): boolean {
  if (typeof value !== 'string') return true;
  // 코드 포인트 상한을 먼저 본다: 결합 문자를 아주 많이 붙인 긴 입력은 그래핌을 나누기 전에 바로 거절한다
  if (codePointLength(value) > codePointCapFor(max)) return false;
  // UTF-16 길이는 언제나 그래핌 수 이상이다. 그 길이로 이미 상한 안이면 나눠 볼 필요가 없다 (대부분의 짧은 입력)
  return value.length <= max || visibleLength(value) <= max;
}

/** 보이는 글자 수 상한 검증. 코드 포인트 상한도 함께 본다 (파일 상단 주석) */
export function MaxVisibleChars(max: number, options?: ValidationOptions): PropertyDecorator {
  return ValidateBy(
    {
      name: 'maxVisibleChars',
      constraints: [max],
      validator: {
        validate: (value: unknown) => isWithinVisibleLength(value, max),
        defaultMessage: (args?: ValidationArguments) => {
          const prefix = options?.each ? 'each value in ' : '';
          const property = args?.property ?? 'value';
          // 배열(each)이면 어느 요소가 걸렸는지 따로 알 수 없어, 그 배열에서 코드 포인트 상한을 넘은 요소가 있는지로 고른다
          const values: unknown[] = Array.isArray(args?.value) ? args.value : [args?.value];
          const overCap = values.some(
            (v) => typeof v === 'string' && codePointLength(v) > codePointCapFor(max),
          );
          return overCap
            ? // 보이는 글자로는 상한 안이지만, 여러 문자가 합쳐진 글자(가족·국기 이모지, 결합 문자 등)가 많아
              // 저장 한도(코드 포인트 수)를 넘은 경우: 무엇을 줄여야 하는지 알 수 있게 따로 알린다
              `${prefix}${property} is too long: emoji sequences and combined characters count as several code points (at most ${codePointCapFor(max)} code points)`
            : // Length·MaxLength의 기본 메시지와 같은 모양으로 맞춘다 (details에 필드별로 나온다)
              `${prefix}${property} must be shorter than or equal to ${max} characters`;
        },
      },
    },
    options,
  );
}
