// 인증(auth) API. (Flask의 api/auth/routes.py 역할)
//
// [컨트롤러의 책임은 딱 3가지만]
//   1) 요청 값 받기 : @Body()의 DTO 타입(domains/auth/auth.schema.ts)으로 자동 검증된다
//   2) 서비스 호출  : 실제 로직은 전부 domains/auth/auth.service.ts에 맡긴다
//   3) 응답 만들기  : 결과를 return 하면 core/common/response.interceptor.ts가 { data } 로 감싼다
//   → 비즈니스 로직, DB 접근, try/catch는 여기에 쓰지 않는다.
//     (예외는 core/errors/all-exceptions.filter.ts가 공통 오류 형식으로 바꿔준다)
//   예외로, refresh 토큰 "쿠키"는 HTTP에 속한 일이라 여기서 다룬다. (쿠키 옵션은 auth-cookies.ts)
//   로그인 429의 Retry-After 헤더는 전역 오류 필터가 details[0].retryAfterSeconds를 보고 단다 (all-exceptions.filter.ts [Retry-After]).
//
// [프론트 기준 전체 흐름]
//   1) POST /auth/signup        → 인증 메일 발송 (개발 중엔 서버 로그에 링크 출력)
//   2) POST /auth/verify-email  → 메일 링크의 token으로 인증 완료
//   3) POST /auth/login         → 바디로 accessToken, 쿠키로 refresh_token 받음
//   4) 이후 모든 요청 헤더에      Authorization: Bearer <accessToken>
//   5) 401 TOKEN_EXPIRED 응답   → POST /auth/refresh (쿠키 자동 전송) → 새 accessToken
//   6) POST /auth/logout        → 현재 기기 세션 종료
//   (다른 기기 세션 목록·로그아웃은 GET·DELETE /me/sessions, users/me.controller.ts)
//
// [refresh 토큰을 쿠키로 주는 이유]
//   HttpOnly 쿠키는 자바스크립트로 읽을 수 없어서, XSS 공격으로 스크립트가 심어져도 토큰을 훔쳐 갈 수 없다.
//   프론트는 fetch/axios에 credentials: 'include'(withCredentials: true)만 켜면 브라우저가 알아서 보낸다.
import { Body, Controller, HttpCode, HttpStatus, Post, Req, Res } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { Request, Response } from 'express';
import { Public } from '../../core/common/decorators/public.decorator';
import { AppException, ErrorBody } from '../../core/errors';
import { PublicUser } from '../users/user.model';
import {
  ConfirmEmailChangeDto,
  EmailDto,
  LoginDto,
  ResetPasswordDto,
  SignupDto,
  VerifySignupEmailDto,
} from './auth.schema';
import { AuthResult, AuthService } from './auth.service';
import { AuthCookies, clientInfo, readBearer } from './auth-cookies';

// 비밀번호 대입·메일 폭탄 방지용 rate limit: 같은 IP에서 API별로 분당 5회.
// 초과하면 429 TOO_MANY_REQUESTS. (그 외 API는 app.module.ts의 기본값 분당 120회)
// 비밀번호를 확인하는 다른 API(PATCH /me/password, users/me.controller.ts)도 같은 값을 쓴다.
export const STRICT = { default: { limit: 5, ttl: 60_000 } };

// @ApiTags: Swagger 문서(/api/docs)에서 묶일 그룹 이름
// @Controller('auth'): 이 파일의 최종 경로는 /api/v1/auth/...
//   (/api 는 main.ts의 setGlobalPrefix, /v1 은 enableVersioning이 붙여준다)
@ApiTags('auth')
@Controller('auth')
export class AuthController {
  constructor(
    private readonly auth: AuthService,
    private readonly cookies: AuthCookies, // 쿠키 옵션은 auth-cookies.ts 참고
  ) {}

  /**
   * 이메일 가입
   * 성공 201: { data: { id, email, name, emailVerified: false } }
   * 실패: 400 VALIDATION_FAILED, 409 EMAIL_ALREADY_EXISTS
   */
  @Public()
  @Throttle(STRICT)
  @Post('signup')
  signup(@Body() dto: SignupDto): Promise<PublicUser> {
    return this.auth.signup(dto);
  }

