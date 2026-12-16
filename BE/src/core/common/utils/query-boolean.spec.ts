import { plainToInstance, Transform } from 'class-transformer';
import { IsBoolean, IsOptional, validateSync } from 'class-validator';
import { queryBoolean } from './query-boolean';

class Query {
  @IsOptional()
  @Transform(queryBoolean)
  @IsBoolean()
  flag?: boolean;
}

/** 전역 ValidationPipe(transform: true)처럼 변환한 뒤 검증한다 */
const parse = (flag: unknown) => {
  const q = plainToInstance(Query, { flag });
  return { value: q.flag, ok: validateSync(q).length === 0 };
};

describe('queryBoolean', () => {
  it('"true"·"false"와 boolean 값은 boolean으로 바꾼다', () => {
    expect(parse('true')).toEqual({ value: true, ok: true });
    expect(parse('false')).toEqual({ value: false, ok: true });
    expect(parse(true)).toEqual({ value: true, ok: true });
    expect(parse(false)).toEqual({ value: false, ok: true });
  });

  it('생략하면 그대로 비어 있다', () => {
    expect(parse(undefined)).toEqual({ value: undefined, ok: true });
  });

  it('그 밖의 값은 false로 바꾸지 않고 그대로 넘겨 검증에서 거절된다', () => {
    for (const v of ['1', '0', 'TRUE', 'yes', '', ['true', 'true']]) {
      const r = parse(v);
      expect(r.value).toEqual(v);
      expect(r.ok).toBe(false);
    }
  });
});
