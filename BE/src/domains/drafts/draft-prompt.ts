// 브리프 + 지시문 → AI 이미지 생성 프롬프트. (순수 함수, draft-prompt.spec.ts에서 테스트)
//
// [왜 영어 틀인가?]
//   대부분의 이미지 생성 모델은 영어 프롬프트에서 가장 안정적으로 동작한다.
//   브리프의 한국어 키워드(따뜻한, 베이지 …)는 그대로 넣고, 문장 틀만 영어로 둔다.
//   (모델이 한국어도 잘 이해하면 틀만 바꾸면 된다)
//
// [프롬프트에 무엇이 들어가나]
//   제품명·특징·홍보 목적 + 분위기·색감·조명·구도 키워드 + 이번 버전의 지시(수정 요청)
//   + 수정 시안이면 그 버전이 이어받은 이전 수정 지시들(오래된 것 → 최근 것)을 맥락으로 덧붙인다.
//   만들어진 프롬프트는 draft_versions.prompt에 저장되어, 나중에 무엇으로 만들었는지 확인할 수 있다.

/** 프롬프트에 필요한 브리프 값 (briefs 테이블의 해당 컬럼) */
export interface BriefForPrompt {
  productName: string;
  productFeatures: string;
  purpose: string;
  mood: string[];
  color: string[];
  lighting: string[];
  composition: string[];
}

export interface PromptInput {
  brief: BriefForPrompt;
  instructions?: string | null; // 이번 버전의 요청·수정 지시
  /**
   * 수정 시안일 때 이 버전이 이어받는 이전 수정 지시들. 오래된 것 → 최근 것 순서
   * (draft.service.ts earlierInstructions가 원본 버전에서 거슬러 올라가며 모은다). 새 시안이면 빈 목록이나 생략.
   */
  previousInstructions?: readonly string[];
  documents?: string; // 프로젝트 PDF 문서에서 뽑은 글 (document-notes.ts). 넘치면 가장 먼저 줄인다
  hasReferenceImages: boolean; // 제품 사진을 생성기에 실제로 넘기는지 (사진이 있어도 생성기가 받지 않으면 false. draft.service.ts)
}

/**
 * 프롬프트 최대 길이. 단위는 UTF-16 코드 단위(자바스크립트 문자열의 length)다.
 *
 * [왜 이 단위로 세나?]
 *   OpenAI 호환 이미지 API(openai-image.generator.ts)는 프롬프트 상한을 "글자 수"로만 안내하고, 공급사·게이트웨이가
 *   코드 포인트로 세는지 UTF-16으로 세는지는 정해져 있지 않다 (상한을 정하는 환경 변수도 따로 없다).
 *   UTF-16 길이는 언제나 코드 포인트 수보다 크거나 같으므로, UTF-16으로 이 값 안에 들면 코드 포인트로 세는 공급사에서도
 *   반드시 안에 든다. 그래서 더 엄격한 UTF-16 하나로만 센다. 대부분의 모델 한도(약 4000자)보다 조금 작게 둔다.
 *
 * [입력 검증과 단위가 다르다]
 *   브리프 키워드·긴 글과 지시의 입력 검증은 보이는 글자(그래핌)로 센다 (core/common/utils/visible-length.ts).
 *   그래서 "30자" 키워드도 가족 이모지(👨‍👩‍👧, UTF-16 8)로 채우면 UTF-16으로는 240이 되고, 1000자 지시는 UTF-16으로
 *   수천이 될 수 있다. 이 함수는 검증 상한에 기대지 않고 실제로 만든 문자열의 length를 재서 줄이므로,
 *   검증을 통과한 어떤 입력이 와도 결과는 이 값을 넘지 않는다.
 */
const MAX_PROMPT_LENGTH = 3800;

/**
 * 이번 지시를 줄여야 할 때도 최소한 남기는 길이 (UTF-16).
 * 지시는 검증에서 보이는 글자 1000자까지라, 한글·영문 지시(UTF-16 1000 안팎)는 다른 글을 모두 줄이면 실제로는 줄일 일이 없다.
 * 이모지 묶음처럼 한 글자가 UTF-16 여러 개인 지시나 검증을 거치지 않은 값(아주 긴 제품명 등)이 와도
 * 지시가 통째로 사라지지 않게 이 길이까지는 남긴다
 */
