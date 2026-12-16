// OpenAI 호환 이미지 생성 API 구현 (AI_PROVIDER=openai).
//
//   POST {AI_BASE_URL}/images/generations
//   Authorization: Bearer {AI_API_KEY}
//   { model, prompt, n, size, response_format: "b64_json" }
//   → { data: [{ b64_json }], usage? }
//
// [응답을 그대로 믿지 않는다]
//   - 이미지는 응답 본문(b64_json)으로만 받는다. 응답에 담긴 URL을 서버가 따라가 내려받지 않는다.
//     (그 URL이 서버 내부망 주소일 수도 있기 때문. 공급사가 URL만 준다면 허용 호스트 목록을 두고 추가한다)
//   - 응답 본문 크기에 상한을 두고, 요청한 장수보다 많이 와도 요청한 만큼만 쓴다.
//   - 리다이렉트는 따라가지 않는다. (설정한 AI_BASE_URL 외의 곳으로 키가 담긴 요청이 가지 않게)
//   - 성공 응답도 모양(객체·data 배열·항목 객체·b64_json 문자열)을 확인하고, 틀리면 재시도하지 않는
//     PROVIDER_BAD_RESPONSE로 끝낸다. 실패 응답은 본문 모양과 관계없이 HTTP 상태로 분류한다 (generate 안 주석)
//
// [두 단계: 글 모델(Qwen 등)이 의견 정리 → 이미지 모델]  AI_TEXT_MODEL을 넣으면 켜진다
//   1) POST {AI_BASE_URL}/chat/completions { model: AI_TEXT_MODEL, messages: [지침, 원본 프롬프트] }
//      원본 프롬프트(draft-prompt.ts: 브리프 + 이전 수정 지시 + 이번 지시, 한국어 키워드 섞임)를
//      이미지 모델이 바로 쓸 한 덩어리 영어 프롬프트로 정리한다. 충돌하는 의견은 나중 것을 따르게 한다
//   2) 그 결과로 POST {AI_BASE_URL}/images/generations
//   정리된 프롬프트는 결과(prompt)로 돌려주고, 워커가 성공할 때 draft_versions.prompt를 그 값으로 바꾼다
//   (팀이 보는 "AI에 보낸 프롬프트"가 실제로 이미지 모델에 간 글이 되게).
//   글 모델 실패도 이미지 실패와 같은 규칙(429·5xx·연결 실패는 재시도)이라, 재시도하면 정리부터 다시 한다.
//
// [BizRouter]
//   OpenAI 호환 게이트웨이라 AI_BASE_URL=https://api.bizrouter.ai/v1 로 쓸 수 있을 것으로 보이지만,
//   이미지 생성 모델·엔드포인트 지원 여부는 공개 자료로 확인하지 못했다 (2026-10 기준).
//   계약 후 지원 모델명을 AI_IMAGE_MODEL에 넣고, 응답 형식이 다르면 이 파일만 고치면 된다.
//
// [참조 이미지]
//   사진이 있으면 POST {AI_BASE_URL}/images/edits (multipart: model, prompt, n, size, response_format, image[] 파일들)로 보낸다.
//   응답 모양은 generations와 같다 ({ data: [{ b64_json }], usage }). BizRouter + gemini-2.5-flash-image로 확인함 (2026-11-21).
//   사진이 없으면 지금처럼 /images/generations (JSON)
import { Logger } from '@nestjs/common';
import {
  GenerateImagesInput,
  GenerateImagesResult,
  ImageGenerationError,
  ImageGenerator,
} from './image-generator';

// 이미지 생성은 오래 걸릴 수 있어 넉넉히. 넘으면 재시도 가능한 오류로 처리한다
const REQUEST_TIMEOUT_MS = 120_000;
// 정리된 프롬프트 최대 길이 (draft-prompt.ts MAX_PROMPT_LENGTH와 같은 값, UTF-16). 글 모델이 길게 써도 이미지 모델 한도 안에 든다
const MAX_PROMPT_LENGTH = 3800;

