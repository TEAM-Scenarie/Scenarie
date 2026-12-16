import {
  ArgumentsHost,
  BadRequestException,
  HttpException,
  Logger,
  NotFoundException,
  PayloadTooLargeException,
} from '@nestjs/common';
import { Prisma } from '../../generated/prisma/client';
import { AppException } from './app.exception';
import { AllExceptionsFilter, isClientAbort } from './all-exceptions.filter';

/**
 * 필터가 응답에 쓴 상태 코드·본문·헤더를 잡아 두는 가짜 ArgumentsHost.
 * req: 요청 상태 (연결이 끊겼는지 등), headersSent: 응답을 이미 보냈는지
 */
function fakeHost(opts: { headersSent?: boolean; socketDestroyed?: boolean } = {}) {
  const sent: { status?: number; body?: unknown; headers: Record<string, string> } = {
    headers: {},
  };
  const res = {
    headersSent: opts.headersSent ?? false,
    status(code: number) {
      sent.status = code;
      return this;
    },
    json(body: unknown) {
      sent.body = body;
      return this;
    },
    getHeader: (name: string) => sent.headers[name],
    setHeader: (name: string, value: string) => {
      sent.headers[name] = value;
    },
  };
  const req = {
    method: 'POST',
    originalUrl: '/api/v1/projects/p1/files?sig=secret',
    destroyed: opts.socketDestroyed ?? false,
    socket: { destroyed: opts.socketDestroyed ?? false },
  };
  const host = {
    switchToHttp: () => ({ getResponse: () => res, getRequest: () => req }),
  } as unknown as ArgumentsHost;
  return { host, sent };
}

