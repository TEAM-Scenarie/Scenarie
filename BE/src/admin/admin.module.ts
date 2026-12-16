// 로컬 관리자 서버의 모듈과 공통 설정. (main.ts가 띄우고, e2e 테스트도 같은 설정으로 띄운다)
//
// [API 서버(AppModule)와 따로 두는 이유]
//   관리자 API가 공개 API 포트에 실수로라도 붙지 않게, 컨트롤러 목록 자체를 나눈다.
//   AppModule의 ApiModule(사용자 API)·전역 JwtAuthGuard·작업 큐 워커는 불러오지 않고,
//   .env 검증·DB·서비스만 같이 쓴다 (운영자 명령 src/cli/admin.ts의 CliModule과 같은 구성 + 관리자 컨트롤러).
//
// [setupApp(app.setup.ts)을 쓰지 않는 이유]
//   그 설정에는 공개 API용 CORS(프론트 주소 허용)·trust proxy(X-Forwarded-For 믿기)·/api/v1 접두사가 들어 있다.
//   관리자 서버는 다른 사이트에서 부를 일이 없고(CORS를 켜지 않음 = 다른 주소의 화면은 응답을 읽을 수 없다),
//   접속 주소는 소켓 주소만 믿어야 한다(admin-access.ts). 그래서 본문·검증·응답 형식 부분만 같은 것을 골라 쓴다.
import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import helmet from 'helmet';
import { resolve } from 'node:path';
import {
  jsonParseErrors,
  noStoreByDefault,
  normalizeInputText,
  rejectUnsafeInput,
  rejectUnsupportedBody,
} from '../core/common/request-input';
import { ResponseInterceptor } from '../core/common/response.interceptor';
import { AppValidationPipe } from '../core/common/validation.pipe';
import { Env, validateEnv } from '../core/config/env.validation';
import { AllExceptionsFilter } from '../core/errors';
import { InfraModule } from '../core/infra/infra.module';
import { ServicesModule } from '../domains/services.module';
import cookieParser from 'cookie-parser';
import { AccessGuard, adminNetworkOf } from './admin-access';
import { AdminAccessLogInterceptor } from './admin-access-log.interceptor';
import { AdminAccountsController } from './admin-accounts.controller';
import { AdminAccountsService } from './admin-accounts.service';
import { AdminAuditService } from './admin-audit.service';
import { AdminAuthController } from './admin-auth.controller';
import { AdminAuthGuard } from './admin-auth.guard';
import { AdminAuthService } from './admin-auth.service';
import { AdminBillingController } from './admin-billing.controller';
import { AdminCodesController } from './admin-codes.controller';
import { AdminOpsController } from './admin-ops.controller';
import { AdminPlanLimitsController } from './admin-plan-limits.controller';
import { AdminPlansController } from './admin-plans.controller';
import { AdminReportsController } from './admin-reports.controller';
import { ADMIN_CSP, adminWeb, allowedOnly } from './admin-web';
import { AdminController } from './admin.controller';
import { AdminService } from './admin.service';
import { auditContextMiddleware } from './audit-context';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true, cache: true, validate: validateEnv }),
    InfraModule,
    ServicesModule,
  ],
  controllers: [
    AdminAuthController,
    AdminAccountsController,
    AdminCodesController,
    AdminPlansController,
    AdminPlanLimitsController,
    AdminBillingController,
    AdminController,
    AdminOpsController,
    AdminReportsController,
  ],
  // 전역 가드 두 개, 적은 순서대로 돈다: 접속 주소 확인(화면 파일은 미들웨어 allowedOnly가 본다, admin-access.ts) →
  // 로그인·2단계 인증·역할·x-requested-with (admin-auth.guard.ts). 전역이라 새 컨트롤러도 빠짐없이 거친다.
  // 관리자 서비스들은 관리자 서버에서만 쓰므로 공용 ServicesModule이 아니라 여기에 둔다
  providers: [
    { provide: APP_GUARD, useClass: AccessGuard },
    { provide: APP_GUARD, useClass: AdminAuthGuard },
    // 로그인한 관리자 요청마다 조회 기록 (누가·언제·누구의 정보를, admin-access-log.interceptor.ts)
    { provide: APP_INTERCEPTOR, useClass: AdminAccessLogInterceptor },
    // 가드도 거절한 요청을 기록하려고 같은 클래스를 주입받는다 (APP_INTERCEPTOR 토큰만으로는 클래스로 주입되지 않는다)
    AdminAccessLogInterceptor,
    AdminService,
    AdminAuthService,
    AdminAccountsService,
    AdminAuditService,
  ],
})
export class AdminModule {}

/** 관리자 앱 공통 설정. 각 단계의 이유는 app.setup.ts의 같은 줄 주석 참고 */
export function setupAdminApp(app: NestExpressApplication): void {
  // 정적 화면 파일은 Nest 가드를 거치지 않으므로 접속 주소 확인을 맨 앞에 둔다 (admin-web.ts)
  const config = app.get(ConfigService<Env, true>);
  app.use(allowedOnly(adminNetworkOf(config).allow));
  // 같은 컴퓨터의 https 입구(Caddy)가 넘겨준 X-Forwarded-For만 믿는다: 감사·로그인 기록에 실제 접속 IP가 남게.
  // 접속 허용 여부는 여전히 소켓 주소로만 본다 (allowedOnly·AccessGuard, admin-access.ts)
  app.set('trust proxy', 'loopback');
  // 기본 보안 헤더 + 관리자 화면용 CSP (이유는 admin-web.ts 상단 주석)
  app.use(helmet({ contentSecurityPolicy: { useDefaults: false, directives: ADMIN_CSP } }));
  app.use(noStoreByDefault);
  // 요청마다 감사 맥락(요청 id·브라우저 요약)을 연다: 감사 기록이 어디서 남든 이 요청의 것을 붙인다 (audit-context.ts)
  app.use(auditContextMiddleware);
  // 로그인 세션 쿠키(scn_admin)를 req.cookies로 읽는다 (admin-auth.guard.ts)
  app.use(cookieParser());
  // 화면 파일 (FE2 관리자 빌드). /api가 아닌 GET만 받고 나머지는 아래 API로 넘긴다.
  // 기본 위치는 실행한 폴더(BE) 기준 ../FE2/dist-admin: 저장소가 BE·FE2를 나란히 두는 구조라서
  const webDir = config.get('ADMIN_WEB_DIR', { infer: true });
  app.use(adminWeb(resolve(process.cwd(), webDir ?? '../FE2/dist-admin')));
  app.use(rejectUnsupportedBody);
  app.useBodyParser('json', { limit: '100kb', inflate: false });
  app.use(jsonParseErrors);
  app.use(rejectUnsafeInput);
  app.use(normalizeInputText);
  app.useGlobalPipes(
    new AppValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
  );
  // 오류 수집 표(error_reports)에는 남기지 않는다: 운영자가 로컬에서 쓰는 화면이라 서버 로그로 충분하다
  app.useGlobalFilters(new AllExceptionsFilter());
  app.useGlobalInterceptors(new ResponseInterceptor());
}
