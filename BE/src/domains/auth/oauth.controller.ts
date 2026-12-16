// 소셜 로그인(구글) API. (기능 명세 A-5)
//
// [프론트 기준 흐름]
//   1) "구글로 로그인" 버튼 → 브라우저를 GET /api/v1/auth/oauth/google 로 이동 (fetch가 아니라 페이지 이동)
//   2) 서버가 구글 로그인 페이지로 보냄 → 사용자 로그인·동의
//   3) 구글이 GET /api/v1/auth/oauth/google/callback 으로 돌려보냄 → 서버가 계정 처리 + refresh_token 쿠키
//   4) 서버가 브라우저를 프론트 {APP_WEB_URL}/oauth/callback 으로 보냄
//        성공(기존 계정): 쿼리 없음   실패: ?error=EMAIL_REQUIRED 등 (domains/auth/oauth.service.ts의 OAuthErrorCode)
//        처음 보는 구글 계정: ?mode=signup&provider=google → 아직 계정이 없다. 프론트가 약관 동의 화면을 보여 주고
//          POST /api/v1/auth/oauth/complete-signup { agreeTerms: true, agreePrivacy: true } 로 가입을 마친다
//          (응답은 로그인과 같음. 5)는 하지 않아도 된다. oauth.service.ts [가입 동의 단계])
//   5) 프론트 콜백 페이지는 POST /api/v1/auth/refresh 를 호출해 accessToken을 받는다 (쿠키는 이미 있음)
//
//   accessToken을 URL에 실어 보내지 않는 이유: URL은 브라우저 기록·서버 로그·Referer 헤더에 남는다.
//
// [state 쿠키]
//   1)에서 랜덤 값을 만들어 쿠키(oauth_state)와 제공자 요청 양쪽에 넣고, 3)에서 둘이 같은지 확인한다.
//   다르면 우리가 시작하지 않은 로그인(다른 사람이 만든 콜백 링크를 누르게 하는 요청)이므로 거부한다.
//
// [로그인 중 계정 연결도 같은 콜백으로 돌아온다]
//   구글 콘솔에 등록하는 리디렉션 주소는 하나라서, POST /me/providers/google로 시작한 연결도 이 콜백으로 온다.
//   state 쿠키에 연결 티켓이 있으면 연결 흐름이다 (oauth-state.ts). 이때는 로그인 세션을 만들지 않고(쿠키도 굽지 않음)
//   티켓의 사용자에게 구글 계정만 연결한 뒤 프론트로 보낸다.
//     성공: {APP_WEB_URL}/oauth/callback?mode=link&provider=google&linked=true
//     실패: {APP_WEB_URL}/oauth/callback?mode=link&provider=google&error=PROVIDER_ALREADY_LINKED 등
import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Logger,
  Param,
  Post,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ApiFoundResponse, ApiNotFoundResponse, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { Request, Response } from 'express';
import { Public } from '../../core/common/decorators/public.decorator';
import { randomToken } from '../../core/common/utils/crypto';
import { webUrl } from '../../core/common/utils/web-url';
import { Env } from '../../core/config/env.validation';
import { AppException } from '../../core/errors';
import { OAUTH_PROVIDERS, OAuthProviderName, OAuthProviderService } from './oauth-provider.service';
import { formatOAuthState, parseOAuthState } from './oauth-state';
import { OAuthErrorCode, OAuthLoginError, OAuthService } from './oauth.service';
import { AuthCookies, clientInfo } from './auth-cookies';
import { STRICT } from './auth.controller';
import { TermsConsentDto } from './auth.schema';

@ApiTags('auth')
@Controller('auth/oauth')
export class OAuthController {
  private readonly logger = new Logger(OAuthController.name);

  constructor(
    private readonly providers: OAuthProviderService,
    private readonly oauth: OAuthService,
    private readonly cookies: AuthCookies,
    private readonly config: ConfigService<Env, true>,
  ) {}

  /**
   * 소셜 로그인 시작 → 제공자 로그인 페이지로 302 이동. :provider = google
   * 실패: 404 NOT_FOUND (없는 제공자, 또는 .env에 키가 없어 꺼진 제공자)
   */
  // [Swagger 응답을 직접 적는 이유]
  //   이 핸들러는 @Res()로 직접 302 이동을 보내고 값을 돌려주지 않는다. 응답을 적지 않으면 Swagger는 GET의 기본값인
  //   200을 성공 응답으로 표시해, 문서만 보고 fetch로 호출해 JSON을 기다리게 된다. 실제 응답(302 + Location)을 적는다.
  @ApiFoundResponse({
    description:
      '제공자 로그인 페이지로 이동 (Location 헤더). oauth_state 쿠키(10분)를 함께 굽는다',
  })
  @ApiNotFoundResponse({ description: '없는 제공자, 또는 .env에 키가 없어 꺼진 제공자' })
  @Public()
  @Get(':provider')
  start(@Param('provider') provider: string, @Res() res: Response): void {
    const name = this.enabledProvider(provider);
    const state = randomToken(16);
    // 제공자 이름까지 같이 저장해서, 다른 제공자로 시작한 state를 이 콜백에 쓰지 못하게 한다 (제공자를 늘릴 때 대비)
    this.cookies.setOAuthState(res, formatOAuthState(name, state));
    res.redirect(this.providers.authorizeUrl(name, state));
  }

