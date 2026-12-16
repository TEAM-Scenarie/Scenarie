import { plainToInstance } from 'class-transformer';
import { IsOptional, IsString, Length, validateSync } from 'class-validator';
import {
  isWellFormedText,
  multiLineTextProblem,
  MultiLineText,
  normalizeLineBreaks,
  singleLineTextProblem,
  SingleLineText,
  stripUnsafeTextChars,
} from './text-rules';

// 보이지 않는 글자는 소스에 그대로 적지 않고 코드 포인트로 만든다 (편집기·도구가 바꾸거나 숨기지 않게)
const ch = (...cps: number[]) => String.fromCodePoint(...cps);
const LONE_HIGH = String.fromCharCode(0xd800);
const ZWSP = ch(0x200b); // 폭 없는 공백
const ZWJ = ch(0x200d); // 폭 없는 결합자
const RLO = ch(0x202e); // 오른쪽→왼쪽 덮어쓰기
const LRI = ch(0x2066); // 왼쪽→오른쪽 격리
const LS = ch(0x2028); // 줄 구분 문자
const NBSP = ch(0x00a0);

class Sample {
  @IsString()
  @Length(1, 50)
  @SingleLineText()
  name: string;

  @IsOptional()
  @IsString()
  @MultiLineText()
  note?: string;
}

class SampleEach {
  @SingleLineText({ each: true })
  tags: string[];
}

const messagesOf = (value: object) =>
  validateSync(Object.assign(new Sample(), value)).flatMap((e) =>
    Object.values(e.constraints ?? {}),
  );

describe('isWellFormedText', () => {
  it('짝이 맞지 않는 서로게이트가 있으면 false, 짝이 맞는 이모지·일반 글자는 true', () => {
    expect(isWellFormedText('abc캔들')).toBe(true);
    expect(isWellFormedText(ch(0x1f600))).toBe(true); // 😀 (서로게이트 쌍)
    expect(isWellFormedText(`a${LONE_HIGH}b`)).toBe(false);
    expect(isWellFormedText(String.fromCharCode(0xdc00))).toBe(false); // 하위 서로게이트 단독
    expect(isWellFormedText(ch(0x1f600).slice(0, 1))).toBe(false); // 이모지를 UTF-16 단위로 반만 자른 값
  });
});

describe('singleLineTextProblem (이름·제목)', () => {
  it('보통 글자·이모지·결합 이모지·아랍어는 받는다', () => {
    for (const ok of [
      '캔들 촬영',
      'a\\b', // 역슬래시도 보통 글자다
      `${ch(0x1f468)}${ZWJ}${ch(0x1f469)}`, // 결합 이모지 (ZWJ는 보이는 글자와 함께면 받는다)
      `${ch(0x2764)}${ch(0xfe0f)}`, // ❤️ (이형 선택자)
      'مرحبا', // 오른쪽→왼쪽 글자 자체는 받는다
      `a${ZWSP}b`, // 보이는 글자가 있으면 폭 없는 공백이 섞여도 받는다
    ]) {
      expect(singleLineTextProblem(ok)).toBeNull();
    }
  });

  it('줄바꿈·탭·NUL·DEL·C1 제어 문자와 줄 구분 문자는 control', () => {
    for (const bad of [
      'a\nb',
      'a\r\nBcc: x',
      'a\tb',
      `a${ch(0)}b`,
      `a${ch(0x7f)}`,
      `a${ch(0x85)}`,
      `a${LS}b`,
    ]) {
      expect(singleLineTextProblem(bad)).toBe('control');
    }
  });

  it('글자 방향 제어 문자(U+202A~U+202E, U+2066~U+2069)는 bidi', () => {
    expect(singleLineTextProblem(`${RLO}abc`)).toBe('bidi');
    expect(singleLineTextProblem(`a${LRI}b`)).toBe('bidi');
    expect(singleLineTextProblem(`a${ch(0x202a)}b`)).toBe('bidi');
    expect(singleLineTextProblem(`a${ch(0x2069)}b`)).toBe('bidi');
  });

  it('보이는 글자가 없는 값(폭 없는 공백만, 공백류만)은 invisible. 빈 문자열은 길이 규칙에 맡긴다', () => {
    expect(singleLineTextProblem(ZWSP)).toBe('invisible');
    expect(singleLineTextProblem(`${NBSP}${ZWSP}${ch(0xfeff)}`)).toBe('invisible');
    expect(singleLineTextProblem(' ')).toBe('invisible');
    expect(singleLineTextProblem('')).toBeNull();
    expect(singleLineTextProblem(null)).toBeNull(); // 문자열이 아닌 값은 @IsString이 판단
  });
});

