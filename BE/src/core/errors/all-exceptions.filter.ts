// 앱 전체의 예외를 한 곳에서 공통 오류 형식으로 바꾸는 전역 필터.
// (Spring의 @RestControllerAdvice + @ExceptionHandler 역할, main.ts에서 등록)
//
// [응답 형식]
//   { "error": { "code": "NOT_FOUND", "message": "프로젝트를 찾을 수 없어요.", "details": [] } }
//
// [어떤 예외가 어떻게 바뀌나]
//   1) AppException (우리가 직접 던진 것)  → 바디에 이미 code가 있으므로 그대로 사용
//   2) ValidationPipe 검증 실패 (DTO)      → 400 VALIDATION_FAILED, 필드별 메시지는 details에
//   3) Nest 기본 예외 (404 라우트 없음, 429 등) → 상태코드로 code를 추정 (아래 STATUS_TO_CODE)
//      메시지는 라이브러리 원문("Cannot GET /api/v1/x", "Too many files", "Validation failed (numeric string is expected)")을
//      내보내지 않고 정해진 한국어 문장으로 바꾼다 (아래 frameworkMessage)
//      요청 본문 파서 오류 (깨진 JSON, 본문 크기 초과) → 400 / 413 VALIDATION_FAILED
//      DB 컬럼 길이를 넘는 값 (Prisma P2000)      → 400 VALIDATION_FAILED (DTO 검증의 보조 장치, 아래 valueTooLong 참고)
//   4) 그 외 예상 못한 예외 (DB 장애, 버그) → 500 INTERNAL_ERROR, 원인은 서버 로그에만 기록
//
// [오류로 기록하지 않는 경우]
//   - 클라이언트가 본문을 다 보내기 전에 연결을 끊은 요청 (업로드 취소, 탭 닫기, 네트워크 끊김):
//     multer가 "Request aborted"·"Request closed" 오류로 업로드를 끝내는데, 그대로 두면 4번으로 가서
//     ERROR 로그와 multer 스택이 남는다. 서버 잘못이 아니고 흔한 일이라 스택 없는 debug 한 줄만 남긴다 (isClientAbort)
//   - 응답을 이미 보낸 요청: 본문이 멈춘 업로드에 408을 먼저 보낸 뒤(files/upload.guards.ts watchUploadIdle) 연결이 닫혀
//     multer 오류가 뒤늦게 오는 경우 등. 두 번째 응답은 보낼 수 없으므로 기록만 하고 끝낸다
//
// [Retry-After]
//   429 TOO_MANY_REQUESTS 오류의 details[0].retryAfterSeconds가 있으면 같은 값을 Retry-After 헤더(초)로도 단다.
//   (업로드 동시 처리 수 초과, 이메일별 로그인 실패 제한 등. 이미 헤더를 단 응답은 그 값을 그대로 둔다)
//
// [오류 수집]
//   4번(예상 못한 500)과 응답을 보낸 뒤 온 예상 못한 오류는 생성자로 받은 onServerError에도 넘긴다.
//   앱에서는 오류 수집(domains/error-reports/error-report.service.ts recordServer)이 error_reports 표에 남긴다 (app.setup.ts).
//   core가 도메인 서비스를 직접 불러오지 않게 함수로만 받는다. 없으면(단위 테스트, 비밀번호 필터의 대신 처리) 로그만 남긴다.
//
// 덕분에 컨트롤러·서비스에는 try/catch를 쓰지 않아도 된다.
import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import { Prisma } from '../../generated/prisma/client';
import { Request, Response } from 'express';
import { ErrorBody } from './app.exception';
import { ErrorCode, ErrorCodeKey } from './error-codes';

// Nest가 직접 던지는 예외(우리 code가 없는 것)를 상태코드만 보고 공통 code로 바꾸기 위한 표
const STATUS_TO_CODE: Partial<Record<number, ErrorCodeKey>> = {
  400: 'VALIDATION_FAILED',
  401: 'UNAUTHORIZED',
  403: 'FORBIDDEN',
  404: 'NOT_FOUND',
  413: 'FILE_TOO_LARGE',
  415: 'UNSUPPORTED_FILE_TYPE',
  429: 'TOO_MANY_REQUESTS',
};