// 글 모델에게 주는 지침. 원본 프롬프트의 줄 이름(Product details·Requested changes 등)은 draft-prompt.ts가 만든다
const PROMPT_WRITER_SYSTEM = [
  'You write prompts for an image generation model that makes commercial product advertising images.',
  'The user message is a brief plus feedback from the client and the team. Some words may be Korean.',
  'Merge it into ONE clear English image prompt: subject, product details, setting, mood, colors, lighting, composition, camera.',
  'Where feedback conflicts, a later direction overrides an earlier one, and "Requested changes" override everything.',
  'Keep every concrete fact about the product (name, shape, label, colors). Do not invent logos, text or claims.',
  'No text overlays, no watermark. Output only the prompt, no explanation, at most 300 words.',
].join(' ');
// 응답 본문 최대 크기. 1024px 이미지 4장의 base64(장당 수 MB)를 넉넉히 담는 크기
const MAX_RESPONSE_BYTES = 64 * 1024 * 1024;

// 응답 본문을 JSON으로 읽지 못했을 때(빈 본문·HTML 오류 페이지·깨진 JSON) readJsonLimited가 돌려주는 값.
// JSON 원문 null과 구별하려고 따로 둔다 (원문 null은 "JSON이지만 모양이 틀린 응답"이다)
const NOT_JSON = Symbol('NOT_JSON');
// 응답 항목에 미리 디코딩해 붙여 둔 이미지 (parseLiftingImage). JSON에서 온 값이 아니라 Symbol 키로만 닿는다
const LIFTED_IMAGE = Symbol('LIFTED_IMAGE');

// 실패 응답에서 꺼내 로그·오류 문구에 쓰는 최대 글자 수. 본문은 MAX_RESPONSE_BYTES(64MB)까지 받을 수 있어,
// 큰 오류 본문을 그대로 찍으면 로그 한 줄이 수십 MB가 된다
const MAX_ERROR_TEXT = 1_000;

/** 배열이 아닌 일반 객체인지. JSON.parse 결과는 null·숫자·문자열·배열일 수도 있다 */
const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** 응답 모양이 약속과 다를 때 던지는 오류. 같은 요청을 다시 보내도 나아질 근거가 없어 재시도하지 않는다 */
const badResponse = (message: string) =>
  new ImageGenerationError('PROVIDER_BAD_RESPONSE', message, false);

export class OpenAIImageGenerator implements ImageGenerator {
  readonly provider = 'openai';
  readonly usesReferences = true; // 제품·참고 사진을 /images/edits로 넘긴다 (파일 상단 [참조 이미지])
  private readonly logger = new Logger(OpenAIImageGenerator.name);

  constructor(
    private readonly baseUrl: string,
    private readonly apiKey: string,
    private readonly model: string,
    private readonly textModel: string | null = null, // 있으면 이 글 모델로 프롬프트를 먼저 정리한다
  ) {}

