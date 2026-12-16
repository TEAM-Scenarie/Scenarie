// 관리자 로그인 API. 흐름과 규칙은 admin-auth.service.ts 상단, 가드 순서는 admin-auth.guard.ts 상단.
//
//   GET   /api/auth/bootstrap                 { needed, tokenConfigured }  관리자가 0명이면 needed = true (로그인 화면이 '첫 관리자 만들기'를 보인다)
//   POST  /api/auth/bootstrap  { token, username, email?, name, password }  첫 OWNER 만들기 → 로그인된 상태 (다음은 2단계 인증 등록)
//   POST  /api/auth/login      { username, password }  → { needTotp: true, challenge } | { needTotp: false, admin }
//   POST  /api/auth/totp       { challenge, code }  → { admin } + 쿠키
//   GET   /api/auth/me                         내 정보 (로그인 안 됐으면 401)
//   PATCH /api/auth/me         { username?, email? }  내 아이디·연락용 이메일 바꾸기 (email null = 지우기)
//   GET   /api/auth/totp/setup                 { secret, uri }  2단계 인증 등록 (아직 켜지 않은 계정만)
//   POST  /api/auth/totp/enable { code }       첫 코드 확인 → 2단계 인증 켜짐
//   POST  /api/auth/password   { currentPassword, newPassword }  내 비밀번호 바꾸기 (다른 기기 세션은 끊는다)
//   POST  /api/auth/logout
//
// [쿠키 scn_admin]  HttpOnly(스크립트로 못 읽음) · SameSite=Strict(다른 사이트에서 시작한 요청에는 안 실림) · Path=/ ·
//   Secure는 https로 들어온 요청에만: 관리자 서버는 보통 http://127.0.0.1·ZeroTier 주소로 열려 Secure를 늘 켜면 쿠키가 저장되지 않는다.
//   수명은 세션과 같은 12시간 (1시간 유휴는 서버가 본다)
import { Body, Controller, Get, HttpCode, Patch, Post, Req, Res } from '@nestjs/common';
import { CookieOptions, Request, Response } from 'express';
import { Actor } from './admin-auth.guard';
import {
  AdminBootstrapDto,
  AdminChangePasswordDto,
  AdminLoginDto,
  AdminProfileDto,
  AdminTotpDto,
  AdminTotpEnableDto,
} from './admin-auth.schema';
import {
  AdminActor,
  AdminAuthService,
  ClientInfo,
  IssuedSession,
  meView,
} from './admin-auth.service';
import { ADMIN_COOKIE, ADMIN_ROLES, AdminPublic, AllowPending, Roles } from './admin-policy';

const client = (req: Request): ClientInfo => ({
  ip: req.ip ?? null,
  userAgent: req.headers['user-agent'],
});
const cookieBase = (req: Request): CookieOptions => ({
  httpOnly: true,
  sameSite: 'strict',
  path: '/',
  // 운영(production)에서는 늘 https 전용: 관리자 화면은 서버의 Caddy(https, tls internal)를 거쳐 열고
  // 관리자 서버 자체는 127.0.0.1의 http라 req.secure만 보면 secure가 꺼진 채 나간다. 로컬 개발·테스트(http)만 req.secure를 따른다
  secure: process.env.NODE_ENV === 'production' || req.secure,
});

@Controller('api/auth')
@Roles(...ADMIN_ROLES)
export class AdminAuthController {
  constructor(private readonly auth: AdminAuthService) {}

  private signIn(req: Request, res: Response, s: IssuedSession) {
    res.cookie(ADMIN_COOKIE, s.token, { ...cookieBase(req), expires: s.expiresAt });
    return { admin: s.admin };
  }

  @AdminPublic()
  @Get('bootstrap')
  bootstrapState() {
    return this.auth.bootstrapState();
  }

  @AdminPublic()
  @Post('bootstrap')
  @HttpCode(200)
  async bootstrap(
    @Body() dto: AdminBootstrapDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.signIn(req, res, await this.auth.bootstrap(dto, client(req)));
  }

  @AdminPublic()
  @Post('login')
  @HttpCode(200)
  async login(
    @Body() dto: AdminLoginDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const r = await this.auth.login(dto.username, dto.password, client(req));
    if (r.needTotp) return r;
    return { needTotp: false, ...this.signIn(req, res, r.session) };
  }

  @AdminPublic()
  @Post('totp')
  @HttpCode(200)
  async totp(
    @Body() dto: AdminTotpDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.signIn(req, res, await this.auth.loginTotp(dto.challenge, dto.code, client(req)));
  }

  @AllowPending()
  @Get('me')
  me(@Actor() actor: AdminActor) {
    return meView(actor);
  }

  @Patch('me')
  updateMe(@Actor() actor: AdminActor, @Body() dto: AdminProfileDto) {
    return this.auth.updateProfile(actor, dto);
  }

  @AllowPending()
  @Get('totp/setup')
  totpSetup(@Actor() actor: AdminActor) {
    return this.auth.totpSetup(actor);
  }

  @AllowPending()
  @Post('totp/enable')
  @HttpCode(200)
  totpEnable(@Actor() actor: AdminActor, @Body() dto: AdminTotpEnableDto) {
    return this.auth.totpEnable(actor, dto.code);
  }

  @AllowPending()
  @Post('password')
  @HttpCode(200)
  password(@Actor() actor: AdminActor, @Body() dto: AdminChangePasswordDto) {
    return this.auth.changePassword(actor, dto.currentPassword, dto.newPassword);
  }

  @AllowPending()
  @Post('logout')
  @HttpCode(200)
  async logout(
    @Actor() actor: AdminActor,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    await this.auth.logout(actor);
    res.clearCookie(ADMIN_COOKIE, cookieBase(req));
    return { ok: true };
  }
}