// 라이브러리가 영어 메시지로 던지는 예외의 한국어 문장 (상태코드별 기본 문장).
// 원문을 그대로 내보내지 않는 이유: 프론트가 사용자에게 보여 줄 수 있는 문장이 아니고,
// 라우트 경로·내부 라이브러리 이름 같은 서버 구현 정보가 섞여 있기 때문이다.
const FRIENDLY_MESSAGE: Partial<Record<number, string>> = {
  400: '요청 형식이 올바르지 않아요.',
  401: '로그인이 필요해요.',
  403: '권한이 없어요.',
  404: '요청한 API를 찾을 수 없어요.', // 라우터 "Cannot GET /api/v1/xxx" (없는 경로·메서드)
  413: '파일 크기가 업로드 제한을 넘었어요.', // multer "File too large" (제한값은 FILE_MAX_BYTES)
  415: '지원하지 않는 형식이에요.',
  429: '요청이 너무 많아요. 잠시 후 다시 시도해 주세요.', // throttler "ThrottlerException: Too Many Requests"
};

// 400 중에서 원문으로 원인을 알 수 있는 것은 조금 더 구체적인 문장을 쓴다. [원문 패턴, 한국어 문장]
// multer·busboy(파일 업로드 multipart 해석) 오류는 Nest가 BadRequestException(원문)으로 바꿔 던진다
// (@nestjs/platform-express multer.utils transformException). 업로드 폼 제한 값은 domains/api.module.ts.
const BAD_REQUEST_MESSAGES: Array<[RegExp, string]> = [
  [/^Too many files/, '파일은 한 번에 하나만 올릴 수 있어요.'],
  [/^Too many (fields|parts)/, '업로드 폼의 항목이 너무 많아요.'],
  [/^Field (name|value) too long/, '업로드 폼의 항목 이름이나 값이 너무 길어요.'],
  [/^Field name missing/, '업로드 폼에 이름이 없는 항목이 있어요.'],
  [/^Field name nesting too deep/, '업로드 폼의 항목 이름이 올바르지 않아요.'],
  [/^Unexpected (file )?field/, '파일은 file 항목으로 올려야 해요.'],
  [/^Multipart:/, '업로드 본문(multipart) 형식이 올바르지 않아요.'],
  // ParseIntPipe (경로의 숫자 값, 예: GET /projects/:pid/brief/versions/:v)
  [/numeric string is expected/, '숫자여야 하는 값이 올바르지 않아요.'],
];

// multer가 요청 본문을 받다가 연결이 끊겼을 때 만드는 오류의 문장 (multer lib/make-middleware.js handleRequestFailure)
const MULTER_ABORT_MESSAGES = new Set(['Request aborted', 'Request closed']);
// 연결이 끊겨 소켓·스트림에서 나는 오류 코드
const ABORT_ERROR_CODES = new Set(['ECONNRESET', 'ECONNABORTED', 'ERR_STREAM_PREMATURE_CLOSE']);

/**
 * 클라이언트가 요청을 끝까지 보내지 않고 연결을 끊어서 난 오류인지 (위 [오류로 기록하지 않는 경우]).
 * multer의 끊김 오류는 문장으로 알아본다. 소켓 오류 코드(ECONNRESET 등)는 서버가 다른 곳(DB·저장소)과 통신하다가도 날 수 있어,
 * 이 요청의 연결이 실제로 끊긴 경우만 끊김으로 본다.
 */
export function isClientAbort(e: unknown, req: Pick<Request, 'destroyed'> | undefined): boolean {
  if (!(e instanceof Error) || e instanceof HttpException) return false;
  if (MULTER_ABORT_MESSAGES.has(e.message)) return true;
  const code = (e as Error & { code?: unknown }).code;
  return typeof code === 'string' && ABORT_ERROR_CODES.has(code) && req?.destroyed === true;
}

/** 라이브러리 예외의 원문 메시지 → 사용자에게 보일 한국어 문장 */
function frameworkMessage(status: number, raw: string | undefined): string {
  if (status === 400 && raw) {
    const hit = BAD_REQUEST_MESSAGES.find(([pattern]) => pattern.test(raw));
    if (hit) return hit[1];
  }
  return (
    FRIENDLY_MESSAGE[status] ??
    (status >= 500 ? '서버에 문제가 생겼어요. 잠시 뒤 다시 해 주세요.' : '요청을 처리할 수 없어요.')
  );
}

