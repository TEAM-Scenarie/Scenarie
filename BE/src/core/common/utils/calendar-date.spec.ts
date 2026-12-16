import { plainToInstance } from 'class-transformer';
import { IsOptional, Matches, validateSync } from 'class-validator';
import { IsExistingDate, isExistingDateOrOtherShape } from './calendar-date';

class Sample {
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'day는 YYYY-MM-DD 형식이어야 합니다.' })
  @IsExistingDate()
  day: string;
}

const messagesOf = (day: string) =>
  validateSync(Object.assign(new Sample(), { day })).flatMap((e) =>
    Object.values(e.constraints ?? {}),
  );

describe('isExistingDateOrOtherShape', () => {
  it('달력에 있는 날짜는 true (윤년 2월 29일 포함)', () => {
    expect(isExistingDateOrOtherShape('2026-01-31')).toBe(true);
    expect(isExistingDateOrOtherShape('2028-02-29')).toBe(true);
    expect(isExistingDateOrOtherShape('0099-12-31')).toBe(true); // 두 자리 연도를 1900년대로 바꾸지 않는다
  });

  it('YYYY-MM-DD 모양인데 없는 날짜는 false', () => {
    for (const bad of [
      '2026-02-30',
      '2027-02-29',
      '2026-13-01',
      '2026-00-10',
      '2026-04-31',
      '2026-01-00',
    ]) {
      expect(isExistingDateOrOtherShape(bad)).toBe(false);
    }
  });

  it('모양이 다르거나 문자열이 아니면 판단하지 않는다 (true, 모양 규칙이 따로 거절)', () => {
    for (const other of ['2026/01/01', 'tomorrow', '2026-1-1', 20260101, null]) {
      expect(isExistingDateOrOtherShape(other)).toBe(true);
    }
  });
});

describe('@IsExistingDate', () => {
  it('모양이 틀린 값에는 모양 오류 하나만, 없는 날짜에는 "존재하지 않는 날짜"만 나온다', () => {
    expect(messagesOf('2026/01/01')).toEqual(['day는 YYYY-MM-DD 형식이어야 합니다.']);
    expect(messagesOf('2026-02-30')).toEqual(['달력에 없는 날짜예요. 날짜를 다시 골라 주세요.']);
    expect(messagesOf('2026-02-28')).toEqual([]);
  });
});

describe('IsExistingDate의 앞뒤 공백 자르기', () => {
  class Query {
    @IsOptional()
    @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'day는 YYYY-MM-DD 형식이어야 합니다.' })
    @IsExistingDate()
    day?: string | null;
  }
  const check = (day: unknown) => {
    const dto = plainToInstance(Query, { day });
    return { dto, errors: validateSync(dto).flatMap((e) => Object.values(e.constraints ?? {})) };
  };

  it('앞뒤 공백(탭·줄바꿈 포함)은 지운 뒤 검사한다', () => {
    for (const raw of ['2026-12-01 ', ' 2026-12-01', '\t2026-12-01\n']) {
      const { dto, errors } = check(raw);
      expect(errors).toEqual([]);
      expect(dto.day).toBe('2026-12-01');
    }
  });

  it('가운데 공백·없는 날짜는 지금처럼 400 문구, null은 그대로', () => {
    expect(check('2026- 12-01').errors).toEqual(['day는 YYYY-MM-DD 형식이어야 합니다.']);
    expect(check(' 2026-02-30 ').errors).toEqual([
      '달력에 없는 날짜예요. 날짜를 다시 골라 주세요.',
    ]);
    expect(check(null).dto.day).toBeNull();
  });
});
