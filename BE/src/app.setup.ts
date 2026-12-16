// "모든 요청에 공통으로 적용할 것"을 앱에 설정하는 함수.
//   보안 헤더, 응답 캐시 금지, 쿠키 파싱, CORS, 요청 본문 형식·값 확인, URL 접두사, 요청 검증, 공통 응답·오류 형식
//
// main.ts(실제 서버)와 test/*.e2e-spec.ts(e2e 테스트)가 같이 쓴다.
// 테스트에서도 실제 서버와 똑같은 설정으로 요청을 처리해야 테스트 결과를 믿을 수 있기 때문이다.
import { VersioningType } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import cookieParser from 'cookie-parser';
import helmet from 'helmet';
import type { Server } from 'node:http';
import { clientContextMiddleware } from './core/common/client-context';
import { MultipartRouteInterceptor } from './core/common/multipart-route.interceptor';
import {
  jsonParseErrors,
  noStoreByDefault,
  normalizeInputText,
  rejectUnsafeInput,
  rejectUnsupportedBody,
} from './core/common/request-input';
import { ResponseInterceptor } from './core/common/response.interceptor';
import { AppValidationPipe } from './core/common/validation.pipe';
import { Env } from './core/config/env.validation';
import { AllExceptionsFilter } from './core/errors';
import { ErrorReportService } from './domains/error-reports/error-report.service';

/**
 * 요청 하나를 다 받기까지 기다리는 최대 시간(초)을 정한다. 0이면 제한하지 않는다.
 *
 * [왜 바꾸나?]
 *   Node의 기본값(http.Server.requestTimeout)은 300초이고, 본문까지 다 받는 시간을 센다.
 *   납품 파일은 DELIVERY_FILE_MAX_BYTES(기본 500MB)까지 받는데, 업로드 속도가 10Mbps면 400MB에 약 320초가 걸려
 *   기본값으로는 끝까지 받지 못하고 끊긴다 (다시 시도해도 같은 속도면 계속 실패한다).
 *   리버스 프록시가 본문을 모아 두었다가 넘기면(nginx 기본) 문제가 없지만, 본문을 그대로 흘려보내는 프록시도 많다.
 *   헤더를 받는 시간(headersTimeout)은 66초로 둔다 (기본 60초 → 연결 유지 65초보다 길어야 해서, 아래 [연결 재사용]). 느린 헤더 요청은 그대로 짧게 끊는다.
 * Nest 앱이 아니라 http 서버를 받는다: 관리자 서버(admin/main.ts)는 Nest가 모르는 서버(ZeroTier·ADMIN_BIND 주소)도 따로 열어서
 *   그 서버들에도 같은 시간을 걸어야 하기 때문이다.
 */
