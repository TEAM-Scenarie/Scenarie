// 요청이 컨트롤러·DTO 검증에 닿기 전에 모든 API에 공통으로 거는 입력 확인 (app.setup.ts에서 Express 미들웨어로 등록).
//
// [무엇을 막나]
//   1) 본문 형식(Content-Type): 우리 API는 JSON 본문만 받는다 (파일 업로드만 multipart, multipart-route.interceptor.ts).
//      본문이 있는데 형식이 JSON·multipart가 아니면 415 VALIDATION_FAILED.
//      - 폼(application/x-www-form-urlencoded) 본문을 받아 주면, 프론트가 보내지 않는 형식의 요청이 그대로 적용된다.
//        브라우저는 다른 사이트의 페이지에서도 폼 요청은 사전 확인(CORS preflight) 없이 보낼 수 있어서, JSON만 받으면 그 경로가 닫힌다.
//      - text/plain·XML처럼 읽지 않는 형식은 본문이 조용히 무시되어 "보낸 값이 반영되지 않았는데 200"이 된다.
//      Content-Type 헤더는 있지만 본문이 없는 요청(Content-Length: 0, GET 등)은 형식과 관계없이 통과한다.
//   2) 깨진 JSON: body-parser의 원문 오류("Unexpected token …")를 내보내지 않고 정해진 한국어 문장으로 400.
//   3) 값의 모양: JSON 본문과 쿼리스트링 전체를 훑어서
//      - 짝이 맞지 않는 서로게이트가 든 문자열(키 포함, "\ud800" 같은 JSON 이스케이프로 보낼 수 있다)
//        → 이메일 형식 검사(encodeURI)·DB 쿼리 만들기에서 예외가 나 500이 된다
//      - 너무 깊은 중첩(MAX_DEPTH 초과)
//        → DTO 변환(class-transformer)이 재귀로 내려가다 호출 스택을 넘겨 500이 된다 (DTO에 없는 필드여도 변환은 한다)
//      - __proto__·constructor·prototype 키
//        → class-transformer는 이 키를 조용히 건너뛰어서, 다른 모르는 필드(400)와 달리 아무 오류 없이 무시된다.
//          객체의 프로토타입을 바꾸는 키라 어디서든 쓰일 이유가 없으므로 일관되게 거절한다.
//      를 400 VALIDATION_FAILED로 거절한다. 검사는 재귀 없이 직접 만든 스택으로 돌아서, 깊은 값이 와도 이 검사 자체가 스택을 넘기지 않는다.
//   4) 응답 캐시: 모든 응답의 기본 Cache-Control을 no-store로 둔다 (noStoreByDefault).
//   5) 유니코드 정규화: 본문·쿼리의 문자열 값을 NFC(완성형)로 바꾼다 (normalizeInputText, 아래 [왜 NFC로 바꾸나]).
//
// [왜 NFC로 바꾸나]
//   macOS·iOS는 입력·파일 이름의 한글을 NFD(자모를 나눈 표기, "캔" = ᄏ + ᅢ + ᆫ)로 보내는 경우가 많다.
//   화면에는 같은 글자로 보여도 NFC("캔" 한 글자)와는 다른 문자열이라, NFD 그대로 저장하면
//     - 검색이 어긋난다: Windows에서 "캔들"로 찾으면 Mac에서 저장한 "캔들"(NFD)이 나오지 않고, 그 반대도 마찬가지다
//     - 정렬이 어긋난다: 자모 단위로 비교되어 가나다 순서가 깨진다
//     - 글자 수 상한에 일찍 닿는다: 한 음절이 코드 포인트 2~3개라 VARCHAR·코드 포인트 상한을 보이는 글자의 1/3 정도에서 넘는다
//     - 메일 제목·CSV·다운로드 이름처럼 다른 프로그램이 보여 주는 곳에서 자모가 풀어진 채로 보인다
//   그래서 컨트롤러·DTO 검증에 닿기 전에 한 번 NFC로 맞춘다. 길이 검사도 NFC 기준으로 센다.
//   [NFC로 바꾸지 않는 값]  비밀번호(password·currentPassword·newPassword, 공유 링크 password)와 토큰(token)은
//     사용자가 정한 값·서버가 준 값을 바이트 그대로 비교해야 하므로 손대지 않는다 (VERBATIM_KEYS).
//     refresh 토큰은 쿠키로 오고 쿠키는 여기서 건드리지 않는다. 헤더(X-Share-Access 등)도 그대로다.
//   [여기서 다루지 않는 값]  multipart 업로드의 텍스트 필드(kind 등 영문 고정값)는 이 미들웨어보다 뒤에 multer가 읽는다.
//     업로드 파일 이름은 저장할 때 따로 NFC로 맞춘다 (core/common/utils/upload-file-name.ts).
//
// 경로 파라미터(:pid 등)는 라우팅 뒤에 정해져서 여기서 볼 수 없지만, URL의 %XX는 UTF-8로만 풀리므로 반쪽 서로게이트가 생기지 않는다
// (잘못된 %XX는 Express가 400으로 거절한다).
import { HttpException, HttpStatus } from '@nestjs/common';
import { NextFunction, Request, Response } from 'express';
import { AppException, ErrorBody } from '../errors';
import { isWellFormedText } from './utils/text-rules';

