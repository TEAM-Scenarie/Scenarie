// 요청 값을 각 도메인의 *.schema.ts(DTO) 규칙대로 검증하는 전역 파이프. (app.setup.ts에서 등록)
// Nest 기본 ValidationPipe에 "오류 문장을 한국어로"와 "같은 문장의 오류는 한 번만"을 더한 것이다.
//
// [오류 문장을 한국어로]
//   class-validator 기본 문구("title must be shorter than or equal to 200 characters")를 한국어("title은(는) 200자 이하여야 해요.")로
//   바꾼다 (validation-messages.ts). 중첩 경로를 붙이기 전, 필드 이름을 아는 단계에서 바꾸고, 중복 제거는 바꾼 문장으로 한다.
//
// [왜 중복을 지우나?]
//   한 필드에 비슷한 규칙 두 개를 함께 거는 경우가 있다. 예) @Length(1, 100) + @MaxCodePoints(100)
//   (core/common/utils/max-code-points.ts: 서로 다른 기준으로 센 상한을 둘 다 확인한다)
//   두 규칙에 모두 걸리면 class-validator는 규칙마다 오류를 만들고, 두 규칙의 기본 문구가 같아서
//   details에 "title은(는) 100자 이하여야 해요."가 두 번 나온다.
//   프론트가 details를 그대로 보여 주면 같은 문장이 반복되므로, 완전히 같은 문장은 처음 것 하나만 남긴다 (순서 유지).
//
// [형식이 틀린 값에는 범위 오류를 붙이지 않는 이유]
//   imageCount에 " 2"처럼 정수가 아닌 값이 오면 class-validator는 모든 규칙을 확인해
//   "4 이하여야 해요", "1 이상이어야 해요", "정수여야 해요"를 함께 낸다.
//   값이 범위를 벗어난 게 아니라 형식이 틀린 것인데 범위 문장이 섞이면 무엇을 고쳐야 할지 헷갈린다.
//   그래서 한 필드에 타입·형식 규칙(TYPE_CONSTRAINTS)이 실패했으면 그 필드의 나머지 규칙(범위·길이 등) 오류는 뺀다.
//   형식이 맞는데 범위만 벗어난 경우(5, 0 등)는 그대로 범위 오류가 나온다.
import { BadRequestException, ValidationError, ValidationPipe } from '@nestjs/common';
import { translateValidationMessage } from './validation-messages';

// 값의 타입·형식 자체를 보는 규칙. 이 중 하나가 실패하면 범위·길이 규칙의 결과는 의미가 없다
const TYPE_CONSTRAINTS = [
  'isInt',
  'isNumber',
  'isString',
  'isBoolean',
  'isArray',
  'isEnum',
  'isIn',
];

/**
 * 타입·형식 규칙이 실패한 필드는 그 실패만 남긴다 (중첩 DTO의 children도 같은 기준).
 *
 * [보내지 않은 필수 필드]
 *   필수 필드를 아예 빼고 보내면(값이 undefined) class-validator는 그 필드의 규칙을 모두 확인해
 *   "문자열이어야 해요", "200자 이하여야 해요"처럼 형식 오류를 낸다. 사용자에게는 "빠뜨렸다"가 아니라
 *   "형식이 틀렸다"로 읽히므로, 값이 없는데 오류가 난 필드는 "꼭 보내야 해요" 한 문장으로 바꾼다
 *   (class-validator @IsDefined의 기본 문구를 쓰고, 한국어 문장은 validation-messages.ts가 만든다).
 *   생략해도 되는 필드는 @IsOptional·@ValidateIf로 검사를 건너뛰므로 여기까지 오지 않는다.
 */
function keepTypeErrorsOnly(errors: ValidationError[]): ValidationError[] {
  return errors.map((e) => {
    const children = e.children?.length ? keepTypeErrorsOnly(e.children) : e.children;
    if (!e.constraints) return { ...e, children };
    if (e.value === undefined) {
      return {
        ...e,
        constraints: { isDefined: `${e.property} should not be null or undefined` },
        children,
      };
    }
    const typeFailures = Object.keys(e.constraints).filter((k) => TYPE_CONSTRAINTS.includes(k));
    if (typeFailures.length === 0) return { ...e, children };
    const constraints = Object.fromEntries(typeFailures.map((k) => [k, e.constraints![k]]));
    return { ...e, constraints, children };
  });
}

/** 각 오류의 문장을 한국어로 바꾼다 (중첩 DTO의 children도). 필드 이름은 그 오류의 property (경로는 Nest가 나중에 붙인다) */
function translateErrors(errors: ValidationError[]): ValidationError[] {
  return errors.map((e) => {
    const children = e.children?.length ? translateErrors(e.children) : e.children;
    if (!e.constraints) return { ...e, children };
    const constraints = Object.fromEntries(
      Object.entries(e.constraints).map(([k, msg]) => [
        k,
        translateValidationMessage(msg, e.property),
      ]),
    );
    return { ...e, constraints, children };
  });
}

export class AppValidationPipe extends ValidationPipe {
  // 부모 생성자가 이 메서드로 예외 생성기를 만든다 (options.exceptionFactory를 넘기지 않을 때)
  override createExceptionFactory() {
    return (validationErrors: ValidationError[] = []) => {
      // flattenValidationErrors: 중첩 DTO의 오류를 "deliverables.0.count must be …"처럼 경로를 붙여 한 줄씩 펼친다 (Nest 기본 동작)
      const messages = this.flattenValidationErrors(
        translateErrors(keepTypeErrorsOnly(validationErrors)),
      );
      return new BadRequestException([...new Set(messages)]);
    };
  }
}