const MIN_INSTRUCTIONS_LENGTH = 500;

const KEYWORD_KEYS = ['mood', 'color', 'lighting', 'composition'] as const;
type KeywordKey = (typeof KEYWORD_KEYS)[number];
const KEYWORD_LABELS: Record<KeywordKey, string> = {
  mood: 'Mood',
  color: 'Color palette',
  lighting: 'Lighting',
  composition: 'Composition',
};

const list = (label: string, words: string[]) =>
  words.length ? `${label}: ${words.join(', ')}.` : null;
const clean = (s: string | null | undefined) => (s ?? '').replace(/\s+/g, ' ').trim();

/**
 * 문자열을 by만큼(UTF-16) 줄이고 끝에 …를 붙인다. 다 줄이면 빈 문자열.
 * 길이는 MAX_PROMPT_LENGTH와 같은 UTF-16으로 세되, 이모지(서로게이트 쌍) 중간에서 잘려
 * 끝에 짝 없는 반쪽이 남으면 떼어 낸다 (요청 본문이 깨지지 않게)
 */
const shorten = (s: string, by: number): string => {
  const keep = s.length - by - 1; // …(1자) 자리
  return keep <= 0 ? '' : `${s.slice(0, keep).replace(/[\uD800-\uDBFF]$/, '')}…`;
};

/** shorten과 같지만 min보다 짧게는 줄이지 않는다 (이미 min 이하면 그대로) */
const shortenTo = (s: string, by: number, min: number): string =>
  s.length <= min ? s : shorten(s, Math.min(by, s.length - min));

/**
 * 이전 수정 지시 줄. 여러 개면 번호를 붙여 순서를 드러내고, 충돌할 때 어느 쪽을 따를지 문장으로 적는다.
 *   - 이전 지시끼리는 나중 것이 앞의 것을 덮는다 (예: "빨간 리본" 뒤에 "리본 빼기")
 *   - 이번 지시(Requested changes)는 이전 지시 전부보다 우선한다
 * 하나뿐이면 전과 같은 "Previous direction: …." 형태를 유지한다
 */
const renderPrevious = (previous: string[], hasInstructions: boolean): string | null => {
  if (previous.length === 0) return null;
  if (previous.length === 1) {
    const note = hasInstructions
      ? ' (If this conflicts with the requested changes below, follow the requested changes.)'
      : '';
    return `Previous direction: ${previous[0]}.${note}`;
  }
  const items = previous.map((p, i) => `${i + 1}) ${p}.`).join(' ');
  const note = hasInstructions
    ? ' (Where these conflict, a later one overrides an earlier one, and the requested changes below override them all.)'
    : ' (Where these conflict, a later one overrides an earlier one.)';
  return `Previous directions, oldest first: ${items}${note}`;
};