  /**
   * 이메일 인증 완료
   * 성공 204 (이미 쓴 링크라도 계정이 인증돼 있으면 204) / 실패: 400 INVALID_TOKEN
   */
  @Public()
  @Post('verify-email')
  @HttpCode(HttpStatus.NO_CONTENT)
  verifyEmail(@Body() dto: VerifySignupEmailDto): Promise<void> {
    return this.auth.verifyEmail(dto.token, dto.password);
  }

  /**
   * 인증 메일 재발송
   * 성공 204 (가입 여부와 관계없이 항상)
   */
  @Public()
  @Throttle(STRICT)
  @Post('verify-email/resend')
  @HttpCode(HttpStatus.NO_CONTENT)
  resendVerifyEmail(@Body() dto: EmailDto): Promise<void> {
    return this.auth.resendVerifyEmail(dto.email);
  }

  /**
   * 로그인
   * 성공 200: { data: { accessToken, user } } + Set-Cookie: refresh_token
   * 실패: 401 INVALID_CREDENTIALS, 403 EMAIL_NOT_VERIFIED,
   *       429 TOO_MANY_REQUESTS (IP별 분당 5회, 또는 이메일별 실패 횟수 제한 → details[0].retryAfterSeconds + Retry-After 헤더)
   */
  @Public()
  @Throttle(STRICT)
  @Post('login')
  @HttpCode(HttpStatus.OK) // POST는 기본 201인데, 로그인은 "생성"이 아니라서 200으로 맞춘다
  async login(
    @Body() dto: LoginDto,
    @Req() req: Request,
    // passthrough: true → res로 쿠키만 설정하고, 응답 바디는 평소처럼 return 값으로 보낸다
    //   (이게 없으면 res.json()을 직접 호출해야 하고 공통 응답 인터셉터도 건너뛰게 된다)
    @Res({ passthrough: true }) res: Response,
  ) {
    // 이메일별 실패 횟수 제한(login-attempt.service.ts)의 429에는 전역 오류 필터가 남은 시간을 Retry-After 헤더로도 붙인다.
    // IP별 제한(@Throttle)의 429는 throttler가 이미 Retry-After를 붙이므로, 두 429 모두 같은 헤더로 기다릴 시간을 알 수 있다.
    return this.respond(res, await this.auth.login(dto, clientInfo(req)));
  }

  /**
   * Access Token 재발급. Authorization 헤더 없이 refresh_token 쿠키만으로 동작한다.
   * 성공 200: { data: { accessToken, user } } + 새 refresh_token 쿠키
   * 실패: 401 UNAUTHORIZED → 프론트는 로그인 화면으로
   *       500 등 서버 오류 → 쿠키는 그대로 남으므로 잠시 뒤 다시 시도하면 된다
   */
  @Public() // Access Token이 이미 만료된 상태에서 부르는 API라서 전역 인증 가드를 건너뛴다
  @Post('refresh')
  @HttpCode(HttpStatus.OK)
  async refresh(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const token = this.cookies.readRefresh(req);
    if (!token)
      throw new AppException('UNAUTHORIZED', '로그인이 만료됐어요. 다시 로그인해 주세요.');
    try {
      return this.respond(res, await this.auth.refresh(token, clientInfo(req)));
    } catch (e) {
      // 토큰이 무효라고 판정된 경우(401 UNAUTHORIZED)에만 쿠키를 지운다. 그 쿠키는 다시 써도 소용없기 때문이다.
      // DB 일시 오류처럼 서버 쪽 문제로 실패했다면 토큰은 아직 유효하다(회전 트랜잭션이 롤백되어 폐기되지 않음).
      // 이때 쿠키를 지우면 정상 사용자가 로그아웃되므로 그대로 두고, 오류만 전역 필터로 넘긴다.
      if (isUnauthorized(e)) this.cookies.clearRefresh(res);
      throw e;
    }
  }