describe('multiLineTextProblem (메모·설명)', () => {
  it('줄바꿈(\\n, \\r\\n)과 탭은 받는다', () => {
    expect(multiLineTextProblem('첫 줄\n둘째 줄')).toBeNull();
    expect(multiLineTextProblem('첫 줄\r\n둘째 줄\t탭')).toBeNull();
  });

  it('그 밖의 제어 문자와 \\r 단독은 control, 글자 방향 제어 문자는 bidi, 보이는 글자가 없으면 invisible', () => {
    expect(multiLineTextProblem(`a${ch(0)}b`)).toBe('control');
    expect(multiLineTextProblem(`a${ch(0x1b)}[31m`)).toBe('control'); // ESC (터미널 색 코드)
    expect(multiLineTextProblem('a\rb')).toBe('control');
    expect(multiLineTextProblem(`a${ch(0x9b)}`)).toBe('control');
    expect(multiLineTextProblem(`a\n${RLO}b`)).toBe('bidi');
    expect(multiLineTextProblem(`${ZWSP}\n${ZWSP}`)).toBe('invisible');
  });
});

describe('stripUnsafeTextChars (파일 이름 정리)', () => {
  it('제어 문자·줄 구분 문자·글자 방향 제어 문자만 지우고 나머지는 그대로 둔다', () => {
    expect(stripUnsafeTextChars(`${RLO}gnp.exe`)).toBe('gnp.exe');
    expect(stripUnsafeTextChars(`a\r\nb${ch(0)}c${LS}d\te.png`)).toBe('abcde.png');
    expect(stripUnsafeTextChars(`캔들 ${ch(0x1f600)}.jpg`)).toBe(`캔들 ${ch(0x1f600)}.jpg`);
  });
});

describe('@SingleLineText · @MultiLineText 데코레이터', () => {
  it('어긋난 이유에 맞는 한국어 문구를 낸다', () => {
    expect(messagesOf({ name: 'a\nb' })).toEqual([
      'name에는 줄바꿈·탭 같은 제어 문자를 쓸 수 없어요.',
    ]);
    expect(messagesOf({ name: `${RLO}abc` })).toEqual([
      'name에는 글자 방향 제어 문자를 쓸 수 없어요.',
    ]);
    expect(messagesOf({ name: ZWSP })).toEqual(['name에 보이는 글자가 없어요.']);
    expect(messagesOf({ name: '정상', note: `a${ch(0)}` })).toEqual([
      'note에는 줄바꿈·탭 외의 제어 문자를 쓸 수 없어요.',
    ]);
    expect(messagesOf({ name: '정상', note: '여러\n줄' })).toEqual([]);
  });

  it('each: true면 배열의 각 값을 보고, 문구에 "각 값"이라고 밝힌다', () => {
    const errors = validateSync(Object.assign(new SampleEach(), { tags: ['따뜻한', 'a\nb'] }));
    expect(errors.flatMap((e) => Object.values(e.constraints ?? {}))).toEqual([
      'tags의 각 값에는 줄바꿈·탭 같은 제어 문자를 쓸 수 없어요.',
    ]);
    expect(validateSync(Object.assign(new SampleEach(), { tags: ['따뜻한', '밝은'] }))).toEqual([]);
  });
});

describe('여러 줄 글의 줄바꿈 표기 (normalizeLineBreaks, @MultiLineText 변환)', () => {
  const VT = ch(0x0b); // 세로 탭: Word·PowerPoint의 "줄만 바꾸기"(Shift+Enter)
  const FF = ch(0x0c); // 폼 피드: 쪽 나누기
  const CR = ch(0x0d);

  it('\r\n·\r 단독·U+000B·U+000C를 모두 \n으로 바꾸고 \n·탭은 그대로 둔다', () => {
    expect(normalizeLineBreaks(`첫 줄${VT}둘째 줄${FF}셋째${CR}넷째`)).toBe(
      '첫 줄\n둘째 줄\n셋째\n넷째',
    );
    expect(normalizeLineBreaks('a\r\nb\nc\td')).toBe('a\nb\nc\td');
  });

  class Memo {
    @IsString()
    @MultiLineText()
    note: string;

    @IsOptional()
    @IsString({ each: true })
    @MultiLineText({ each: true })
    notes?: string[];

    @IsOptional()
    @IsString()
    @SingleLineText()
    title?: string;
  }
  const check = (plain: object) => {
    const dto = plainToInstance(Memo, plain);
    return { dto, errors: validateSync(dto).flatMap((e) => Object.values(e.constraints ?? {})) };
  };

  it('여러 줄 글은 가운데의 U+000B·U+000C·\r 단독도 거절하지 않고 줄바꿈으로 받는다 (배열 each 포함)', () => {
    const { dto, errors } = check({ note: `a${VT}b${FF}c${CR}d`, notes: [`x${VT}y`, 1] });
    expect(errors.filter((m) => m.includes('제어 문자'))).toEqual([]);
    expect(dto.note).toBe('a\nb\nc\nd');
    expect(dto.notes?.[0]).toBe('x\ny');
  });

  it('한 줄 글은 지금처럼 가운데의 U+000B를 거절한다', () => {
    const { errors } = check({ note: 'ok', title: `a${VT}b` });
    expect(errors).toEqual(['title에는 줄바꿈·탭 같은 제어 문자를 쓸 수 없어요.']);
  });

  it('문자열이 아닌 값은 바꾸지 않는다 (타입 오류는 @IsString이 낸다)', () => {
    const { dto } = check({ note: 5 });
    expect(dto.note).toBe(5);
  });
});
