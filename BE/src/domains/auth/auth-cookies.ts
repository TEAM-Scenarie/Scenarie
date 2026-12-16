// 인증에 쓰는 쿠키 두 종류를 굽고·읽고·지우는 도우미. 이메일 로그인과 소셜 로그인 컨트롤러가 같이 쓴다.
//
//   refresh_token : 로그인 세션 토큰 (14일). Path=/api/v1/auth
//   oauth_state   : 소셜 로그인 시작~콜백 사이에만 쓰는 1회용 값 (10분). Path=/api/v1/auth/oauth
//   oauth_signup  : 구글로 처음 온 사람의 대기 가입 토큰. 콜백~가입 동의 사이에만 쓴다 (10분). Path=/api/v1/auth/oauth
//
// [공통 옵션]
//   HttpOnly : 자바스크립트(document.cookie)로 읽을 수 없다 → XSS 공격으로 스크립트가 심어져도 탈취 불가
//   Secure   : HTTPS에서만 전송. 로컬 개발(http://localhost)에서도 쓰기 위해 production에서만 켠다
//   SameSite=Lax : 다른 사이트가 몰래 보내는 POST 요청에는 쿠키를 싣지 않는다 (CSRF 방어)
//                  단, 다른 사이트에서 "링크를 눌러 이동"하는 GET에는 실린다 → 소셜 로그인 콜백이 이 덕분에 동작한다
//   Path     : 쿠키를 보낼 경로를 좁혀서, 관계없는 API 요청마다 토큰이 실려 다니지 않게 한다
import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { CookieOptions, Request, Response } from 'express';
import { Env } from '../../core/config/env.validation';
import { ClientInfo, IssuedRefresh } from './token.service';

const REFRESH_COOKIE = 'refresh_token';
const REFRESH_COOKIE_PATH = '/api/v1/auth';
const OAUTH_STATE_COOKIE = 'oauth_state';
const OAUTH_STATE_COOKIE_PATH = '/api/v1/auth/oauth';
const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;
const OAUTH_SIGNUP_COOKIE = 'oauth_signup';

/** 요청에서 기기 정보를 뽑는다. ip는 main.ts의 trust proxy 설정에 따라 프록시 뒤 실제 IP가 된다 */
export const clientInfo = (req: Request): ClientInfo => ({
  userAgent: req.headers['user-agent'],
  ip: req.ip,
});

/**
 * Authorization: Bearer <토큰> 헤더의 토큰. 없거나 형식이 다르면 undefined. (쿠키는 아니지만 요청에서 인증 값을 읽는 도우미라 같이 둔다)
 * 전역 인증 가드를 거치지 않는 곳에서 쓴다: 로그아웃(auth.controller.ts), 비밀번호 변경 반복 요청 판단(users/password-changed.filter.ts).
 * 읽는 규칙(Bearer 대소문자 무관)은 전역 인증 가드(jwt-auth.guard.ts 2)와 같다.
 */
export function readBearer(req: Request): string | undefined {
  const [scheme, token] = (req.headers.authorization ?? '').split(' ');
  return scheme?.toLowerCase() === 'bearer' && token ? token : undefined;
}

@Injectable()
export class AuthCookies {
  constructor(private readonly config: ConfigService<Env, true>) {}

  // ---------- refresh_token ----------

  setRefresh(res: Response, refresh: IssuedRefresh): void {
    res.cookie(REFRESH_COOKIE, refresh.token, {
      ...this.base(REFRESH_COOKIE_PATH),
      expires: refresh.expiresAt, // 쿠키 수명 = 토큰 수명 (14일)
    });
  }

  /** 쿠키 파싱은 main.ts의 cookieParser()가 해준다 */
  readRefresh(req: Request): string | undefined {
    return this.read(req, REFRESH_COOKIE);
  }

  clearRefresh(res: Response): void {
    // 지울 때도 path 등 옵션이 구울 때와 같아야 브라우저가 같은 쿠키로 인식한다
    res.clearCookie(REFRESH_COOKIE, this.base(REFRESH_COOKIE_PATH));
  }

  // ---------- oauth_state ----------

  setOAuthState(res: Response, value: string): void {
    res.cookie(OAUTH_STATE_COOKIE, value, {
      ...this.base(OAUTH_STATE_COOKIE_PATH),
      maxAge: OAUTH_STATE_TTL_MS,
    });
  }

  readOAuthState(req: Request): string | undefined {
    return this.read(req, OAUTH_STATE_COOKIE);
  }

  clearOAuthState(res: Response): void {
    res.clearCookie(OAUTH_STATE_COOKIE, this.base(OAUTH_STATE_COOKIE_PATH));
  }

  // ---------- oauth_signup ----------
  // 구글로 처음 온 사람의 대기 가입 토큰 (oauth.service.ts [가입 동의 단계]). state 쿠키와 같은 경로·수명(10분)이다.
  // POST /auth/oauth/complete-signup은 같은 사이트의 fetch라 SameSite=Lax여도 실린다 (credentials: 'include')

  setPendingSignup(res: Response, token: string): void {
    res.cookie(OAUTH_SIGNUP_COOKIE, token, {
      ...this.base(OAUTH_STATE_COOKIE_PATH),
      maxAge: OAUTH_STATE_TTL_MS,
    });
  }

  readPendingSignup(req: Request): string | undefined {
    return this.read(req, OAUTH_SIGNUP_COOKIE);
  }

  clearPendingSignup(res: Response): void {
    res.clearCookie(OAUTH_SIGNUP_COOKIE, this.base(OAUTH_STATE_COOKIE_PATH));
  }

  // ---------- 내부 ----------

  private read(req: Request, name: string): string | undefined {
    const value: unknown = req.cookies?.[name];
    return typeof value === 'string' && value ? value : undefined;
  }

  private base(path: string): CookieOptions {
    return {
      httpOnly: true,
      secure: this.config.get('NODE_ENV', { infer: true }) === 'production',
      sameSite: 'lax',
      path,
    };
  }
}