export function applyHttpTimeouts(server: Server, requestTimeoutSec: number): void {
  // 값이 숫자가 아니면(설정 검증을 거치지 않은 테스트용 설정 등) Node 기본값을 그대로 둔다
  if (!Number.isInteger(requestTimeoutSec) || requestTimeoutSec < 0) return;
  server.requestTimeout = requestTimeoutSec * 1000;
  // [연결 재사용] (#14) 앞의 nginx·Caddy가 upstream keepalive로 연결을 다시 쓰면, Node가 먼저 닫은 연결에 요청을 실어 보내
  //   가끔 502가 난다. Node 기본(5초)은 프록시의 유휴 시간(nginx keepalive_timeout 기본 60초)보다 짧아서 그렇다.
  //   그래서 Node 쪽을 더 길게(65초) 둔다. headersTimeout은 keepAliveTimeout보다 커야 하므로 아래에서 함께 맞춘다
  server.keepAliveTimeout = 65_000;
  // 헤더를 받는 시간은 요청 전체 시간보다 길 수 없다. 서버를 만들 때 넘겼다면 Node가 거절하는 조합인데(ERR_OUT_OF_RANGE),
  // 만든 뒤에 바꾸면 확인하지 않아 "전체 30초인데 헤더는 60초까지 기다리는" 서버가 된다. 그래서 헤더 시간을 전체 시간에 맞춰 줄인다.
  // 기본값(전체 3600초·헤더 60초)이나 0(제한 없음)에서는 아무것도 바뀌지 않는다
  if (server.requestTimeout > 0 && server.headersTimeout > server.requestTimeout) {
    server.headersTimeout = server.requestTimeout;
  }
  // headersTimeout은 keepAliveTimeout보다 길어야 한다 (Node 문서: 아니면 다시 쓰는 연결의 첫 요청이 헤더 시간 초과로 끊길 수 있다).
  // 기본 헤더 시간(60초)을 66초로 늘린다. 요청 전체 시간이 그보다 짧으면 연결 유지 시간을 그 안으로 줄인다
  if (server.headersTimeout > 0 && server.headersTimeout <= server.keepAliveTimeout) {
    const cap = server.requestTimeout > 0 ? server.requestTimeout : Infinity;
    server.headersTimeout = Math.min(server.keepAliveTimeout + 1_000, cap);
    if (server.headersTimeout <= server.keepAliveTimeout) {
      server.keepAliveTimeout = Math.max(1_000, server.headersTimeout - 1_000);
    }
  }
}