export function buildDraftPrompt(input: PromptInput): string {
  const { brief } = input;
  const previousInput = input.previousInstructions ?? [];
  // 길이가 넘칠 때 줄일 수 있는 값들. 아래 render가 이 값으로 프롬프트를 만든다
  const text = {
    productName: clean(brief.productName),
    features: clean(brief.productFeatures),
    purpose: clean(brief.purpose),
    instructions: clean(input.instructions),
    documents: clean(input.documents),
  };
  // 이전 지시: 오래된 것 → 최근 것. 빈 지시는 뺀다
  const previous = previousInput.map(clean).filter(Boolean);
  // 키워드는 앞쪽이 먼저 고른(더 중요한) 것으로 보고, 줄일 때 뒤에서부터 뺀다. 원본 배열은 건드리지 않는다
  const keywords: Record<KeywordKey, string[]> = {
    mood: [...brief.mood],
    color: [...brief.color],
    lighting: [...brief.lighting],
    composition: [...brief.composition],
  };
  const render = () =>
    [
      `Professional commercial product photograph of "${text.productName}".`,
      text.features ? `Product details: ${text.features}.` : null,
      text.purpose ? `Intended use: ${text.purpose}.` : null,
      ...KEYWORD_KEYS.map((k) => list(KEYWORD_LABELS[k], keywords[k])),
      text.documents ? `Notes from the client's documents: ${text.documents}.` : null,
      input.hasReferenceImages
        ? 'Reference images: the first images show the actual product - keep it identical (shape, label, logo, colors). Any later images are mood/style references only - follow their feel, not their objects.'
        : null,
      renderPrevious(previous, text.instructions !== ''),
      text.instructions ? `Requested changes: ${text.instructions}.` : null,
      'High resolution, realistic, no text overlays, no watermark.',
    ]
      .filter(Boolean)
      .join('\n');

  // [길면 덜 중요한 글부터 줄인다 — 이번 지시의 자리는 맨 마지막까지 지킨다]
  //   전체를 이어 붙인 뒤 끝에서 자르면, 맨 뒤에 있는 "이번 수정 지시"가 가장 먼저 잘려 나간다.
  //   수정 시안은 그 지시를 반영하려고 만드는 것이므로, 넘칠 때는 아래 순서로 필요한 만큼만 줄이고
  //   이번 지시는 다른 글을 모두 줄인 뒤에도 넘칠 때만, 그것도 MIN_INSTRUCTIONS_LENGTH까지만 줄인다.
  //     1) 이전 수정 지시 — 가장 오래된 것부터 (오래된 지시일수록 뒤의 지시에 덮였을 가능성이 크다)
  //     2) 제품 특징 → 3) 홍보 목적
  //     4) 키워드 — 가장 긴 줄에서 맨 뒤 키워드부터 하나씩 뺀다. 키워드는 개수·글자 수 검증이 있지만 단위가 달라
  //        (위 MAX_PROMPT_LENGTH 주석) 이모지 등으로 채우면 키워드만으로 상한을 넘을 수 있어, 키워드에도 예산을 적용한다.
  //        한 분류만 통째로 사라지지 않게 가장 긴 줄부터 줄여 네 분류를 고르게 남긴다.
  //     5) 이번 지시 — MIN_INSTRUCTIONS_LENGTH까지
  //     6) 제품명 — 검증(200자)을 통과한 값이면 여기까지 오지 않는다. 검증을 거치지 않은 값에 대비한 단계
  //   매 단계는 "지금 넘치는 만큼"만 줄인다 (shorten은 줄인 만큼 정확히 짧아지고, 줄이 비면 줄 전체가 빠진다).
  let prompt = render();
  const over = () => prompt.length - MAX_PROMPT_LENGTH;

  // 0) 문서 메모: 브리프를 거드는 재료라 가장 먼저 줄인다
  if (over() > 0) {
    text.documents = shorten(text.documents, over());
    prompt = render();
  }
  // 1) 이전 수정 지시: 가장 오래된 것을 넘치는 만큼 줄이고, 다 줄어 비면 빼고 다음으로 오래된 것으로 넘어간다
  while (over() > 0 && previous.length > 0) {
    const shortened = shorten(previous[0], over());
    if (shortened) previous[0] = shortened;
    else previous.shift();
    prompt = render();
  }
  // 2) 3) 제품 특징 → 홍보 목적
  for (const key of ['features', 'purpose'] as const) {
    if (over() <= 0) return prompt;
    text[key] = shorten(text[key], over());
    prompt = render();
  }
  // 4) 키워드: 가장 긴 줄의 맨 뒤 키워드부터
  while (over() > 0) {
    const longest = KEYWORD_KEYS.filter((k) => keywords[k].length > 0).sort(
      (a, b) => keywords[b].join(', ').length - keywords[a].join(', ').length,
    )[0];
    if (!longest) break;
    keywords[longest].pop();
    prompt = render();
  }
  // 5) 이번 지시 (최소 길이까지)
  if (over() > 0) {
    text.instructions = shortenTo(text.instructions, over(), MIN_INSTRUCTIONS_LENGTH);
    prompt = render();
  }
  // 6) 제품명
  if (over() > 0) {
    text.productName = shorten(text.productName, over());
    prompt = render();
  }
  if (over() <= 0) return prompt;
  // 여기까지 오면 고정 문장 + 최소 길이 지시만 남은 상태라 넘칠 수 없다. 혹시 모를 경우를 위한 마지막 안전장치
  return prompt.slice(0, MAX_PROMPT_LENGTH).replace(/[\uD800-\uDBFF]$/, '');
}