  async generate(input: GenerateImagesInput): Promise<GenerateImagesResult> {
    const written = this.textModel ? await this.writePrompt(this.textModel, input.prompt) : null;
    const prompt = written?.prompt ?? input.prompt;
    // 시안을 만들 때 고른 모델 (ai_models). 없으면 서버 기본 AI_IMAGE_MODEL. 글 모델(Qwen)은 고르지 않고 늘 서버 설정 그대로
    const model = input.model ?? this.model;
    // [한 장씩 따로 요청한다]  Gemini 이미지 모델은 n=1만 받는다 (400 "support n=1 only"). 장당 값은 같으므로
    //   모든 모델을 n=1로 동시에 보낸다. 일부만 실패하면 받은 장수만 돌려주고(워커가 나머지 장수를 돌려준다),
    //   모두 실패했을 때만 첫 오류를 그대로 던진다 (재시도 여부도 그 오류를 따른다)
    const settled = await Promise.allSettled(
      Array.from({ length: input.count }, () =>
        this.generateOne(model, prompt, input.size, input.references),
      ),
    );
    const done = settled.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []));
    if (done.length === 0) throw (settled[0] as PromiseRejectedResult).reason;
    const usages = done.flatMap((d) => (d.usage ? [d.usage] : []));
    // 요청마다 온 사용량 원문 + 공급사가 준 원가(cost) 합. 글 모델을 썼으면 그 사용량도 같이 남긴다 (공급사 청구와 맞춰 볼 때)
    const cost = [...usages, written?.usage ?? {}].reduce(
      (sum, u) => sum + (typeof u.cost === 'number' ? u.cost : 0),
      0,
    );
    return {
      images: done.map((d) => d.image),
      model,
      usage: {
        cost,
        images: usages,
        ...(written ? { prompt_writer: { model: this.textModel, usage: written.usage } } : {}),
      },
      prompt: written?.prompt,
      // 공급사(BizRouter)가 알려 준 원가(원). 확정할 때 사용량 기록의 내부 원가로 남아 'AI 비용' 탭이 실제 든 돈을 보여 준다
      costKrw: cost > 0 ? Math.round(cost * 100) / 100 : undefined,
      // 글 모델 몫만 따로: '자료 프롬프트 변환 AI'로 사용자에게 그대로 청구한다
      promptCostKrw:
        typeof written?.usage?.cost === 'number' && written.usage.cost > 0
          ? Math.round(written.usage.cost * 100) / 100
          : undefined,
    };
  }

  /** 이미지 1장 요청 (n=1) */
  private async generateOne(
    model: string,
    prompt: string,
    size: string,
    references: GenerateImagesInput['references'] = [],
  ): Promise<{ image: Buffer; usage: Record<string, unknown> | null }> {
    const fields = { model, prompt, n: 1, size, response_format: 'b64_json' };
    let body: unknown;
    if (references.length) {
      const form = new FormData();
      for (const [k, v] of Object.entries(fields)) form.append(k, String(v));
      references.forEach((r, i) =>
        form.append(
          'image[]',
          new Blob([new Uint8Array(r.buffer)], { type: r.mimeType }),
          `ref${i}.jpg`,
        ),
      );
      body = await this.post('/images/edits', form);
    } else {
      body = await this.post('/images/generations', fields);
    }
    // [성공(2xx) 응답의 모양을 확인한다]
    //   JSON.parse 결과를 타입 단언만으로 믿으면, 공급사가 HTTP 200에 null·{ data: {} }·{ data: [null] } 같은
    //   본문을 주었을 때 body.data·b64_json 접근에서 TypeError가 난다. 그 오류는 ImageGenerationError가 아니라서
    //   generation.service.ts가 "만든 시안을 저장하지 못했어요"(INTERNAL, 재시도 가능)로 바꾸고, 같은 요청을 공급사에 최대 3번 다시 보낸다.
    //   잘못된 모양은 다시 보내도 나아질 근거가 없으므로 재시도하지 않는 PROVIDER_BAD_RESPONSE로 끝낸다.
    //   b64_json이 없거나 null인 항목(URL만 준 경우 등)은 받지 않는다 (응답의 URL을 따라가지 않는다, 파일 상단)
    if (!isObject(body)) throw badResponse('공급사 응답이 JSON 객체가 아닙니다.');
    if (!Array.isArray(body.data)) throw badResponse('공급사 응답에 이미지 목록(data)이 없습니다.');
    const item = (body.data as unknown[])[0];
    if (item !== undefined && !isObject(item)) {
      throw badResponse('공급사 응답의 이미지 항목 형식이 잘못되었습니다.');
    }
    // 응답을 읽을 때 이미 떼어 디코딩해 둔 이미지가 있으면 그것을 쓴다 (parseLiftingImage, #22)
    const lifted = item ? (item as Record<symbol, unknown>)[LIFTED_IMAGE] : undefined;
    if (Buffer.isBuffer(lifted) && lifted.length > 0) {
      return { image: lifted, usage: isObject(body.usage) ? body.usage : null };
    }
    const b64 = item?.b64_json;
    if (b64 !== undefined && b64 !== null && typeof b64 !== 'string') {
      throw badResponse('공급사 응답의 이미지 데이터 형식이 잘못되었습니다.');
    }
    if (!b64) throw badResponse('응답에 이미지가 없습니다.');
    // 사용량 원문은 객체일 때만 기록한다. null 등을 그대로 넘기면 DB(JSON 컬럼) 저장에서 오류가 나
    // 이미 받은 이미지까지 알 수 없는 오류(INTERNAL)로 다시 생성하게 된다
    return { image: Buffer.from(b64, 'base64'), usage: isObject(body.usage) ? body.usage : null };
  }

  /** 글 모델로 원본 프롬프트를 이미지 모델용 한 덩어리 프롬프트로 정리한다. 빈 답은 PROVIDER_BAD_RESPONSE */
  private async writePrompt(
    model: string,
    prompt: string,
  ): Promise<{ prompt: string; usage: Record<string, unknown> | null }> {
    const body = await this.post('/chat/completions', {
      model,
      messages: [
        { role: 'system', content: PROMPT_WRITER_SYSTEM },
        { role: 'user', content: prompt },
      ],
      temperature: 0.3,
      max_tokens: 1200,
    });
    const choice =
      isObject(body) && Array.isArray(body.choices) ? (body.choices[0] as unknown) : null;
    const content =
      isObject(choice) && isObject(choice.message) && typeof choice.message.content === 'string'
        ? choice.message.content
        : '';
    // Qwen 같은 추론 모델은 답 앞에 <think>…</think>를 붙이기도 한다. 그 부분과 감싼 따옴표·코드 울타리는 뺀다
    const text = content
      .replace(/<think>[\s\S]*?<\/think>/g, '')
      .replace(/^\s*```\w*\s*|\s*```\s*$/g, '')
      .trim()
      .replace(/^"([\s\S]*)"$/, '$1')
      .trim();
    if (!text) throw badResponse('프롬프트 정리 모델이 빈 답을 줬습니다.');
    return {
      prompt: text.slice(0, MAX_PROMPT_LENGTH).replace(/[\uD800-\uDBFF]$/, ''),
      usage: isObject(body) && isObject(body.usage) ? body.usage : null,
    };
  }

  /**
   * 공급사 API 한 번 (POST, JSON). 성공이면 본문(모양 확인은 부른 쪽), 실패는 ImageGenerationError.
   * 이미지·글 모델 요청이 같은 연결·오류 규칙을 쓴다
   */
  private async post(path: string, payload: unknown): Promise<unknown> {
    let res: Response;
    // FormData(사진 보내기)는 fetch가 multipart 경계와 Content-Type을 직접 채운다
    const multipart = payload instanceof FormData;
    try {
      res = await fetch(`${this.baseUrl.replace(/\/$/, '')}${path}`, {
        method: 'POST',
        headers: multipart
          ? { Authorization: `Bearer ${this.apiKey}` }
          : { Authorization: `Bearer ${this.apiKey}`, 'Content-Type': 'application/json' },
        body: multipart ? payload : JSON.stringify(payload),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        redirect: 'error',
      });
    } catch (e) {
      // 네트워크 오류·시간 초과는 잠시 뒤 다시 시도할 만하다
      throw new ImageGenerationError(
        'PROVIDER_UNREACHABLE',
        `공급사 연결 실패: ${String(e)}`,
        true,
      );
    }

    const body = await readJsonLimited(res);
    if (!res.ok) {
      // [실패 응답은 본문 모양과 관계없이 HTTP 상태로만 분류한다]
      //   오류 본문은 공급사·게이트웨이마다 제각각이다 ({ error: { message } }, 문자열, null, HTML 페이지 …).
      //   본문에서 오류 문구를 꺼내다가 TypeError가 나면 generation.service.ts가 알 수 없는 오류(INTERNAL, 재시도)로
      //   기록해 버리므로, 문구는 모양이 맞을 때만 쓰고 재시도 여부는 상태 코드만 보고 정한다.
      const error = isObject(body) && isObject(body.error) ? body.error : null;
      // 응답 원문은 서버 로그에만 (API 키가 섞여 있을 수 있는 요청 내용은 남기지 않는다)
      const raw =
        body === NOT_JSON ? '(JSON 아님)' : JSON.stringify(error ?? body).slice(0, MAX_ERROR_TEXT);
      this.logger.warn(`공급사 요청 실패 ${path} ${res.status}: ${raw}`);
      const retryable = res.status === 429 || res.status >= 500;
      throw new ImageGenerationError(
        `PROVIDER_${res.status}`,
        typeof error?.message === 'string'
          ? error.message.slice(0, MAX_ERROR_TEXT)
          : `공급사 오류 (HTTP ${res.status})`,
        retryable,
      );
    }
    return body;
  }
}