// @Catch() 에 인자를 비우면 "모든 예외"를 잡는다
@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  private readonly logger = new Logger(AllExceptionsFilter.name);

  /** @param onServerError 예상 못한 서버 오류를 받아 기록할 곳 (위 [오류 수집]). 응답을 막지 않게 기다리지 않는다 */
  constructor(
    private readonly onServerError?: (exception: unknown, req: Request | undefined) => void,
  ) {}

  catch(exception: unknown, host: ArgumentsHost): void {
    const http = host.switchToHttp();
    const res = http.getResponse<Response>();
    const req = http.getRequest<Request | undefined>();

    // 클라이언트가 연결을 끊어 난 오류: 오류 로그 대신 스택 없는 debug 한 줄
    if (isClientAbort(exception, req)) {
      this.logger.debug(
        `클라이언트가 요청을 끝까지 보내지 않고 연결을 끊었어요: ${describe(req)} (${(exception as Error).message})`,
      );
      // 연결이 아직 살아 있고 응답 전이면(드묾) 400으로 끝낸다. 끊긴 연결에는 보낼 곳이 없다
      if (!res.headersSent && req?.socket && !req.socket.destroyed) {
        res.status(HttpStatus.BAD_REQUEST).json({
          error: {
            code: 'VALIDATION_FAILED',
            message: '요청 본문을 끝까지 받지 못했어요. 다시 시도해 주세요.',
            details: [],
          },
        });
      }
      return;
    }

    // 응답을 이미 보냈으면 두 번째 응답을 만들 수 없다 (Express가 ERR_HTTP_HEADERS_SENT를 던진다). 기록만 남긴다
    if (res.headersSent) {
      if (exception instanceof HttpException) {
        this.logger.debug(
          `응답을 보낸 뒤 온 오류(무시): ${describe(req)} ${exception.getStatus()}`,
        );
      } else {
        this.logger.error(exception instanceof Error ? exception.stack : String(exception));
        this.onServerError?.(exception, req);
      }
      return;
    }

    // HttpException 계열 = 의도된 오류 (1~3번)
    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      const body = this.normalize(status, exception.getResponse());
      setRetryAfter(res, body);
      res.status(status).json({ error: body });
      return;
    }

    // 요청 본문 파서(body-parser) 오류: 깨진 JSON(400), 본문 크기 초과(413) 등.
    // HttpException이 아니라서 그냥 두면 500이 된다. 클라이언트 잘못이므로 4xx로 돌려준다
    const parser = parserError(exception);
    if (parser) {
      res.status(parser.status).json({ error: parser.body });
      return;
    }

    // DB 컬럼 길이를 넘는 값 (Prisma P2000). 입력값이 길어서 생긴 것이므로 500이 아니라 400으로 돌려준다
    if (valueTooLong(exception)) {
      this.logger.warn(`DB 컬럼 길이를 넘는 값: ${(exception as Error).message}`);
      res.status(HttpStatus.BAD_REQUEST).json({
        error: { code: 'VALIDATION_FAILED', message: '입력값이 너무 길어요.', details: [] },
      });
      return;
    }

    // 4번: 예상 못한 오류. 스택은 로그에만 남기고 프론트에는 내부 정보를 노출하지 않는다
    this.logger.error(exception instanceof Error ? exception.stack : String(exception));
    this.onServerError?.(exception, req);
    res.status(HttpStatus.INTERNAL_SERVER_ERROR).json({
      error: {
        code: 'INTERNAL_ERROR',
        message: '서버에 문제가 생겼어요. 잠시 뒤 다시 해 주세요.',
        details: [],
      },
    });
  }

  /** HttpException 바디(문자열 또는 객체)를 ErrorBody 모양으로 맞춘다 */
  private normalize(status: number, body: string | object): ErrorBody {
    // 1번: AppException은 이미 { code, message, details } 모양.
    // 우리 코드 표(ErrorCode)에 있는 code만 그대로 쓴다: 라이브러리가 자기 code(예: 'ECONNRESET')와 원문 메시지를 담아 던진
    // HttpException까지 그대로 내보내면 내부 정보가 새고, 프론트가 모르는 code가 내려간다
    if (typeof body === 'object' && 'code' in body && isErrorCode(body.code))
      return body as ErrorBody;

    const code = STATUS_TO_CODE[status] ?? 'INTERNAL_ERROR';
    if (typeof body === 'string') {
      return { code, message: frameworkMessage(status, body), details: [] };
    }

    // 2번: class-validator 오류는 { message: ['email must be an email', ...] } 형태로 온다
    //   (같은 문장은 core/common/validation.pipe.ts에서 이미 하나로 줄였다)
    const msg = (body as { message?: string | string[] }).message;
    if (Array.isArray(msg)) {
      return { code, message: '입력값이 올바르지 않아요.', details: msg };
    }
    // 3번: Nest 기본 예외 (예: { message: 'Cannot GET /api/v1/xxx' }) → 정해진 한국어 문장으로 바꾼다
    return { code, message: frameworkMessage(status, msg), details: [] };
  }
}

