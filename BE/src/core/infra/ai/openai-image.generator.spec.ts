import { ImageGenerationError } from './image-generator';
import { OpenAIImageGenerator, parseLiftingImage } from './openai-image.generator';

const input = {
  prompt: 'candle',
  count: 2,
  size: '1024x1024',
  references: [],
  hints: { productName: 'candle', colors: [], label: 'v1' },
};

describe('OpenAIImageGenerator', () => {
  const gen = new OpenAIImageGenerator('https://api.example.com/v1/', 'secret-key', 'image-model');
  let fetchMock: jest.SpyInstance;
  afterEach(() => fetchMock.mockRestore());

  const respond = (status: number, body: unknown) =>
    (fetchMock = jest
      .spyOn(globalThis, 'fetch')
      .mockImplementation(() => Promise.resolve(new Response(JSON.stringify(body), { status }))));

  it('OpenAI 호환 형식으로 장마다 n=1 요청을 따로 보내고 b64 이미지를 모은다 (Gemini는 n=1만 받는다)', async () => {
    respond(200, {
      data: [{ b64_json: Buffer.from('img').toString('base64') }],
      usage: { cost: 1.5 },
    });
    const r = await gen.generate(input);
    expect(r.images.map((b) => b.toString())).toEqual(['img', 'img']);
    expect(r.model).toBe('image-model');
    expect(fetchMock).toHaveBeenCalledTimes(2); // input.count = 2
    expect(r.usage).toEqual({ cost: 3, images: [{ cost: 1.5 }, { cost: 1.5 }] });

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://api.example.com/v1/images/generations'); // 끝 슬래시 정리
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer secret-key');
    expect(JSON.parse(init.body as string)).toMatchObject({
      model: 'image-model',
      n: 1,
      size: '1024x1024',
    });
  });

  it('AI_TEXT_MODEL이 있으면 글 모델이 프롬프트를 먼저 정리하고, 그 글로 이미지를 만든다', async () => {
    const two = new OpenAIImageGenerator('https://api.example.com/v1', 'k', 'image-model', 'qwen');
    const chat = {
      choices: [{ message: { content: '<think>생각</think>\n"Warm beige candle on oak table"' } }],
      usage: { total_tokens: 50 },
    };
    const img = { data: [{ b64_json: Buffer.from('img').toString('base64') }], usage: { n: 1 } };
    fetchMock = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify(chat), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify(img), { status: 200 }));
    const r = await two.generate({ ...input, count: 1 });
    expect(r.prompt).toBe('Warm beige candle on oak table');
    expect(r.usage).toEqual({
      cost: 0,
      images: [{ n: 1 }],
      prompt_writer: { model: 'qwen', usage: { total_tokens: 50 } },
    });
    const [[chatUrl, chatInit], [imgUrl, imgInit]] = fetchMock.mock.calls as [
      string,
      RequestInit,
    ][];
    expect(chatUrl).toBe('https://api.example.com/v1/chat/completions');
    const sent = JSON.parse(chatInit.body as string) as {
      model: string;
      messages: { content: string }[];
    };
    expect(sent.model).toBe('qwen');
    expect(sent.messages[1].content).toBe('candle'); // 원본 프롬프트를 그대로 넘긴다
    expect(imgUrl).toBe('https://api.example.com/v1/images/generations');
    expect(JSON.parse(imgInit.body as string)).toMatchObject({
      prompt: 'Warm beige candle on oak table',
    });

    // 글 모델이 빈 답이면 이미지를 부르지 않고 재시도 없는 실패
    fetchMock.mockRestore();
    respond(200, { choices: [{ message: { content: '  ' } }] });
    await expect(two.generate(input)).rejects.toMatchObject({
      code: 'PROVIDER_BAD_RESPONSE',
      retryable: false,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('429·5xx는 재시도 가능, 4xx는 재시도 불가 오류', async () => {
    respond(503, { error: { message: 'busy' } });
    await expect(gen.generate(input)).rejects.toMatchObject({
      code: 'PROVIDER_503',
      retryable: true,
    });
    fetchMock.mockRestore();

    // 요청 한도 초과(429)는 4xx지만 잠시 뒤 다시 보내면 통과할 수 있으므로 재시도 대상이다
    respond(429, { error: { message: 'rate limited' } });
    await expect(gen.generate(input)).rejects.toMatchObject({
      code: 'PROVIDER_429',
      retryable: true,
    });
    fetchMock.mockRestore();

    respond(400, { error: { message: 'content policy' } });
    const err = (await gen.generate(input).catch((e: unknown) => e)) as ImageGenerationError;
    expect(err.retryable).toBe(false);
    expect(err.message).toBe('content policy');
  });

  it('이미지가 없는 응답은 실패', async () => {
    respond(200, { data: [] });
    await expect(gen.generate(input)).rejects.toMatchObject({ code: 'PROVIDER_BAD_RESPONSE' });
  });

  it('성공(200) 응답의 모양이 틀리면 재시도하지 않는 PROVIDER_BAD_RESPONSE로 실패한다', async () => {
    const malformed: unknown[] = [
      null, // JSON이지만 객체가 아님
      [], // 배열
      'ok', // 문자열
      {}, // data 없음
      { data: {} }, // data가 배열이 아님
      { data: [null] }, // 항목이 객체가 아님
      { data: ['abc'] },
      { data: [{}] }, // 항목에 이미지가 없음
      { data: [{ b64_json: 123 }] }, // 이미지 데이터가 문자열이 아님
    ];
    for (const body of malformed) {
      respond(200, body);
      const err = (await gen.generate(input).catch((e: unknown) => e)) as ImageGenerationError;
      // TypeError 등이 그대로 새면 생성 서비스가 INTERNAL(재시도)로 기록한다 → ImageGenerationError여야 한다
      expect(err).toBeInstanceOf(ImageGenerationError);
      expect({ body, code: err.code, retryable: err.retryable }).toEqual({
        body,
        code: 'PROVIDER_BAD_RESPONSE',
        retryable: false,
      });
      fetchMock.mockRestore();
    }

    // JSON이 아닌 200 본문도 같다
    fetchMock = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('<html>ok</html>', { status: 200 }));
    await expect(gen.generate(input)).rejects.toMatchObject({
      code: 'PROVIDER_BAD_RESPONSE',
      retryable: false,
    });
  });

  it('실패 응답은 본문 모양과 관계없이 HTTP 상태로 분류한다', async () => {
    for (const body of [null, 'busy', [], { error: 'busy' }, { error: { message: 42 } }]) {
      respond(503, body);
      await expect(gen.generate(input)).rejects.toMatchObject({
        code: 'PROVIDER_503',
        retryable: true,
        message: '공급사 오류 (HTTP 503)', // 문자열이 아닌 문구는 쓰지 않는다
      });
      fetchMock.mockRestore();
      respond(400, body);
      await expect(gen.generate(input)).rejects.toMatchObject({
        code: 'PROVIDER_400',
        retryable: false,
      });
      fetchMock.mockRestore();
    }
    fetchMock = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('<html>bad gateway</html>', { status: 502 }));
    await expect(gen.generate(input)).rejects.toMatchObject({
      code: 'PROVIDER_502',
      retryable: true,
    });
  });

  it('일부 장만 실패하면 받은 장만 돌려주고(URL만 준 응답은 받지 않음), 객체가 아닌 사용량은 기록하지 않는다', async () => {
    const b64 = Buffer.from('img').toString('base64');
    fetchMock = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ data: [{ url: 'http://127.0.0.1:9/private' }] })),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ data: [{ b64_json: b64 }], usage: null })),
      );
    const r = await gen.generate(input);
    expect(r.images.map((b) => b.toString())).toEqual(['img']);
    expect(r.usage).toEqual({ cost: 0, images: [] });
  });

  it('응답의 URL은 따라가지 않고, 요청한 장수까지만 쓴다', async () => {
    respond(200, { data: [{ url: 'http://127.0.0.1:9/private' }] });
    await expect(gen.generate(input)).rejects.toMatchObject({ code: 'PROVIDER_BAD_RESPONSE' });
    expect(fetchMock).toHaveBeenCalledTimes(2); // 장마다 한 번씩만. 이미지 URL로 따로 요청을 보내지 않음
    fetchMock.mockRestore();

    const b64 = Buffer.from('img').toString('base64');
    respond(200, { data: [{ b64_json: b64 }, { b64_json: b64 }, { b64_json: b64 }] });
    expect((await gen.generate(input)).images).toHaveLength(2); // 요청마다 첫 장만, input.count = 2
  });

  it('응답 본문을 읽는 중 시간 초과·연결 끊김은 재시도 가능한 연결 실패(PROVIDER_UNREACHABLE)', async () => {
    // 헤더는 받았고 본문 일부를 받은 뒤 끊기는 응답
    const failingBody = (error: unknown) =>
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"data":[{"b64_json":"'));
          controller.error(error);
        },
      });
    for (const error of [
      new DOMException('The operation was aborted due to timeout', 'TimeoutError'),
      new TypeError('terminated'),
    ]) {
      fetchMock = jest
        .spyOn(globalThis, 'fetch')
        .mockResolvedValue(new Response(failingBody(error), { status: 200 }));
      const err = (await gen.generate(input).catch((e: unknown) => e)) as ImageGenerationError;
      expect(err).toBeInstanceOf(ImageGenerationError);
      expect(err).toMatchObject({ code: 'PROVIDER_UNREACHABLE', retryable: true });
      fetchMock.mockRestore();
    }
  });

  it('너무 큰 응답은 끝까지 읽지 않고 실패', async () => {
    const big = 'x'.repeat(64 * 1024 * 1024 + 1);
    fetchMock = jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(big));
    await expect(gen.generate(input)).rejects.toMatchObject({ code: 'PROVIDER_BAD_RESPONSE' });
  });
});

