// "YYYY-MM-DD" 값이 달력에 있는 날짜인지 확인하는 검증 데코레이터. (2026-02-30, 2026-13-01 같은 값 차단)
//
// [왜 @IsDateString({ strict: true })를 쓰지 않나?]
//   날짜 필드에는 모양 규칙(@Matches(YYYY-MM-DD))과 "있는 날짜인지" 규칙을 함께 건다.
//   @IsDateString은 모양이 틀린 값(예: "2026/01/01", "tomorrow")에도 따로 실패해서, 모양 오류 하나에
//   "dueDate는 YYYY-MM-DD 형식이어야 합니다."와 "존재하지 않는 날짜입니다."가 같이 나왔다.
//   모양이 틀렸으면 그 날짜가 있는지는 물을 필요가 없으므로, 이 검사는 YYYY-MM-DD 모양일 때만 판단하고
//   그 밖의 값은 통과시켜 모양 규칙(@Matches)의 오류 하나만 남게 한다.
//
// [앞뒤 공백]
//   날짜 필드(납기 dueDate, 목록 필터 dueBefore, 활동 기록 from·to)도 다른 한 줄 입력처럼 앞뒤 공백을 지운 뒤 검사한다.
//   복사해 붙인 "2026-12-01 "처럼 끝에 공백이 붙은 값이 이름·제목과 달리 날짜에서만 400이 되지 않게 하기 위해서다.
//   그래서 이 데코레이터는 검증 규칙과 함께 앞뒤 공백 자르기(@Transform(trimString))도 건다.
//   날짜 필드는 모두 이 데코레이터를 쓰므로 필드마다 @Transform을 따로 붙이지 않아도 빠지는 필드가 없다.
//   @Transform은 검증보다 먼저 적용되어 @Matches도 자른 값을 본다. 가운데 공백("2026- 12-01")은 그대로라 모양 오류다.
//
// 사용: @Matches(YYYY-MM-DD 정규식, { message }) 옆에 @IsExistingDate()
import { Transform } from 'class-transformer';
import { ValidateBy, ValidationOptions } from 'class-validator';
import { trimString } from './trim-string';

const SHAPE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** YYYY-MM-DD 모양이고 달력에 없는 날짜이면 false. 모양이 다르거나 문자열이 아니면 true (다른 규칙이 판단) */
export function isExistingDateOrOtherShape(value: unknown): boolean {
  if (typeof value !== 'string') return true;
  const m = SHAPE.exec(value);
  if (!m) return true;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  // 달·날짜가 범위를 넘으면 Date가 다음 달·해로 넘긴다 (2026-02-30 → 2026-03-02). 넘어가지 않았으면 있는 날짜다.
  // setUTCFullYear를 쓰는 이유: Date.UTC는 연도 0~99를 1900년대로 바꿔 해석한다 (core/common/utils/month.ts makeUtc와 같은 이유)
  const date = new Date(0);
  date.setUTCFullYear(y, mo - 1, d);
  return date.getUTCFullYear() === y && date.getUTCMonth() === mo - 1 && date.getUTCDate() === d;
}

/** 달력에 있는 날짜인지 확인하고, 검증 전에 앞뒤 공백을 지운다 (위 [앞뒤 공백]) */
export function IsExistingDate(options?: ValidationOptions): PropertyDecorator {
  const trim = Transform(trimString);
  const validate = ValidateBy(
    {
      name: 'isExistingDate',
      validator: {
        validate: (value: unknown) => isExistingDateOrOtherShape(value),
        // 다른 검증 문장처럼 앞에 필드 이름을 붙인다 (프론트가 어느 입력칸의 오류인지 알 수 있게)
        // 필드 영문 이름(day 등)과 "은(는)"을 화면에 보이지 않게 일반 문장으로 (QA: "day은(는) …"가 그대로 보였다)
        defaultMessage: () => '달력에 없는 날짜예요. 날짜를 다시 골라 주세요.',
      },
    },
    options,
  );
  return (target: object, propertyKey: string | symbol) => {
    trim(target, propertyKey);
    validate(target, propertyKey);
  };
}
