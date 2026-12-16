// AI 이미지 생성기의 공통 모양. (공급사가 바뀌어도 서비스 코드는 이 인터페이스만 쓴다)
//
//   mock   : core/infra/ai/mock-image.generator.ts   — 키 없이 개발·테스트
//   openai : core/infra/ai/openai-image.generator.ts — OpenAI 호환 이미지 API (BizRouter 등)
//   어떤 구현을 쓸지는 .env의 AI_PROVIDER로 정한다 (core/infra/infra.module.ts)
//
// [새 공급사를 붙이는 법]
//   1) ImageGenerator를 구현한 클래스 작성 (generate가 이미지 바이트 배열을 돌려주면 된다)
//   2) infra.module.ts의 IMAGE_GENERATOR 팩토리에 분기 추가 + env.validation.ts의 AI_PROVIDER 값 추가

/** 주입 토큰. constructor(@Inject(IMAGE_GENERATOR) private readonly ai: ImageGenerator) */
export const IMAGE_GENERATOR = Symbol('IMAGE_GENERATOR');

/** 참조 이미지 (실제 제품 사진). "실제 제품 기반 AI 시안"을 만들 때 공급사에 같이 넘긴다 */
export interface ReferenceImage {
  buffer: Buffer;
  mimeType: string;
}

export interface GenerateImagesInput {
  prompt: string; // 브리프 + 지시로 만든 최종 프롬프트 (domains/drafts/draft-prompt.ts)
  count: number; // 만들 이미지 수 (1~4)
  model?: string; // 공급사 모델 이름 (시안을 만들 때 고른 것, ai_models). 생략하면 서버 기본 모델
  size: string; // 예: "1024x1024"
  references: ReferenceImage[];
  // 프롬프트를 해석하지 않는 mock이 그림을 그리는 데 쓰는 힌트
  hints: { productName: string; colors: string[]; label: string };
}

export interface GenerateImagesResult {
  // png·jpg·webp 바이트. 저장할 때 파일 서비스가 이 세 형식만 받도록 다시 검사하고(file.service.ts saveDraftImage),
  // 다른 형식이거나 깨진 이미지면 재시도하지 않는 PROVIDER_BAD_RESPONSE로 실패한다 (generation.service.ts)
  images: Buffer[];
  model: string | null;
  usage?: Record<string, unknown>; // 공급사가 돌려준 사용량 원문 (그대로 기록)
  costKrw?: number | null; // 공급사가 원가를 알려준 경우 (이미지 + 글 모델 합)
  promptCostKrw?: number | null; // 그중 글 모델(자료 프롬프트 변환 AI) 원가. 사용자에게 그대로 청구한다 (usage.service.ts settle)
  prompt?: string; // 생성기가 프롬프트를 고쳐 썼으면 실제로 이미지 모델에 보낸 글 (워커가 draft_versions.prompt에 남긴다)
}

export interface ImageGenerator {
  readonly provider: string; // generation_jobs.provider에 기록되는 이름
  /**
   * 참조 이미지(input.references)를 실제로 공급사에 넘기는지. 생략하면 false.
   * false면 워커가 제품 사진을 저장소에서 읽지 않고 빈 배열을 넘긴다 (domains/drafts/generation.service.ts).
   * 사진은 장당 수십 MB까지 될 수 있어, 쓰지 않는 사진을 시도마다 메모리에 올리지 않으려는 것이다.
   * 참조 이미지를 쓰는 구현을 붙이면 true로 둔다.
   */
  readonly usesReferences?: boolean;
  generate(input: GenerateImagesInput): Promise<GenerateImagesResult>;
}

/**
 * 생성 실패. retryable이면 작업 큐가 잠시 뒤 다시 시도하고, 아니면 바로 실패 처리한다.
 *   재시도할 만한 것  : 공급사 일시 장애(5xx), 요청 과다(429), 시간 초과
 *   재시도해도 안 되는 것: 잘못된 요청(400), 인증 실패(401·403), 콘텐츠 정책 위반
 */
export class ImageGenerationError extends Error {
  constructor(
    readonly code: string, // generation_jobs.error_code에 기록 (예: PROVIDER_TIMEOUT)
    message: string,
    readonly retryable: boolean,
  ) {
    super(message);
  }
}
