// 검증 오류 문장의 한국어 변환 (validation-messages.ts) 단위 테스트.
// 원문은 class-validator가 실제로 만든 문장을 쓴다: 라이브러리를 올려 원문 모양이 바뀌면 여기서 먼저 드러난다.
import 'reflect-metadata'; // @Type(중첩 DTO)이 쓰는 메타데이터 API (앱에서는 Nest가 불러 둔다)
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  ArrayNotEmpty,
  Equals,
  IsArray,
  IsBoolean,
  IsDateString,
  IsEmail,
  IsEnum,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsNumber,
  IsObject,
  IsString,
  Length,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
  validateSync,
} from 'class-validator';
import { IsAccountEmail } from './utils/account-email';
import { MaxCodePoints } from './utils/max-code-points';
import { MaxVisibleChars } from './utils/visible-length';
import { translateValidationMessage } from './validation-messages';

enum Color {
  RED = 'RED',
  BLUE = 'BLUE',
}

/** 필드 v 하나에 검증 규칙 하나를 건 객체 (클래스 식에는 데코레이터 문법을 쓸 수 없어 직접 적용한다) */
function dtoWith(decorator: PropertyDecorator): object {
  class Dto {
    v: unknown;
  }
  decorator(Dto.prototype, 'v');
  return new Dto();
}

/** 규칙 하나만 걸린 필드에 값을 넣어 class-validator가 만든 원문과 그 번역을 돌려준다 */
function translated(make: () => object, value: unknown): string[] {
  const dto = make() as Record<string, unknown>;
  dto.v = value;
  return validateSync(dto).flatMap((e) =>
    Object.values(e.constraints ?? {}).map((m) => translateValidationMessage(m, e.property)),
  );
}