/**
 * 응답 본문을 MAX_RESPONSE_BYTES까지만 읽어 JSON으로 바꾼다.
 * res.json()은 크기와 관계없이 끝까지 메모리에 읽으므로, 조금씩 읽으면서 상한을 넘으면 중단한다.
 * JSON이 아니면 NOT_JSON (오류 응답이 HTML인 경우, 본문이 없는 경우 등).
 * 결과는 unknown이다: 모양 확인은 호출한 쪽(generate)이 성공·실패 응답에 맞게 한다
 *
 * [본문을 읽다가 실패하면 PROVIDER_UNREACHABLE]
 *   요청 시간 제한(AbortSignal.timeout)은 헤더를 받은 뒤 본문을 읽는 동안에도 걸려 있다.
 *   큰 이미지 응답을 받는 중에 시간이 다 되거나 연결이 끊기면 reader.read()가 TimeoutError·AbortError·TypeError를 던진다.
 *   그대로 두면 generation.service.ts가 알 수 없는 오류(INTERNAL, "만든 시안을 저장하지 못했어요")로 기록하므로,
 *   fetch 자체의 실패와 같은 "공급사 연결 실패"(재시도 가능)로 바꿔 던진다. 크기 초과(PROVIDER_BAD_RESPONSE)는 그대로다.
 */
