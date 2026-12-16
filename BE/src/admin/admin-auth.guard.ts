// 관리자 API의 로그인·역할 확인 (전역 가드, 접속 주소 확인 AccessGuard 다음에 돈다. admin.module.ts).
//
// [순서]
//   1) 쓰기(GET·HEAD가 아닌 요청)는 머리말 x-requested-with: scenarie-admin이 있어야 한다.
//      쿠키는 SameSite=Strict라 다른 사이트에서 보낸 요청에는 실리지 않지만, 한 겹 더 막는다: 다른 출처의 화면은 이 머리말을 붙이면
//      브라우저가 먼저 CORS 확인(preflight)을 보내고, 관리자 서버는 CORS를 열지 않아 본 요청이 나가지 않는다.
//      로그인처럼 세션이 없는 요청에도 똑같이 본다.
//   2) @AdminPublic()이면 여기서 통과 (로그인·코드 확인·첫 관리자 만들기)
//   3) 쿠키 scn_admin의 세션 → 없거나 끝났으면 401 (화면은 로그인으로)
//   4) @AllowPending()이 아니면: 임시 비밀번호 그대로면 403 PASSWORD_CHANGE_REQUIRED, 2단계 인증 전이면 403 TOTP_SETUP_REQUIRED
//      (2단계 인증은 필수. 등록 전 세션은 내 정보·로그아웃·비밀번호·2단계 인증 등록만 부를 수 있다)
//   5) 역할: OWNER는 모두, 나머지는 @Roles에 적힌 역할만. @Roles가 없으면 OWNER만 (admin-policy.ts 표)
import { CanActivate, createParamDecorator, ExecutionContext, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AdminRole } from '../generated/prisma/client';
import { Request } from 'express';
import { AppException } from '../core/errors';
import { AdminAccessLogInterceptor } from './admin-access-log.interceptor';
import { AdminActor, AdminAuthService } from './admin-auth.service';
import { ADMIN_COOKIE, PENDING_KEY, PUBLIC_KEY, roleAllowed, ROLES_KEY } from './admin-policy';

export const CSRF_HEADER = 'x-requested-with';
export const CSRF_VALUE = 'scenarie-admin';
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export type AdminRequest = Request & { admin?: AdminActor };

/** 컨트롤러 인자: 지금 로그인한 관리자 (가드가 붙인 값) */
export const Actor = createParamDecorator(
  (_: unknown, ctx: ExecutionContext): AdminActor =>
    ctx.switchToHttp().getRequest<AdminRequest>().admin!,
);

@Injectable()
export class AdminAuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly auth: AdminAuthService,
    private readonly accessLog: AdminAccessLogInterceptor,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest<AdminRequest>();
    const meta = <T>(key: string) =>
      this.reflector.getAllAndOverride<T>(key, [ctx.getHandler(), ctx.getClass()]);

    if (!SAFE_METHODS.has(req.method) && req.headers[CSRF_HEADER] !== CSRF_VALUE) {
      throw new AppException(
        'FORBIDDEN',
        '관리자 화면에서 보낸 요청이 아니에요. 화면을 새로고침해 주세요.',
      );
    }
    if (meta<boolean>(PUBLIC_KEY)) return true;

    const cookies = (req as { cookies?: Record<string, unknown> }).cookies;
    const actor = await this.auth.resolve(cookies?.[ADMIN_COOKIE], req.ip ?? null);
    if (!actor) throw new AppException('UNAUTHORIZED', '로그인이 필요해요.');
    req.admin = actor;

    try {
      if (!meta<boolean>(PENDING_KEY)) {
        if (actor.mustChangePassword) {
          throw new AppException('PASSWORD_CHANGE_REQUIRED', '임시 비밀번호를 먼저 바꿔 주세요.');
        }
        if (!actor.totpEnabled) {
          throw new AppException('TOTP_SETUP_REQUIRED', '2단계 인증을 먼저 등록해 주세요.');
        }
      }
      if (!roleAllowed(actor.role, meta<AdminRole[]>(ROLES_KEY))) {
        throw new AppException(
          'FORBIDDEN',
          '이 작업을 할 권한이 없어요. 권한이 필요하면 소유자(OWNER)에게 요청해 주세요.',
        );
      }
    } catch (err) {
      // 거부도 접속 기록에 남긴다: 가드에서 던지면 조회 기록 인터셉터가 돌지 않는다 (안전성 확보조치 제8조: 권한 없는 접근 시도)
      await this.accessLog.record(req, (err as AppException).getStatus(), null);
      throw err;
    }
    return true;
  }
}