describe('translateValidationMessage', () => {
  it.each<[string, () => object, unknown, string]>([
    ['IsString', () => dtoWith(IsString()), 1, 'v 항목은 문자열이어야 해요.'],
    ['IsNotEmpty', () => dtoWith(IsNotEmpty()), '', 'v 항목은 비어 있을 수 없어요.'],
    ['IsEmail', () => dtoWith(IsEmail()), 'x', 'v 항목은 올바른 이메일 주소여야 해요.'],
    [
      'IsAccountEmail',
      () => dtoWith(IsAccountEmail()),
      'x',
      'v 항목은 올바른 이메일 주소여야 해요.',
    ],
    ['MaxLength', () => dtoWith(MaxLength(3)), 'abcd', 'v 항목은 3자 이하여야 해요.'],
    ['MinLength', () => dtoWith(MinLength(3)), 'ab', 'v 항목은 3자 이상이어야 해요.'],
    ['Length(짧음)', () => dtoWith(Length(2, 5)), 'a', 'v 항목은 2자 이상이어야 해요.'],
    ['Length(김)', () => dtoWith(Length(2, 5)), 'abcdef', 'v 항목은 5자 이하여야 해요.'],
    ['MaxCodePoints', () => dtoWith(MaxCodePoints(3)), 'abcd', 'v 항목은 3자 이하여야 해요.'],
    ['MaxVisibleChars', () => dtoWith(MaxVisibleChars(3)), 'abcd', 'v 항목은 3자 이하여야 해요.'],
    ['IsInt', () => dtoWith(IsInt()), '2', 'v 항목은 정수여야 해요.'],
    ['IsNumber', () => dtoWith(IsNumber()), 'x', 'v 항목은 숫자여야 해요.'],
    ['Min', () => dtoWith(Min(1)), 0, 'v 항목은 1 이상이어야 해요.'],
    ['Max', () => dtoWith(Max(3)), 4, 'v 항목은 3 이하여야 해요.'],
    ['IsIn', () => dtoWith(IsIn(['a', 'b'])), 'c', 'v 항목은 다음 값 중 하나여야 해요: a, b'],
    [
      'IsEnum',
      () => dtoWith(IsEnum(Color)),
      'GREEN',
      'v 항목은 다음 값 중 하나여야 해요: RED, BLUE',
    ],
    ['ArrayMaxSize', () => dtoWith(ArrayMaxSize(2)), [1, 2, 3], 'v 항목은 2개 이하여야 해요.'],
    ['ArrayMinSize', () => dtoWith(ArrayMinSize(2)), [1], 'v 항목은 2개 이상이어야 해요.'],
    ['ArrayNotEmpty', () => dtoWith(ArrayNotEmpty()), [], 'v 항목은 비어 있을 수 없어요.'],
    ['IsArray', () => dtoWith(IsArray()), 'x', 'v 항목은 배열이어야 해요.'],
    ['IsBoolean', () => dtoWith(IsBoolean()), 'true', 'v 항목은 true 또는 false여야 해요.'],
    ['IsObject', () => dtoWith(IsObject()), 'x', 'v 항목은 객체여야 해요.'],
    [
      'IsDateString',
      () => dtoWith(IsDateString()),
      'x',
      'v 항목은 올바른 날짜·시각(ISO 8601) 형식이어야 해요.',
    ],
    ['Matches(문구 없음)', () => dtoWith(Matches(/^a+$/)), 'b', 'v 항목의 형식이 올바르지 않아요.'],
    ['Equals', () => dtoWith(Equals(true)), false, 'v 항목은 true이어야 해요.'],
  ])('%s', (_name, make, value, expected) => {
    expect(translated(make, value)).toEqual([expected]);
  });

  it('배열의 각 값(each: true)은 "<필드>의 각 값은"으로 바꾼다', () => {
    class Each {
      @IsEmail({}, { each: true })
      @MaxLength(3, { each: true })
      v: unknown;
    }
    // 규칙의 순서는 class-validator가 정하므로 정렬해 비교한다
    expect(translated(() => new Each(), ['abcd']).sort()).toEqual(
      [
        'v 항목의 각 값은 올바른 이메일 주소여야 해요.',
        'v 항목의 각 값은 3자 이하여야 해요.',
      ].sort(),
    );
  });

  it('합쳐진 글자가 많아 코드 포인트 상한을 넘은 경우(MaxVisibleChars)도 한국어로', () => {
    // 보이는 글자는 1자(e + 결합 악센트 12개)지만 코드 포인트는 13개 → 상한(1자 × 10) 초과
    const heavy = String.fromCodePoint(0x65, ...Array<number>(12).fill(0x301));
    class Tag {
      @MaxVisibleChars(1)
      v: unknown;
    }
    const [message] = translated(() => new Tag(), heavy);
    expect(message).toMatch(/^v 항목이 너무 길어요\. .*코드 포인트 최대 10개/);
  });

  it('직접 정한 한국어 문구는 그대로 둔다', () => {
    expect(translateValidationMessage('due는 YYYY-MM-DD 형식이어야 합니다.', 'due')).toBe(
      'due는 YYYY-MM-DD 형식이어야 합니다.',
    );
    expect(translateValidationMessage('존재하지 않는 날짜예요.', 'due')).toBe(
      '존재하지 않는 날짜예요.',
    );
  });

  it('DTO에 없는 필드·중첩 DTO가 아닌 값(Nest·class-validator 문구)도 한국어로', () => {
    expect(translateValidationMessage('property extra should not exist', 'extra')).toBe(
      '알 수 없는 항목(extra)은 보낼 수 없어요.',
    );
    class Child {
      @IsInt()
      n: number;
    }
    class Parent {
      @ValidateNested()
      @Type(() => Child)
      child: unknown;
    }
    expect(translated(() => new Parent(), undefined)).toEqual([]); // 값이 없으면 nested 검사 안 함
    const errors = validateSync(Object.assign(new Parent(), { child: 'x' }));
    expect(
      errors.flatMap((e) =>
        Object.values(e.constraints ?? {}).map((m) => translateValidationMessage(m, e.property)),
      ),
    ).toEqual(['child 항목은 객체 또는 배열이어야 해요.']);
  });

  it('표에 없는 영어 기본 문구도 영어로 내보내지 않는다', () => {
    expect(translateValidationMessage('v must be a hexadecimal color', 'v')).toBe(
      'v 항목의 값이 올바르지 않아요.',
    );
    // 필드 이름으로 시작하지 않는 낯선 문장은 건드리지 않는다 (모양을 모르면 바꾸지 않음)
    expect(translateValidationMessage('something else', 'v')).toBe('something else');
  });
});

describe('필드 이름을 한국어로 (FIELD_LABELS)', () => {
  it('아는 필드는 한국어 이름과 받침에 맞는 조사로', () => {
    expect(
      translateValidationMessage('agreeTerms should not be null or undefined', 'agreeTerms'),
    ).toBe('이용약관 동의는 꼭 보내야 해요.');
    expect(translateValidationMessage('email must be an email', 'email')).toBe(
      '이메일은 올바른 이메일 주소여야 해요.',
    );
  });
  it('표에 있는 필드가 DTO에 없으면 한국어 이름으로', () => {
    expect(translateValidationMessage('property reason should not exist', 'reason')).toBe(
      '사유는 여기서 보낼 수 없어요.',
    );
  });
  it('모르는 필드는 "<영문> 항목"으로 조사가 깨지지 않게', () => {
    expect(translateValidationMessage('zzz must be a string', 'zzz')).toBe(
      'zzz 항목은 문자열이어야 해요.',
    );
  });
});