  /**
   * 제공자가 돌려보내는 주소. 직접 호출하지 않는다.
   * 결과는 항상 프론트 {APP_WEB_URL}/oauth/callback 으로의 302 이동이다 (성공·실패 모두).
   * state 쿠키에 연결 티켓이 있으면 로그인 대신 계정 연결로 처리한다 (파일 상단 주석)
   */
  // 성공·실패 모두 프론트로의 302 이동이다 (실패 이유는 Location의 ?error=). 위 start의 Swagger 주석과 같은 이유로 직접 적는다
  @ApiFoundResponse({
    description:
      '프론트 {APP_WEB_URL}/oauth/callback 으로 이동 (Location 헤더). 성공: 쿼리 없음, 처음 보는 구글 계정: ?mode=signup&provider=google (+ oauth_signup 쿠키), 실패: ?error=<코드>',
  })
  @ApiNotFoundResponse({ description: '없는 제공자, 또는 .env에 키가 없어 꺼진 제공자' })
  @Public()
  @Get(':provider/callback')
  async callback(
    @Param('provider') provider: string,
    @Query('code') code: string | undefined,
    @Query('state') state: string | undefined,
    @Query('error') providerError: string | undefined, // 사용자가 동의 화면에서 취소하면 제공자가 붙여 준다
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    const name = this.enabledProvider(provider);
    const expected = parseOAuthState(this.cookies.readOAuthState(req));
    this.cookies.clearOAuthState(res); // 성공·실패와 관계없이 1회용

    // 연결 흐름이면 프론트가 결과를 구분할 수 있게 mode=link&provider=... 를 같이 붙인다
    const linkMode: Record<string, string> = expected?.linkTicket
      ? { mode: 'link', provider: name }
      : {};
    const fail = (code: OAuthErrorCode) =>
      res.redirect(this.webCallback({ ...linkMode, error: code }));

    if (providerError) return fail('OAUTH_CANCELLED');
    if (!code || !state || expected?.provider !== name || expected.state !== state) {
      return fail('OAUTH_STATE_MISMATCH');
    }

    try {
      if (expected.linkTicket) {
        // 로그인 중 계정 연결: 티켓 확인 → 구글 사용자 정보 → 티켓의 사용자에게 연결 (세션·쿠키는 건드리지 않음)
        const owner = await this.oauth.verifyLinkTicket(expected.linkTicket, name, state);
        const profile = await this.providers.fetchProfile(name, code, state);
        await this.oauth.link(owner, profile);
        return res.redirect(this.webCallback({ ...linkMode, linked: 'true' }));
      }
      const profile = await this.providers.fetchProfile(name, code, state);
      const out = await this.oauth.login(profile, clientInfo(req));
      if ('pendingSignup' in out) {
        // 처음 보는 구글 계정 → 계정은 아직 없다. 대기 가입 토큰을 쿠키에 담고 프론트의 동의 화면으로 (oauth.service.ts [가입 동의 단계])
        this.cookies.setPendingSignup(res, out.pendingSignup);
        return res.redirect(this.webCallback({ mode: 'signup', provider: name }));
      }
      this.cookies.setRefresh(res, out.result.refresh);
      res.redirect(this.webCallback({}));
    } catch (e) {
      if (e instanceof OAuthLoginError) return fail(e.code);
      // 제공자 통신 실패나 예상 못한 오류. 원인은 로그에만 남기고 프론트에는 일반 코드만 보낸다
      this.logger.error(e instanceof Error ? e.stack : String(e));
      fail('OAUTH_FAILED');
    }
  }

  /**
   * 구글 가입 동의 단계의 마지막: 약관·개인정보 동의를 받고 계정을 만든 뒤 로그인시킨다.
   * 콜백이 구운 oauth_signup 쿠키(대기 가입 토큰)를 쓰므로 fetch에 credentials: 'include'가 필요하다.
   * 성공 200: { data: { accessToken, user } } + Set-Cookie: refresh_token (POST /auth/login과 같은 응답)
   * 실패: 400 VALIDATION_FAILED (동의 빠짐), 400 INVALID_TOKEN (쿠키 없음·10분 지남·위조 → 구글로 다시 시작),
   *       409 PROVIDER_ALREADY_LINKED (이미 가입을 마친 구글 계정), 409 EMAIL_ALREADY_EXISTS (그 사이 같은 이메일 계정이 생김)
   * 요청 수 제한은 가입과 같은 등급(STRICT)이다.
   */
  @Public()
  @Throttle(STRICT)
  @Post('complete-signup')
  @HttpCode(HttpStatus.OK) // 로그인 응답과 같은 모양이라 200으로 맞춘다 (POST /auth/login과 같은 이유)
  async completeSignup(
    // 동의 두 개는 DTO가 확인한다. 동의가 빠진 400에서는 여기까지 오지 않아 쿠키가 남으므로, 체크하고 다시 보내면 된다
    @Body() _dto: TermsConsentDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const token = this.cookies.readPendingSignup(req);
    // 성공·실패와 관계없이 1회용이다 (실패한 토큰은 다시 써도 같은 결과라 남겨 둘 이유가 없다)
    this.cookies.clearPendingSignup(res);
    const { refresh, ...body } = await this.oauth.completeSignup(token, clientInfo(req));
    this.cookies.setRefresh(res, refresh);
    return body;
  }

  /** URL의 제공자 이름이 올바르고 켜져 있으면 그대로 반환, 아니면 404 */
  private enabledProvider(provider: string): OAuthProviderName {
    const name = provider.toLowerCase() as OAuthProviderName;
    if (!OAUTH_PROVIDERS.includes(name) || !this.providers.isEnabled(name)) {
      throw new AppException('NOT_FOUND', '지원하지 않는 로그인 방식이에요.');
    }
    return name;
  }

  private webCallback(query: Record<string, string>): string {
    return webUrl(this.config.get('APP_WEB_URL', { infer: true }), '/oauth/callback', query);
  }
}