  /**
   * 로그아웃: 현재 기기의 세션만 종료한다. (refresh 쿠키의 세션과 Access Token의 세션. auth.service.ts logout 주석)
   * 성공 204 (항상). 쿠키도 항상 지운다.
   *
   * [로그인 확인(전역 인증 가드)을 건너뛰는 이유 (@Public)]
   *   가드를 거치면, 세션이 다른 곳에서 끊겼거나 Access Token이 만료된 탭의 로그아웃이 401로 끝난다. 그러면 쿠키를 지우지도,
   *   쿠키의 세션을 끝내지도 못해 이 브라우저는 로그인된 채로 남는다 (공용 PC에서 다음 사람이 그대로 들어감).
   *   그래서 가드 없이 받고, Authorization 헤더와 쿠키는 있으면 쓰는 "선택 값"으로 본다. 둘 다 없거나 무효여도 204다.
   *   끝낼 수 있는 것은 그 쿠키를 가진 세션과 그 Access Token의 세션뿐이라, 로그인 확인 없이 받아도 남의 세션을 끝낼 수 없다.
   * [쿠키를 먼저 지운다]
   *   세션 정리 중 서버 오류(500)가 나도 응답에 쿠키 삭제가 실린다 (전역 오류 필터는 이미 단 헤더를 지우지 않는다).
   *   그 세션은 서버에 남지만 이 브라우저에서는 더 쓸 수 없고, 세션 목록(DELETE /me/sessions/:id)에서 끊을 수 있다.
   * 요청 수 제한은 다른 API와 같은 기본값(app.module.ts)이다.
   */
  @Public()
  @ApiBearerAuth() // Swagger 문서에 자물쇠 표시 (보내면 그 Access Token의 세션도 끝낸다. 필수는 아님)
  @Post('logout')
  @HttpCode(HttpStatus.NO_CONTENT)
  async logout(@Req() req: Request, @Res({ passthrough: true }) res: Response): Promise<void> {
    const refreshToken = this.cookies.readRefresh(req);
    this.cookies.clearRefresh(res);
    await this.auth.logout({ refreshToken, accessToken: readBearer(req) });
  }

  /**
   * 비밀번호 찾기: 재설정 링크 메일 발송
   * 성공 204 (가입 여부와 관계없이 항상)
   */
  @Public()
  @Throttle(STRICT)
  @Post('password/forgot')
  @HttpCode(HttpStatus.NO_CONTENT)
  forgotPassword(@Body() dto: EmailDto): Promise<void> {
    return this.auth.forgotPassword(dto.email);
  }

  /**
   * 비밀번호 재설정. 성공하면 모든 기기에서 로그아웃된다.
   * 성공 204 / 실패: 400 INVALID_TOKEN (이미 쓴 링크는 "이미 사용한 링크" 안내 문구, auth.service.ts resetPassword)
   */
  @Public()
  @Post('password/reset')
  @HttpCode(HttpStatus.NO_CONTENT)
  resetPassword(@Body() dto: ResetPasswordDto): Promise<void> {
    return this.auth.resetPassword(dto);
  }

  /**
   * 이메일 주소 변경 확인. 새 주소로 간 메일 링크({APP_WEB_URL}/confirm-email-change?token=...)의 token을 받는다.
   * 로그인 없이 호출한다: 링크는 로그인하지 않은 기기(메일 앱 등)에서 열릴 수 있고, 토큰 자체가 새 주소 소유 증명이다.
   * 성공하면 모든 기기에서 로그아웃되고, 이전 주소로 변경 알림 메일이 간다. (auth.service.ts의 confirmEmailChange)
   * 성공 204 (이미 쓴 링크라도 로그인 이메일이 이미 그 주소면 204) / 실패: 400 INVALID_TOKEN, 409 EMAIL_ALREADY_EXISTS (그 사이 다른 계정이 그 주소로 가입함)
   */
  @Public()
  @Post('change-email/confirm')
  @HttpCode(HttpStatus.NO_CONTENT)
  confirmEmailChange(@Body() dto: ConfirmEmailChangeDto): Promise<void> {
    return this.auth.confirmEmailChange(dto.token);
  }

  /**
   * refresh 토큰은 쿠키로 굽고, 나머지만 응답 바디로 보낸다.
   * `{ refresh, ...body }`: AuthResult에서 refresh만 따로 꺼내고 나머지(accessToken, user)를 body에 모은다.
   */
  private respond(res: Response, { refresh, ...body }: AuthResult) {
    this.cookies.setRefresh(res, refresh);
    return body;
  }
}

/** 우리 서비스가 "인증 실패(401 UNAUTHORIZED)"로 판정해 던진 오류인지 */
function isUnauthorized(e: unknown): boolean {
  return e instanceof AppException && (e.getResponse() as ErrorBody).code === 'UNAUTHORIZED';
}