/** 본문·쿼리의 객체·배열 중첩 상한. 가장 깊은 요청 본문(브리프 결과물 목록)도 3단계라 넉넉하다 */
export const MAX_DEPTH = 32;

// 프로토타입을 가리키는 키. 일반 객체에서 이 이름으로 값을 넣거나 읽으면 데이터가 아니라 객체 구조를 건드린다
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/** 본문이 있는 요청인지 (type-is의 hasBody와 같은 기준: Transfer-Encoding이 있거나 Content-Length가 0이 아님) */
function hasBody(req: Request): boolean {
  const length = req.headers['content-length'];
  return req.headers['transfer-encoding'] !== undefined || (length !== undefined && length !== '0');
}

/**
 * 1) 본문 형식 확인. 본문 파서보다 먼저 둔다 (받지 않을 형식은 읽기 전에 끊는다).
 *    req.is()는 "type/subtype; charset=…" 같은 매개변수를 무시하고 비교한다. application/merge-patch+json처럼
 *    이름에 json이 들어간 다른 형식은 JSON 파서가 읽지 않으므로(받는 형식은 application/json뿐) 함께 415로 거절한다.
 *    Content-Encoding(gzip 등)이 붙은 본문은 JSON 파서가 415로 거절한다 (app.setup.ts의 inflate: false).
 */
export function rejectUnsupportedBody(req: Request, _res: Response, next: NextFunction): void {
  if (!hasBody(req) || req.is(['application/json', 'multipart/form-data'])) return next();
  next(unsupportedBody());
}

/**
 * 2) 본문 파서 오류 중 "깨진 JSON"을 공통 오류로 바꾼다. JSON 파서 바로 뒤에 둔다.
 *    그냥 두면 Nest가 SyntaxError를 원문 메시지 그대로 400으로 바꿔("Unexpected token } in JSON at position 9") 응답에 나간다.
 *    크기 초과(413)·압축 본문(415) 같은 다른 파서 오류는 그대로 넘겨 전역 예외 필터(core/errors)가 처리한다.
 */
export function jsonParseErrors(
  err: unknown,
  _req: Request,
  _res: Response,
  next: NextFunction,
): void {
  if (
    err instanceof SyntaxError &&
    (err as SyntaxError & { type?: unknown }).type === 'entity.parse.failed'
  ) {
    // JSON 문법 오류뿐 아니라 본문이 객체·배열이 아닌 JSON 값(null, "문자열", 숫자)일 때도 여기로 온다
    // (본문 파서의 strict 모드). 두 경우를 모두 설명하는 문구로 안내한다
    return next(
      new AppException('VALIDATION_FAILED', '요청 본문은 올바른 JSON 객체(또는 배열)여야 해요.'),
    );
  }
  next(err);
}

/** 3) JSON 본문과 쿼리스트링의 값 모양을 확인한다. JSON 파서 뒤에 둔다 */
export function rejectUnsafeInput(req: Request, _res: Response, next: NextFunction): void {
  // Express 5의 req.query는 읽을 때마다 URL에서 새로 만든다. 한 번만 읽어 검사한다
  const problem = inputProblem(req.body) ?? inputProblem(req.query);
  if (problem) return next(new AppException('VALIDATION_FAILED', PROBLEM_MESSAGE[problem]));
  next();
}

/**
 * NFC로 바꾸지 않고 받은 그대로 두는 필드 이름 (위 [NFC로 바꾸지 않는 값]).
 * 어느 깊이에 있든 이 이름의 필드는 값 전체(배열·객체면 그 안까지)를 건드리지 않는다.
 */
export const VERBATIM_KEYS: ReadonlySet<string> = new Set([
  'password',
  'currentPassword',
  'newPassword',
  'token',
]);

/**
 * 5) 본문·쿼리의 문자열 값을 NFC로 바꾼다. 값 모양 확인(rejectUnsafeInput) 뒤에 둔다.
 *    (짝이 맞지 않는 서로게이트처럼 거절할 값은 먼저 400으로 끊고, 남은 올바른 문자열만 정규화한다)
 */
export function normalizeInputText(req: Request, _res: Response, next: NextFunction): void {
  const body: unknown = req.body;
  if (body !== null && typeof body === 'object') normalizeToNfc(body);
  // Express 5의 req.query는 읽을 때마다 URL에서 새로 만드는 getter라, 만든 값을 바꿔도 다음에 읽으면 원래대로 돌아온다.
  // 정규화한 객체를 이 요청의 자기 속성으로 덮어써서 뒤에서 읽는 쪽(@Query() DTO 등)이 그 값을 보게 한다
  const query: unknown = req.query;
  if (query !== null && typeof query === 'object') {
    normalizeToNfc(query);
    Object.defineProperty(req, 'query', {
      value: query,
      writable: true,
      configurable: true,
      enumerable: true,
    });
  }
  next();
}