async function readJsonLimited(res: Response): Promise<unknown> {
  if (!res.body) return NOT_JSON;
  const chunks: Buffer[] = [];
  let size = 0;
  const reader = res.body.getReader();
  for (;;) {
    let chunk: ReadableStreamReadResult<Uint8Array>;
    try {
      chunk = await reader.read();
    } catch (e) {
      throw new ImageGenerationError(
        'PROVIDER_UNREACHABLE',
        `공급사 응답 수신 실패: ${String(e)}`,
        true,
      );
    }
    const { done, value } = chunk;
    if (done) break;
    size += value.byteLength;
    if (size > MAX_RESPONSE_BYTES) {
      await reader.cancel();
      throw new ImageGenerationError('PROVIDER_BAD_RESPONSE', '공급사 응답이 너무 큽니다.', false);
    }
    // 조각을 복사하지 않고 같은 메모리를 가리키는 Buffer로 감싼다 (Buffer.from(Uint8Array)는 통째로 복사한다, #22)
    chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
  }
  try {
    return parseLiftingImage(Buffer.concat(chunks, size));
  } catch {
    return NOT_JSON;
  }
}

/**
 * 이미지 응답 JSON을 읽되, 수 MB짜리 b64_json 문자열은 JSON.parse에 넣지 않고 바이트에서 바로 떼어 디코딩한다 (#22).
 * [왜]  생성 워커는 API 서버와 같은 프로세스에서 돈다. 수 MB 문자열을 담은 JSON.parse는 동기라 그동안 모든 요청·SSE가 멈췄고,
 *   응답 하나가 조각 → 합친 버퍼 → UTF-8 문자열 → 파싱한 문자열 → 디코딩한 버퍼로 다섯 번 복사됐다.
 *   여기서는 b64_json 값 자리를 ""로 바꾼 작은 JSON만 파싱하고, 값은 latin1(바이트 그대로 문자 하나, 빠른 복사)로 바로 디코딩해
 *   항목의 LIFTED_IMAGE에 붙인다 (generateOne이 먼저 본다).
 * 모양이 예상과 다르면(키가 없거나 둘 이상, 값에 \ 이스케이프가 있음 등) 예전처럼 통째로 파싱한다 — 결과는 같고 빠르지만 않을 뿐이다
 */
export function parseLiftingImage(buf: Buffer): unknown {
  const KEY = '"b64_json"';
  const key = buf.indexOf(KEY);
  if (key >= 0 && buf.indexOf(KEY, key + KEY.length) < 0) {
    let i = key + KEY.length;
    // 키 뒤의 공백·쌍점(:)을 건너뛴다
    while (i < buf.length && [0x20, 0x09, 0x0a, 0x0d, 0x3a].includes(buf[i])) i++;
    const end = buf[i] === 0x22 ? buf.indexOf(0x22, i + 1) : -1;
    const raw = end > i ? buf.subarray(i + 1, end) : null;
    if (raw && raw.indexOf(0x5c) < 0) {
      const body = JSON.parse(
        Buffer.concat([buf.subarray(0, i), Buffer.from('""'), buf.subarray(end + 1)]).toString(
          'utf8',
        ),
      ) as unknown;
      const item =
        isObject(body) && Array.isArray(body.data) ? (body.data as unknown[])[0] : undefined;
      if (isObject(item) && item.b64_json === '') {
        (item as Record<symbol, unknown>)[LIFTED_IMAGE] = Buffer.from(
          raw.toString('latin1'),
          'base64',
        );
        return body;
      }
    }
  }
  return JSON.parse(buf.toString('utf8')) as unknown;
}
