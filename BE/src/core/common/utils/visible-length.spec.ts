// 보이는 글자(그래핌) 기준 글자 수 검증(visible-length.ts) 단위 테스트
import { validateSync } from 'class-validator';
import {
  codePointCapFor,
  MaxVisibleChars,
  TEXT_MAX_CODE_POINTS,
  visibleLength,
} from './visible-length';

class Memo {
  @MaxVisibleChars(5000)
  memo: string;
}

class Keywords {
  @MaxVisibleChars(30, { each: true })
  mood: string[];
}

const FAMILY = '👨‍👩‍👧'; // 사람 3 + ZWJ 2 = 코드 포인트 5개, UTF-8 18바이트

const memoErrors = (memo: string) =>
  validateSync(Object.assign(new Memo(), { memo })).flatMap((e) =>
    Object.values(e.constraints ?? {}),
  );
const keywordErrors = (mood: string[]) =>
  validateSync(Object.assign(new Keywords(), { mood })).flatMap((e) =>
    Object.values(e.constraints ?? {}),
  );

describe('visibleLength', () => {
  it('화면에서 한 글자로 보이는 묶음을 1자로 센다', () => {
    expect(visibleLength('캔들')).toBe(2);
    expect(visibleLength(FAMILY)).toBe(1); // ZWJ 이음
    expect(visibleLength('🇰🇷')).toBe(1); // 국기 (지역 표시 문자 2개)
    expect(visibleLength('👍🏽')).toBe(1); // 피부색 수정자
    expect(visibleLength('é')).toBe(1); // 결합 문자
    expect(visibleLength('각')).toBe(1); // 자모로 조합한 한 음절 (각)
    expect(visibleLength('❤️')).toBe(1); // 이형 선택자
    expect(visibleLength('')).toBe(0);
  });
});

describe('MaxVisibleChars', () => {
  it('키워드: 가족 이모지 30개는 30자라 통과, 31개는 거절', () => {
    expect(keywordErrors([FAMILY.repeat(30)])).toEqual([]);
    expect(keywordErrors(['🇰🇷'.repeat(30), '👍🏽'.repeat(30), 'é'.repeat(30)])).toEqual([]);
    expect(keywordErrors([FAMILY.repeat(31)])).toEqual([
      'each value in mood must be shorter than or equal to 30 characters',
    ]);
  });

  it('긴 글: 가족 이모지 1001개(코드 포인트 5005개)도 5000자 안이면 통과', () => {
    expect(memoErrors(FAMILY.repeat(1001))).toEqual([]);
    expect(memoErrors('가'.repeat(5000))).toEqual([]);
    expect(memoErrors('가'.repeat(5001))).toEqual([
      'memo must be shorter than or equal to 5000 characters',
    ]);
  });

  it('보이는 글자로는 상한 안이어도 코드 포인트 상한을 넘으면 거절한다 (TEXT 컬럼 크기)', () => {
    expect(codePointCapFor(5000)).toBe(TEXT_MAX_CODE_POINTS);
    expect(codePointCapFor(30)).toBe(300);
    // 결합 문자를 아주 많이 붙인 한 글자: 보이는 글자 1자, 코드 포인트 16,001개
    const zalgo = `a${'́'.repeat(TEXT_MAX_CODE_POINTS)}`;
    expect(visibleLength(zalgo)).toBe(1);
    expect(memoErrors(zalgo)).toEqual([
      `memo is too long: emoji sequences and combined characters count as several code points (at most ${TEXT_MAX_CODE_POINTS} code points)`,
    ]);
    // 상한(16,000개)에 딱 맞는 가족 이모지 3200개는 통과하고, TEXT(65,535바이트)에도 들어간다
    const full = FAMILY.repeat(3200);
    expect(memoErrors(full)).toEqual([]);
    expect(Buffer.byteLength(full, 'utf8')).toBeLessThanOrEqual(65_535);
    expect(memoErrors(FAMILY.repeat(3201))).toHaveLength(1);
  });

  it('문자열이 아니면 통과시킨다 (형식 검사는 IsString이 맡는다)', () => {
    expect(memoErrors(123 as unknown as string)).toEqual([]);
  });
});
