// 글자 수 상한을 DB 컬럼(VARCHAR)과 같은 기준으로 확인하는 검증 데코레이터.
//
// [class-validator의 Length·MaxLength만으로는 부족한 이유]
//   Length·MaxLength가 쓰는 validator.js isLength는 "보이는 글자"에 가깝게 세려고 두 가지를 빼고 센다.
//     - 서로게이트 쌍(이모지 등 BMP 밖 문자) → 1글자 (UTF-16 길이 2를 1로)
//     - 이형 선택자 U+FE0E·U+FE0F → 0글자 (예: "❤️" = U+2764 + U+FE0F를 1글자로)
//   MySQL VARCHAR(n)(utf8mb4)은 코드 포인트 수로 센다. 서로게이트 쌍은 1개로 같지만, 이형 선택자는 1개씩 더 센다.
//   그래서 "a️"(a + U+FE0F)를 200번 이어 붙인 값은 isLength로는 200글자라 Length(1, 200)을 통과하지만
//   DB에서는 400글자라 VARCHAR(200)에 들어가지 않는다 (STRICT 모드에서 저장 오류).
//   DB 컬럼에 저장되는 문자열 필드는 이 데코레이터로 코드 포인트 수 상한을 한 번 더 확인한다.
//   하한(빈 값 거부 등)과 문자열 여부는 기존 Length·IsString이 그대로 맡는다.
//
// 사용: @Length(1, 200) 옆에 @MaxCodePoints(200). 배열 요소에는 { each: true }.
import { buildMessage, ValidateBy, ValidationOptions } from 'class-validator';

/** 문자열의 코드 포인트 수 (MySQL utf8mb4 VARCHAR가 세는 글자 수와 같다) */
export function codePointLength(value: string): number {
  // 문자열 이터레이터(Array.from)는 서로게이트 쌍을 하나로, 이형 선택자 같은 결합 문자는 따로 하나씩 돌려준다
  return Array.from(value).length;
}

/**
 * 앞에서부터 코드 포인트 max개까지만 남긴다 (MySQL utf8mb4 VARCHAR(max)에 들어가는 길이).
 *
 * [String.slice(0, max)를 쓰지 않는 이유]
 *   slice는 UTF-16 단위로 자른다. 경계에 서로게이트 쌍(이모지 등)이 걸리면 앞쪽 반(상위 서로게이트)만 남는데,
 *   짝이 없는 서로게이트는 올바른 문자가 아니라 DB에 보내는 쿼리를 만들 때 실패한다.
 *   코드 포인트 단위로 자르면 문자가 반으로 갈리지 않고, 남는 글자 수도 VARCHAR가 세는 기준과 같다.
 */
export function truncateCodePoints(value: string, max: number): string {
  const points = Array.from(value);
  return points.length <= max ? value : points.slice(0, max).join('');
}

/** 코드 포인트 수가 max 이하인지. 문자열이 아니면 통과시킨다 (형식 확인은 IsString이 따로 한다) */
export function MaxCodePoints(max: number, options?: ValidationOptions): PropertyDecorator {
  return ValidateBy(
    {
      name: 'maxCodePoints',
      constraints: [max],
      validator: {
        validate: (value: unknown) => typeof value !== 'string' || codePointLength(value) <= max,
        // Length·MaxLength의 기본 메시지와 같은 모양으로 맞춘다 (details에 필드별로 나온다)
        defaultMessage: buildMessage(
          (eachPrefix) =>
            `${eachPrefix}$property must be shorter than or equal to $constraint1 characters`,
          options,
        ),
      },
    },
    options,
  );
}