/**
 * 객체·배열 안의 문자열을 제자리에서 NFC로 바꾼다 (VERBATIM_KEYS 필드는 건너뜀).
 * inputProblem처럼 재귀 없이 스택으로 돈다. 이 함수는 깊이 검사(MAX_DEPTH)를 통과한 값만 받는다.
 * 키 이름은 바꾸지 않는다 (DTO 필드 이름은 영문이라 정규화할 것이 없고, 모르는 키는 검증에서 400이 된다).
 */
export function normalizeToNfc(root: object): void {
  const stack: object[] = [root];
  while (stack.length > 0) {
    const container = stack.pop() as Record<string, unknown>;
    const isArray = Array.isArray(container);
    for (const key of Object.keys(container)) {
      if (!isArray && VERBATIM_KEYS.has(key)) continue;
      const value = container[key];
      if (typeof value === 'string') {
        // 이미 NFC인 문자열(대부분)은 normalize가 같은 값을 돌려준다. 다를 때만 다시 넣는다
        const nfc = value.normalize('NFC');
        if (nfc !== value) container[key] = nfc;
      } else if (value !== null && typeof value === 'object') {
        stack.push(value);
      }
    }
  }
}

/** 4) 모든 응답의 기본 Cache-Control. 핸들러가 직접 정하면(파일 내용의 private, max-age=600 등) 그 값이 덮어쓴다 */
export function noStoreByDefault(_req: Request, res: Response, next: NextFunction): void {
  // 로그인 응답의 토큰, 내 정보, 공유 페이지의 서명 URL처럼 API 응답 대부분은 사람마다 다르고 일정 시간 뒤 무효가 되는 값이다.
  // 브라우저·중간 프록시가 이런 응답을 디스크에 남기거나 다른 요청에 다시 내주지 않게 기본값을 저장 금지로 둔다
  res.setHeader('Cache-Control', 'no-store');
  next();
}

export type InputProblem = 'malformed' | 'depth' | 'key';

const PROBLEM_MESSAGE: Record<InputProblem, string> = {
  malformed: '요청에 올바르지 않은 유니코드 문자(짝이 맞지 않는 서로게이트)가 들어 있어요.',
  depth: `요청 값의 중첩이 너무 깊어요. (최대 ${MAX_DEPTH}단계)`,
  key: '요청에 쓸 수 없는 필드 이름(__proto__, constructor, prototype)이 들어 있어요.',
};

/**
 * 값 전체를 훑어 첫 번째 문제를 돌려준다. 문제가 없으면 null.
 * 재귀 대신 [값, 깊이] 스택으로 돈다: 깊이 3000단계 같은 값도 이 함수는 스택을 넘기지 않고, MAX_DEPTH를 넘는 순간 멈춘다.
 * 본문은 100KB 상한(app.setup.ts), 쿼리는 키 1000개 상한(Express 쿼리 파서)이 있어 훑는 양도 작다.
 */
export function inputProblem(root: unknown): InputProblem | null {
  const stack: Array<[unknown, number]> = [[root, 0]];
  while (stack.length > 0) {
    const [value, depth] = stack.pop()!;
    if (typeof value === 'string') {
      if (!isWellFormedText(value)) return 'malformed';
      continue;
    }
    if (value === null || typeof value !== 'object') continue;
    // 맨 바깥 객체가 0단계. 그 안에 MAX_DEPTH단계까지 들어간 객체·배열을 받는다
    if (depth > MAX_DEPTH) return 'depth';
    if (Array.isArray(value)) {
      for (const item of value) stack.push([item, depth + 1]);
      continue;
    }
    // Object.keys는 JSON.parse가 만든 "__proto__" 키도 자기 속성으로 돌려준다 (프로토타입은 건드리지 않음)
    for (const key of Object.keys(value)) {
      if (FORBIDDEN_KEYS.has(key)) return 'key';
      if (!isWellFormedText(key)) return 'malformed';
      stack.push([(value as Record<string, unknown>)[key], depth + 1]);
    }
  }
  return null;
}

/**
 * 415 VALIDATION_FAILED. 압축 본문 거절(415, all-exceptions.filter.ts)과 같은 상태·코드 조합이다.
 * AppException은 코드 표(error-codes.ts)의 상태(VALIDATION_FAILED = 400)를 쓰므로, 같은 모양의 본문으로 HttpException을 직접 만든다.
 * 전역 예외 필터는 본문에 code가 있으면 그대로 내보낸다. 업로드 API가 아닌 곳의 multipart 거절(multipart-route.interceptor.ts)도 이 응답을 쓴다.
 */
export function unsupportedBody(): HttpException {
  return new HttpException(
    {
      code: 'VALIDATION_FAILED',
      message:
        '지원하지 않는 요청 본문 형식이에요. Content-Type: application/json으로 보내 주세요.',
      details: [],
    } satisfies ErrorBody,
    HttpStatus.UNSUPPORTED_MEDIA_TYPE,
  );
}
