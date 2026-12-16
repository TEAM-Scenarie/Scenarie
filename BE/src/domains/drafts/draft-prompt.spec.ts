import { buildDraftPrompt, BriefForPrompt } from './draft-prompt';

const brief: BriefForPrompt = {
  productName: '핸드메이드 캔들',
  productFeatures: '소이왁스,  우드윅',
  purpose: '스마트스토어 상세페이지',
  mood: ['따뜻한', '미니멀'],
  color: ['베이지'],
  lighting: [],
  composition: ['탑뷰'],
};

describe('buildDraftPrompt', () => {
  it('브리프 키워드를 모두 담고, 빈 항목은 넣지 않는다', () => {
    const p = buildDraftPrompt({ brief, hasReferenceImages: false });
    expect(p).toContain('"핸드메이드 캔들"');
    expect(p).toContain('Product details: 소이왁스, 우드윅.'); // 연속 공백 정리
    expect(p).toContain('Mood: 따뜻한, 미니멀.');
    expect(p).toContain('Color palette: 베이지.');
    expect(p).not.toContain('Lighting:'); // 비어 있으면 줄 자체를 뺀다
    expect(p).not.toContain('Reference images');
  });

  it('참조 이미지·원본 지시·이번 수정 지시를 덧붙인다', () => {
    const p = buildDraftPrompt({
      brief,
      hasReferenceImages: true,
      previousInstructions: ['자연광 느낌'],
      instructions: '배경을 더 밝게',
    });
    expect(p).toContain('Reference images');
    expect(p).toContain('Previous direction: 자연광 느낌.');
    expect(p).toContain('Requested changes: 배경을 더 밝게.');
  });

  it('너무 긴 프롬프트는 잘라낸다', () => {
    const p = buildDraftPrompt({
      brief,
      hasReferenceImages: false,
      instructions: 'x'.repeat(10000),
    });
    expect(p.length).toBeLessThanOrEqual(3800);
  });

  it('이모지 중간에서 잘려도 끝에 짝 없는 반쪽 문자를 남기지 않는다', () => {
    // 앞부분 길이에 따라 자르는 위치가 이모지(2칸)의 앞·뒤 어느 쪽에 걸릴지 달라지므로 두 경우를 모두 만든다
    for (const lead of ['', 'x']) {
      const p = buildDraftPrompt({
        brief,
        hasReferenceImages: false,
        instructions: lead + '😀'.repeat(5000),
      });
      expect(p.length).toBeLessThanOrEqual(3800);
      // 어디에도 짝 없는 반쪽 문자가 없다 (줄이는 위치가 중간일 수 있으므로 전체를 본다)
      expect(p).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
    }
  });

  it('브리프·원본 지시가 길어도 이번 수정 지시는 잘리지 않는다', () => {
    const instructions = '배경을 흰색으로 바꾸고 제품을 더 크게';
    const p = buildDraftPrompt({
      brief: { ...brief, productFeatures: '특징 '.repeat(800), purpose: '목적 '.repeat(800) },
      hasReferenceImages: true,
      previousInstructions: ['이전 지시 '.repeat(800)],
      instructions,
    });
    expect(p.length).toBeLessThanOrEqual(3800);
    expect(p).toContain(`Requested changes: ${instructions}.`);
    expect(p).toContain('Mood: 따뜻한, 미니멀.'); // 짧은 키워드도 남는다
    expect(p).toContain('High resolution');
  });

  it('길이가 넘치지 않으면 아무것도 줄이지 않는다', () => {
    const p = buildDraftPrompt({
      brief,
      hasReferenceImages: false,
      previousInstructions: ['자연광'],
      instructions: '더 밝게',
    });
    expect(p).not.toContain('…');
    expect(p).toContain('Product details: 소이왁스, 우드윅.');
  });

  // 프롬프트 최대 길이 (draft-prompt.ts MAX_PROMPT_LENGTH, UTF-16 코드 단위)
  const MAX_PROMPT_LENGTH = 3800;
  // 짝 없는 서로게이트(이모지 반쪽)가 어디에도 없는지
  const LONE_SURROGATE = /[�-�](?![�-�])|(?<![�-�])[�-�]/;
  // 검증(보이는 글자 30자)을 통과하는 긴 키워드 20개: 이모지 29개 + 서로 다른 영문자 1개 (UTF-16으로 59)
  const maxKeywords = Array.from(
    { length: 20 },
    (_, i) => '😀'.repeat(29) + String.fromCharCode(65 + i),
  );

  it('검증을 통과한 최대 키워드(이모지)만으로 상한을 넘어도 이번 지시는 남고, 키워드를 줄여 상한 안에 든다', () => {
    const instructions = 'CHANGE_BACKGROUND_TO_WHITE';
    const p = buildDraftPrompt({
      brief: {
        ...brief,
        mood: maxKeywords,
        color: maxKeywords,
        lighting: maxKeywords,
        composition: maxKeywords,
      },
      hasReferenceImages: true,
      instructions,
    });
    expect(p.length).toBeLessThanOrEqual(MAX_PROMPT_LENGTH);
    expect(p).toContain(`Requested changes: ${instructions}.`);
    expect(p).toContain('High resolution');
    expect(p).toContain('Reference images');
    expect(p).not.toMatch(LONE_SURROGATE);
    // 한 분류만 통째로 사라지지 않고 네 분류 모두 앞쪽 키워드가 남는다 (뒤에서부터 뺀다)
    for (const label of ['Mood', 'Color palette', 'Lighting', 'Composition']) {
      expect(p).toContain(`${label}: ${maxKeywords[0]}, ${maxKeywords[1]}`);
    }
    // 넘친 만큼만 줄였으므로 상한에서 크게 모자라지 않는다 (키워드 하나 + 구분자 길이 이내)
    expect(p.length).toBeGreaterThan(MAX_PROMPT_LENGTH - 62);
  });

  it('모든 항목이 검증 상한(이모지)이어도 이번 지시는 한 글자도 줄지 않는다', () => {
    const emoji = (n: number) => '😀'.repeat(n);
    const instructions = emoji(999) + '끝'; // 지시 1000자(보이는 글자) = UTF-16 1999
    const p = buildDraftPrompt({
      brief: {
        productName: emoji(200),
        productFeatures: emoji(5000),
        purpose: emoji(5000),
        mood: maxKeywords,
        color: maxKeywords,
        lighting: maxKeywords,
        composition: maxKeywords,
      },
      hasReferenceImages: true,
      previousInstructions: Array.from({ length: 9 }, () => emoji(1000)),
      instructions,
    });
    expect(p.length).toBeLessThanOrEqual(MAX_PROMPT_LENGTH);
    expect(p).toContain(`Requested changes: ${instructions}.`);
    expect(p).toContain(`"${emoji(200)}"`); // 제품명도 그대로
    expect(p).not.toMatch(LONE_SURROGATE);
  });

  it('이전 지시가 여러 개면 오래된 것부터 순서대로 번호를 붙이고, 충돌 시 우선순위를 적는다', () => {
    const p = buildDraftPrompt({
      brief,
      hasReferenceImages: false,
      previousInstructions: ['빨간 리본 추가', '정면 시점'],
      instructions: '조명 더 밝게',
    });
    expect(p).toContain('Previous directions, oldest first: 1) 빨간 리본 추가. 2) 정면 시점.');
    expect(p).toContain('a later one overrides an earlier one');
    expect(p).toContain('the requested changes below override them all');
    expect(p).toContain('Requested changes: 조명 더 밝게.');
    expect(p.indexOf('Previous directions')).toBeLessThan(p.indexOf('Requested changes'));
  });

  it('넘치면 가장 오래된 이전 지시부터 줄이고 최근 지시와 이번 지시는 남긴다', () => {
    const oldest = 'OLDEST ' + 'a'.repeat(2000);
    const middle = 'MIDDLE ' + 'b'.repeat(2000);
    const newest = 'NEWEST ' + 'c'.repeat(1500);
    const p = buildDraftPrompt({
      brief,
      hasReferenceImages: false,
      previousInstructions: [oldest, middle, newest],
      instructions: '배경을 흰색으로',
    });
    expect(p.length).toBeLessThanOrEqual(MAX_PROMPT_LENGTH);
    expect(p).not.toContain('OLDEST'); // 가장 오래된 지시가 통째로 빠짐
    expect(p).toContain('1) MIDDLE '); // 다음으로 오래된 지시는 넘치는 만큼만 줄어 남음
    expect(p).not.toContain(middle);
    expect(p).toContain(`2) ${newest}.`); // 가장 최근 지시는 그대로
    expect(p).toContain('Requested changes: 배경을 흰색으로.');
    // 이전 지시를 줄이는 것으로 충분했으므로 브리프는 그대로
    expect(p).toContain('Product details: 소이왁스, 우드윅.');
    expect(p).toContain('Mood: 따뜻한, 미니멀.');
  });
});