/** 코드 표(error-codes.ts)의 키인지. Object.hasOwn: 'constructor' 같은 상속 이름은 키가 아니다 */
function isErrorCode(code: unknown): code is ErrorCodeKey {
  return typeof code === 'string' && Object.hasOwn(ErrorCode, code);
}

/** 로그에 남길 요청 표시 (쿼리스트링은 서명·토큰이 들어 있을 수 있어 뺀다) */
function describe(req: Request | undefined): string {
  if (!req) return '-';
  return `${req.method} ${(req.originalUrl ?? req.url ?? '').split('?')[0]}`;
}

/** 429 오류의 details[0].retryAfterSeconds를 Retry-After 헤더로 단다 (위 [Retry-After]). 이미 단 헤더는 그대로 둔다 */
function setRetryAfter(res: Response, body: ErrorBody): void {
  if (body.code !== 'TOO_MANY_REQUESTS' || res.getHeader('Retry-After') !== undefined) return;
  const first: unknown = body.details[0];
  const seconds =
    typeof first === 'object' && first !== null
      ? (first as { retryAfterSeconds?: unknown }).retryAfterSeconds
      : undefined;
  if (typeof seconds === 'number' && Number.isFinite(seconds) && seconds >= 0) {
    res.setHeader('Retry-After', String(Math.ceil(seconds)));
  }
}

/**
 * Prisma P2000 ("값이 컬럼 타입에 비해 김", MySQL 1406 Data too long)인지.
 *
 * 문자열 길이는 DTO에서 먼저 확인한다 (Length·MaxLength + MaxCodePoints, core/common/utils/max-code-points.ts).
 * 그래도 검증 규칙과 컬럼 길이가 어긋난 필드가 남아 있으면 DB가 저장을 거절하는데, 그대로 두면 500이 된다.
 * 요청한 값이 길어서 생긴 오류라 400 VALIDATION_FAILED로 바꾼다. 어느 컬럼인지는 응답에 내보내지 않고 로그에만 남긴다.
 */
function valueTooLong(e: unknown): boolean {
  return e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2000';
}

/**
 * body-parser 오류(http-errors 형식: status + type + expose)를 공통 오류로 바꾼다. 아니면 null.
 * 오류 메시지 원문(파싱 위치 등)은 내보내지 않고 정해진 문장만 쓴다.
 */
function parserError(e: unknown): { status: number; body: ErrorBody } | null {
  if (typeof e !== 'object' || e === null) return null;
  const { status, type, expose } = e as { status?: unknown; type?: unknown; expose?: unknown };
  if (expose !== true || typeof type !== 'string' || typeof status !== 'number') return null;
  if (status < 400 || status >= 500) return null;
  if (type === 'entity.too.large') {
    return {
      status,
      body: { code: 'VALIDATION_FAILED', message: '요청 본문이 너무 커요.', details: [] },
    };
  }
  // 압축된 본문(Content-Encoding: gzip·br 등)은 받지 않는다 (app.setup.ts의 inflate: false)
  if (type === 'encoding.unsupported') {
    return {
      status,
      body: {
        code: 'VALIDATION_FAILED',
        message: '압축된 요청 본문은 지원하지 않아요.',
        details: [],
      },
    };
  }
  return {
    status: HttpStatus.BAD_REQUEST,
    body: { code: 'VALIDATION_FAILED', message: '요청 형식이 올바르지 않아요.', details: [] },
  };
}