describe('AllExceptionsFilter', () => {
  let errorLog: jest.SpyInstance;
  let debugLog: jest.SpyInstance;
  beforeAll(() => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    errorLog = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    debugLog = jest.spyOn(Logger.prototype, 'debug').mockImplementation(() => undefined);
  });
  beforeEach(() => {
    errorLog.mockClear();
    debugLog.mockClear();
  });
  afterAll(() => jest.restoreAllMocks());

  describe('클라이언트가 연결을 끊어 난 오류는 오류 로그(스택)를 남기지 않는다', () => {
    it('업로드 중 연결이 끊긴 multer 오류("Request aborted")는 debug 한 줄, 끊긴 연결에는 응답하지 않는다', () => {
      const { host, sent } = fakeHost({ socketDestroyed: true });
      new AllExceptionsFilter().catch(new Error('Request aborted'), host);
      expect(errorLog).not.toHaveBeenCalled();
      expect(debugLog).toHaveBeenCalledTimes(1);
      const line = String((debugLog.mock.calls[0] as unknown[])[0]);
      expect(line).toContain('POST /api/v1/projects/p1/files');
      expect(line).not.toContain('sig=secret'); // 쿼리스트링은 남기지 않는다
      expect(line).not.toContain('\n    at '); // 스택 없음
      expect(sent.status).toBeUndefined();
    });

    it('연결이 아직 살아 있으면 400으로 끝낸다 ("Request closed"도 같다)', () => {
      const { host, sent } = fakeHost();
      new AllExceptionsFilter().catch(new Error('Request closed'), host);
      expect(errorLog).not.toHaveBeenCalled();
      expect(sent.status).toBe(400);
      expect((sent.body as { error: { code: string } }).error.code).toBe('VALIDATION_FAILED');
    });

    it('ECONNRESET은 이 요청의 연결이 끊겼을 때만 끊김으로 본다 (다른 곳과의 통신 오류는 500·오류 로그)', () => {
      const reset = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
      expect(isClientAbort(reset, { destroyed: true })).toBe(true);
      expect(isClientAbort(reset, { destroyed: false })).toBe(false);
      const { host, sent } = fakeHost();
      new AllExceptionsFilter().catch(reset, host);
      expect(sent.status).toBe(500);
      expect(errorLog).toHaveBeenCalledTimes(1);
    });

    it('같은 문장이어도 의도된 오류(HttpException)는 끊김으로 보지 않는다', () => {
      expect(isClientAbort(new BadRequestException('Request aborted'), { destroyed: true })).toBe(
        false,
      );
    });
  });

  it('응답을 이미 보낸 뒤 온 오류는 두 번째 응답을 만들지 않는다', () => {
    const { host, sent } = fakeHost({ headersSent: true });
    new AllExceptionsFilter().catch(new BadRequestException('late'), host);
    expect(sent.status).toBeUndefined();
    expect(errorLog).not.toHaveBeenCalled();
  });

  it('429의 details[0].retryAfterSeconds는 Retry-After 헤더로도 단다 (이미 단 헤더는 그대로)', () => {
    const limited = () =>
      new AppException('TOO_MANY_REQUESTS', '잠시 후 다시 시도해 주세요.', [
        { retryAfterSeconds: 5 },
      ]);
    const first = fakeHost();
    new AllExceptionsFilter().catch(limited(), first.host);
    expect(first.sent.status).toBe(429);
    expect(first.sent.headers['Retry-After']).toBe('5');

    const preset = fakeHost();
    preset.sent.headers['Retry-After'] = '60';
    new AllExceptionsFilter().catch(limited(), preset.host);
    expect(preset.sent.headers['Retry-After']).toBe('60');

    // retryAfterSeconds가 없는 429(요청 횟수 제한 등)에는 붙이지 않는다
    const plain = fakeHost();
    new AllExceptionsFilter().catch(new AppException('TOO_MANY_REQUESTS', 'x'), plain.host);
    expect(plain.sent.headers['Retry-After']).toBeUndefined();
  });

  it('DB 컬럼 길이를 넘는 값(Prisma P2000)은 400 VALIDATION_FAILED로 바꾸고 컬럼 정보는 내보내지 않는다', () => {
    const { host, sent } = fakeHost();
    const e = new Prisma.PrismaClientKnownRequestError(
      "The provided value for the column is too long for the column's type. Column: title",
      { code: 'P2000', clientVersion: 'test' },
    );
    new AllExceptionsFilter().catch(e, host);
    expect(sent.status).toBe(400);
    expect(sent.body).toEqual({
      error: { code: 'VALIDATION_FAILED', message: '입력값이 너무 길어요.', details: [] },
    });
  });

  it('예상 못한 500만 오류 수집(onServerError)에 넘기고, 의도한 4xx는 넘기지 않는다', () => {
    const onServerError = jest.fn();
    const boom = new Error('boom');
    const { host } = fakeHost();
    new AllExceptionsFilter(onServerError).catch(boom, host);
    expect(onServerError).toHaveBeenCalledWith(boom, expect.objectContaining({ method: 'POST' }));
    new AllExceptionsFilter(onServerError).catch(new NotFoundException(), fakeHost().host);
    expect(onServerError).toHaveBeenCalledTimes(1);
  });

  it('그 밖의 Prisma 오류는 그대로 500 INTERNAL_ERROR다', () => {
    const { host, sent } = fakeHost();
    const e = new Prisma.PrismaClientKnownRequestError('Transaction failed due to a deadlock', {
      code: 'P2034',
      clientVersion: 'test',
    });
    new AllExceptionsFilter().catch(e, host);
    expect(sent.status).toBe(500);
    expect((sent.body as { error: { code: string } }).error.code).toBe('INTERNAL_ERROR');
  });
  describe('라이브러리 예외의 영어 원문은 정해진 한국어 문장으로 바꾼다 (code·상태는 그대로)', () => {
    const run = (e: unknown) => {
      const { host, sent } = fakeHost();
      new AllExceptionsFilter().catch(e, host);
      return sent as { status: number; body: { error: { code: string; message: string } } };
    };

    it('없는 경로 → 404 NOT_FOUND "요청한 API를 찾을 수 없어요."', () => {
      const r = run(new NotFoundException('Cannot GET /api/v1/nope'));
      expect(r.status).toBe(404);
      expect(r.body.error).toEqual({
        code: 'NOT_FOUND',
        message: '요청한 API를 찾을 수 없어요.',
        details: [],
      });
    });

    it.each([
      ['Too many files', '파일은 한 번에 하나만 올릴 수 있어요.'],
      ['Too many fields', '업로드 폼의 항목이 너무 많아요.'],
      ['Too many parts', '업로드 폼의 항목이 너무 많아요.'],
      ['Field value too long - kind', '업로드 폼의 항목 이름이나 값이 너무 길어요.'],
      ['Unexpected file field - x', '파일은 file 항목으로 올려야 해요.'],
      ['Multipart: Malformed part header', '업로드 본문(multipart) 형식이 올바르지 않아요.'],
      ['Multipart: Boundary not found', '업로드 본문(multipart) 형식이 올바르지 않아요.'],
      ['Validation failed (numeric string is expected)', '숫자여야 하는 값이 올바르지 않아요.'],
      // 깨진 JSON(Nest가 SyntaxError를 바꾼 것)·경로의 잘못된 %XX 등 그 밖의 400
      ['Unexpected token } in JSON at position 9', '요청 형식이 올바르지 않아요.'],
      ["Failed to decode param '%E0%A4%A'", '요청 형식이 올바르지 않아요.'],
    ])('400 "%s" → VALIDATION_FAILED "%s"', (raw, message) => {
      const r = run(new BadRequestException(raw));
      expect(r.status).toBe(400);
      expect(r.body.error).toEqual({ code: 'VALIDATION_FAILED', message, details: [] });
    });

    it('문자열 본문의 HttpException과 multer 파일 크기 초과도 원문을 내보내지 않는다', () => {
      expect(run(new HttpException('Forbidden resource', 403)).body.error.message).toBe(
        '권한이 없어요.',
      );
      expect(run(new PayloadTooLargeException('File too large')).body.error).toEqual({
        code: 'FILE_TOO_LARGE',
        message: '파일 크기가 업로드 제한을 넘었어요.',
        details: [],
      });
    });

    it('DTO 검증 오류(메시지 배열)는 details로 그대로 둔다', () => {
      const r = run(new BadRequestException(['title must be a string']));
      expect(r.body.error).toEqual({
        code: 'VALIDATION_FAILED',
        message: '입력값이 올바르지 않아요.',
        details: ['title must be a string'],
      });
    });

    it('코드 표에 없는 code를 담은 본문은 그대로 내보내지 않는다', () => {
      const leak = { code: 'ECONNREFUSED', message: 'connect ECONNREFUSED 10.0.0.5:6379' };
      expect(run(new HttpException(leak, 400)).body.error).toEqual({
        code: 'VALIDATION_FAILED',
        message: '요청 형식이 올바르지 않아요.',
        details: [],
      });
      expect(
        run(new HttpException({ code: 'constructor', message: 'x' }, 403)).body.error.code,
      ).toBe('FORBIDDEN');
    });
  });
});