describe('parseLiftingImage (#22: 큰 b64_json을 JSON.parse에 넣지 않기)', () => {
  const bytes = Buffer.alloc(3 * 1024 * 1024, 7); // 3MB 이미지 (실제 응답 크기와 비슷하게)
  const json = (b64: string, extra = '') =>
    Buffer.from(`{"created":1,"data":[{"b64_json" : "${b64}"${extra}}],"usage":{"cost":1.5}}`);
  const LIFTED = (body: unknown) =>
    Object.getOwnPropertySymbols((body as { data: object[] }).data[0]).map(
      (s) => (body as { data: Record<symbol, unknown>[] }).data[0][s],
    )[0] as Buffer | undefined;

  it('b64_json을 떼어 바로 디코딩하고, 나머지 칸은 그대로 읽는다', () => {
    const body = parseLiftingImage(json(bytes.toString('base64'))) as {
      data: { b64_json: string }[];
      usage: { cost: number };
    };
    expect(body.usage.cost).toBe(1.5);
    expect(body.data[0].b64_json).toBe('');
    expect(LIFTED(body)?.equals(bytes)).toBe(true);
  });

  it('모양이 다르면(이스케이프·키 둘) 예전처럼 통째로 파싱한다', () => {
    const escaped = parseLiftingImage(json(String.raw`ab\/cd`)) as { data: { b64_json: string }[] };
    expect(escaped.data[0].b64_json).toBe('ab/cd');
    expect(LIFTED(escaped)).toBeUndefined();
    const two = parseLiftingImage(json('QUJD', ',"x":{"b64_json":"REVG"}')) as {
      data: { b64_json: string }[];
    };
    expect(two.data[0].b64_json).toBe('QUJD');
  });

  it('통째로 파싱할 때보다 빠르다 (측정값은 로그로)', () => {
    const buf = json(bytes.toString('base64'));
    const t0 = performance.now();
    for (let i = 0; i < 5; i++)
      Buffer.from(
        (JSON.parse(buf.toString('utf8')) as { data: { b64_json: string }[] }).data[0].b64_json,
        'base64',
      );
    const before = (performance.now() - t0) / 5;
    const t1 = performance.now();
    for (let i = 0; i < 5; i++) parseLiftingImage(buf);
    const after = (performance.now() - t1) / 5;
    console.log(
      `#22 3MB 이미지 응답 읽기: 예전 ${before.toFixed(1)}ms → 지금 ${after.toFixed(1)}ms (이벤트 루프를 막는 시간)`,
    );
    expect(after).toBeLessThan(before * 1.5);
  });
});
