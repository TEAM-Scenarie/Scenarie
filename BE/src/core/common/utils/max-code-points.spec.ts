import { Length, validateSync } from 'class-validator';
import { codePointLength, MaxCodePoints, truncateCodePoints } from './max-code-points';

class Sample {
  @Length(1, 5)
  @MaxCodePoints(5)
  title: string;
}

class SampleEach {
  @MaxCodePoints(3, { each: true })
  tags: string[];
}

const errorsOf = (title: string) =>
  validateSync(Object.assign(new Sample(), { title })).flatMap((e) =>
    Object.keys(e.constraints ?? {}),
  );

describe('codePointLength', () => {
  it('서로게이트 쌍은 1개, 이형 선택자는 따로 1개로 센다 (MySQL utf8mb4 VARCHAR 기준)', () => {
    expect(codePointLength('abc')).toBe(3);
    expect(codePointLength('캔들')).toBe(2);
    expect(codePointLength('😀')).toBe(1); // U+1F600 (UTF-16 길이 2)
    expect(codePointLength('❤️')).toBe(2); // U+2764 + U+FE0F
    expect(codePointLength('a︎')).toBe(2);
  });
});

describe('truncateCodePoints', () => {
  it('경계에 서로게이트 쌍이 걸려도 문자를 반으로 가르지 않고 코드 포인트 단위로 자른다', () => {
    const value = 'x'.repeat(49) + '😀' + 'y'; // UTF-16 길이 52, 코드 포인트 51개
    const cut = truncateCodePoints(value, 50);
    expect(cut).toBe('x'.repeat(49) + '😀');
    expect(codePointLength(cut)).toBe(50);
    // 짝이 없는 서로게이트가 남지 않는다 (isWellFormed 대신 직접 확인: 마지막 UTF-16 단위가 하위 서로게이트)
    expect(cut.charCodeAt(cut.length - 1)).toBe(0xde00);
  });

  it('상한 이하이면 그대로 돌려준다', () => {
    expect(truncateCodePoints('캔들😀', 3)).toBe('캔들😀');
    expect(truncateCodePoints('', 50)).toBe('');
  });
});

describe('MaxCodePoints', () => {
  it('Length가 1글자로 세는 "문자 + 이형 선택자"를 2글자로 세어 상한을 넘으면 거절한다', () => {
    const value = 'a️'.repeat(5); // isLength 기준 5글자, 코드 포인트 10개
    expect(errorsOf(value)).toEqual(['maxCodePoints']);
  });

  it('코드 포인트 수가 상한 이하이면 통과한다 (이모지·한글 포함)', () => {
    expect(errorsOf('😀😀캔들a')).toEqual([]);
    expect(errorsOf('❤️❤️a')).toEqual([]);
  });

  it('each 옵션이면 배열의 각 요소를 확인한다', () => {
    const ok = validateSync(Object.assign(new SampleEach(), { tags: ['abc', '❤️'] }));
    const bad = validateSync(Object.assign(new SampleEach(), { tags: ['abc', '❤️❤️'] }));
    expect(ok).toHaveLength(0);
    expect(bad).toHaveLength(1);
    expect(Object.values(bad[0].constraints ?? {})[0]).toBe(
      'each value in tags must be shorter than or equal to 3 characters',
    );
  });
});