export function setupApp(app: NestExpressApplication): void {
  // ConfigService<Env, true>: env 키 이름과 값 타입을 자동완성·타입체크 받기 위한 제네릭
  const config = app.get(ConfigService<Env, true>);

  // 신뢰하는 리버스 프록시만 X-Forwarded-For를 반영한다.
  // 아무나 보낸 X-Forwarded-For를 믿으면 IP를 위조해서 rate limit 같은 IP 기준 제한을 피할 수 있다.
  const trusted = config.get('TRUSTED_PROXIES', { infer: true });
  app.set('trust proxy', trusted.length ? trusted : false);

  app.use(helmet()); // 보안 관련 응답 헤더 일괄 설정 (클릭재킹·MIME 스니핑 방지 등)
  // 응답 기본 Cache-Control: no-store (토큰·개인 정보가 든 응답을 브라우저·프록시가 저장하지 않게).
  // 맨 앞에 두어 아래 미들웨어의 오류 응답에도 붙는다. 파일 내용처럼 핸들러가 직접 정하면 그 값이 쓰인다 (request-input.ts)
  app.use(noStoreByDefault);
  app.use(cookieParser()); // req.cookies 사용 가능하게 (refresh_token 쿠키 읽기용)
  // credentials: true → 프론트(다른 도메인)에서 쿠키를 주고받을 수 있게 허용
  // exposedHeaders: 다른 도메인의 프론트 코드는 기본 응답 헤더(Content-Type 등) 몇 개만 읽을 수 있다.
  //   사용량 CSV(GET .../usage/entries.csv)처럼 Bearer 인증 때문에 fetch로 받아야 하는 파일은
  //   Content-Disposition을 열어 줘야 프론트가 서버가 정한 파일 이름을 읽을 수 있다
  // 본문 확인(아래)보다 먼저 둔다: 본문 형식·값 오류(400·413·415) 응답에도 CORS 헤더가 붙어야
  //   다른 도메인의 프론트가 "CORS 오류"가 아니라 실제 오류 코드를 읽을 수 있다
  app.enableCors({
    origin: config.get('CORS_ORIGINS', { infer: true }),
    credentials: true,
    exposedHeaders: ['Content-Disposition'],
    // preflight 결과를 브라우저가 2시간(Chrome 상한) 기억하게 (#14). 다른 출처에서 부를 때(데스크톱 앱·운영 api 도메인)
    // Authorization 헤더 때문에 요청마다 OPTIONS가 먼저 나가 순차 호출의 왕복이 두 배가 됐다
    maxAge: 7200,
  });

  // [요청 본문] JSON만 받는다 (파일 업로드만 multipart). 순서가 중요하다 (각 단계의 이유는 core/common/request-input.ts)
  //   1) 본문 형식 확인: JSON·multipart가 아닌 본문(폼 urlencoded, text/plain, XML 등)은 읽기 전에 415로 거절
  //   2) JSON 파서: 가장 큰 요청(브리프)도 수 KB라 100KB로 충분하다. 큰 본문으로 파싱에 시간을 쓰게 하는 요청을 막는다.
  //      압축된 본문(Content-Encoding: gzip·deflate·br)은 받지 않는다 (inflate: false → 415).
  //      우리 API 요청은 크기가 작아 압축할 이유가 없고, 외부에서 보낸 압축 데이터를 서버가 풀지 않는 편이 안전하다.
  //   3) 깨진 JSON → 정해진 한국어 문장의 400
  //   4) 본문·쿼리 값 모양 확인: 짝 없는 서로게이트, 너무 깊은 중첩, __proto__ 같은 키 → 400
  //   5) 본문·쿼리의 문자열을 NFC(완성형)로 맞춘다. Mac·iPhone이 보내는 NFD 한글(자모를 나눈 표기)도 같은 글자로 저장·검색되게 한다.
  //      비밀번호·토큰 필드는 받은 그대로 둔다. 4) 뒤에 두어 거절할 값은 먼저 끊고 올바른 문자열만 바꾼다
  //   폼(urlencoded) 파서는 등록하지 않는다. 쓰는 API가 없고, 1)에서 이미 415로 거절된다.
  //   (main.ts는 NestFactory.create에 bodyParser: false를 넘겨 Nest가 기본 폼 파서를 따로 붙이지 않게 한다.
  //    e2e 테스트처럼 이 옵션 없이 만든 앱에는 Nest가 시작할 때 기본 파서를 뒤에 붙이지만, 폼 본문은 1)에서 먼저 끊긴다)
  //   파일 업로드 multipart는 업로드 API의 multer가 따로 읽는다 (업로드가 아닌 API의 multipart는 MultipartRouteInterceptor가 415)
  app.use(rejectUnsupportedBody);
  app.useBodyParser('json', { limit: '100kb', inflate: false });
  app.use(jsonParseErrors);
  app.use(rejectUnsafeInput);
  app.use(normalizeInputText);
  // 6) 보낸 탭 id(X-Client-Id)를 요청 맥락에 둔다. 실시간 신호가 보낸 탭만 건너뛰게 (client-context.ts). 파서 뒤라야 맥락이 끊기지 않는다
  app.use(clientContextMiddleware);
  applyHttpTimeouts(app.getHttpServer(), config.get('HTTP_REQUEST_TIMEOUT_SEC', { infer: true }));

  // URL 구조: /api/v1/... (헬스체크만 버전 없이 /api/health)
  app.setGlobalPrefix('api');
  app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1' });

  // 요청 body를 각 도메인의 *.schema.ts(DTO) 규칙대로 검증한다 (같은 문장의 오류는 한 번만, validation.pipe.ts)
  app.useGlobalPipes(
    new AppValidationPipe({
      whitelist: true, // DTO에 없는 필드는 제거
      forbidNonWhitelisted: true, // 아예 400으로 거부 (오타 난 필드를 조용히 무시하지 않도록)
      transform: true, // plain JSON → DTO 클래스 인스턴스로 변환 (@Transform 적용)
    }),
  );
  // 모든 오류 → { error: { code, message, details } }. 예상 못한 500은 오류 수집 표(error_reports)에도 남긴다
  const reports = app.get(ErrorReportService);
  app.useGlobalFilters(new AllExceptionsFilter((e, req) => reports.recordServer(e, req)));
  app.useGlobalInterceptors(
    // 업로드 API가 아닌 곳으로 온 multipart 본문 → 415 (메서드에 붙은 multer보다 먼저 돈다)
    new MultipartRouteInterceptor(app.get(Reflector)),
    new ResponseInterceptor(), // 모든 성공 응답 → { data, meta? }
  );
}
