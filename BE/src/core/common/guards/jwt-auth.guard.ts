// 모든 요청의 Access Token을 검사하는 전역 인증 가드. (Flask의 jwt_callbacks.py + @jwt_required 역할)
// app.module.ts에서 APP_GUARD로 등록되어, 컨트롤러에 따로 붙이지 않아도 모든 API에 적용된다.
//
// [요청 한 번의 흐름]
//   1) @Public()이 붙은 API면 → 검사 없이 통과
//   2) Authorization: Bearer <accessToken> 헤더 확인    → 없으면 401 UNAUTHORIZED (Bearer는 대소문자 무관)
//   3) JWT 서명·만료 검증                               → 만료면 401 TOKEN_EXPIRED, 위조면 401 UNAUTHORIZED
//   4) DB에서 사용자 상태 확인 (ACTIVE, 탈퇴 안 함, 토큰 버전 일치, 세션이 로그아웃되지 않음) → 아니면 401 UNAUTHORIZED
//   5) req.user에 사용자 정보 저장 → 컨트롤러에서 @CurrentUser()로 꺼내 씀
//
// [프론트 입장에서]
//   TOKEN_EXPIRED  → POST /api/v1/auth/refresh 로 새 토큰을 받고 원래 요청을 다시 보낸다
//   UNAUTHORIZED   → 로그인 화면으로 보낸다
import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtService, TokenExpiredError } from '@nestjs/jwt';
import { AppException } from '../../errors';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { IS_PUBLIC_KEY } from '../decorators/public.decorator';
import { AuthRequest } from '../types/auth-user';

/**
 * Access Token(JWT) 안에 담는 값.
 * 이메일·이름 같은 정보는 넣지 않는다. JWT는 누구나 디코딩해서 읽을 수 있고,
 * 정보가 바뀌어도 토큰이 만료될 때까지 옛날 값이 남기 때문이다.
 */
export interface AccessTokenPayload {
  sub: string; // subject = users.public_id
  // users.token_version. 비밀번호 재설정·변경 등으로 DB 값이 올라가면 이 토큰은 즉시 무효가 된다.
  // (JWT는 만료 전에 취소할 수 없어서, 매 요청 DB 값과 비교하는 방식으로 취소를 흉내 낸다)
  ver: number;
  // 이 토큰을 발급한 로그인 세션(refresh_tokens.family_id, ULID). 그 세션이 로그아웃되면 이 토큰도 즉시 무효가 된다.
  // (기기 하나만 로그아웃시킬 때 tokenVersion을 올리면 모든 기기의 토큰이 무효가 되므로, 세션 단위로 따로 확인한다)
  // 모든 Access Token에 들어 있다 (token.service.ts signAccess). 없는 토큰은 이 서버가 발급한 로그인 토큰이 아니므로 거부한다.
  sid: string;
}

@Injectable()
export class JwtAuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector, // 데코레이터 메타데이터(@Public) 조회용
    private readonly jwt: JwtService, // JWT 서명 검증 (비밀키는 infra.module.ts에서 설정)
    private readonly prisma: PrismaService,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    // 1) @Public() 확인. 메서드에 붙었는지 먼저 보고, 없으면 컨트롤러 클래스에 붙었는지 본다
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      ctx.getHandler(),
      ctx.getClass(),
    ]);
    if (isPublic) return true;

    // 2) "Bearer eyJ..." → ['Bearer', 'eyJ...']
    //    인증 방식 이름(Bearer)은 대소문자를 가리지 않는다 (HTTP 인증 규격 RFC 9110 11.1).
    //    "bearer"·"BEARER"로 보내는 클라이언트·프록시도 있어서, 대소문자만 다른 헤더를 401로 거절하지 않는다
    const req = ctx.switchToHttp().getRequest<AuthRequest>();
    const [scheme, token] = (req.headers.authorization ?? '').split(' ');
    if (scheme?.toLowerCase() !== 'bearer' || !token) {
      throw new AppException('UNAUTHORIZED', '로그인이 필요해요.');
    }

    // 3) 서명·만료 검증. 실패하면 jsonwebtoken이 예외를 던진다
    let payload: AccessTokenPayload;
    try {
      payload = await this.jwt.verifyAsync<AccessTokenPayload>(token);
    } catch (e) {
      // 만료만 따로 구분해야 프론트가 "재발급"과 "재로그인"을 나눠 처리할 수 있다
      if (e instanceof TokenExpiredError) {
        throw new AppException('TOKEN_EXPIRED', '로그인이 만료됐어요. 다시 로그인해 주세요.');
      }
      throw new AppException(
        'UNAUTHORIZED',
        '로그인 정보가 올바르지 않아요. 다시 로그인해 주세요.',
      );
    }
    // 서명이 맞아도 값의 모양은 한 번 더 본다. sid가 빠진 토큰을 받으면 아래 세션 조건(familyId)이 비어
    // "어느 세션이든 살아 있으면 통과"가 되고, 로그아웃시킨 기기의 토큰을 막지 못한다.
    // ver도 숫자가 아니면 토큰 버전 비교가 의미 없어지므로 같은 오류로 거부한다.
    if (
      typeof payload.sub !== 'string' ||
      typeof payload.sid !== 'string' ||
      !payload.sid ||
      typeof payload.ver !== 'number'
    ) {
      throw new AppException(
        'UNAUTHORIZED',
        '로그인 정보가 올바르지 않아요. 다시 로그인해 주세요.',
      );
    }

    // 4) 토큰이 유효해도 그 사이 정지·탈퇴됐거나 비밀번호가 바뀌었을 수 있으므로 매 요청 DB에서 확인한다.
    //    (public_id unique 인덱스 조회 한 번이라 비용이 작다)
    //    sid의 세션에 살아 있는 refresh 토큰이 있는지도 같은 쿼리(EXISTS)로 확인한다.
    //    로그인된 기기 목록에서 로그아웃시킨 기기·로그아웃한 기기의 Access Token은 여기서 바로 막힌다.
    //    (회전은 "옛 토큰 폐기 + 새 토큰 생성"을 한 트랜잭션으로 하므로, 살아 있는 세션에는 늘 살아 있는 토큰이 있다)
    const user = await this.prisma.user.findFirst({
      where: {
        publicId: payload.sub,
        status: 'ACTIVE',
        deletedAt: null,
        refreshTokens: {
          some: { familyId: payload.sid, revokedAt: null, expiresAt: { gt: new Date() } },
        },
      },
      select: { id: true, publicId: true, email: true, emailVerifiedAt: true, tokenVersion: true },
    });
    if (!user || user.tokenVersion !== payload.ver) {
      throw new AppException(
        'UNAUTHORIZED',
        '로그인 정보가 올바르지 않아요. 다시 로그인해 주세요.',
      );
    }

    // 5) 이후 컨트롤러에서 @CurrentUser()로 꺼내 쓴다
    req.user = {
      id: user.id,
      publicId: user.publicId,
      email: user.email,
      emailVerified: user.emailVerifiedAt !== null,
      sessionId: payload.sid,
    };
    return true;
  }
}
