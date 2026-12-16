// 내 정보(/me) API. 로그인한 본인의 정보만 다룬다. (기능 명세 A-7)
//
// 경로에 사용자 ID가 없는 이유: 항상 "토큰의 주인 = 나"이기 때문이다.
// /users/:id 처럼 ID를 받으면, ID를 바꿔 남의 정보를 요청하는 공격을 매번 막아야 한다.
//
// 컨트롤러 작성 규칙(요청 받기 → 서비스 호출 → 결과 반환)은 domains/auth/auth.controller.ts 상단 참고.
import { encodeDispositionName } from '../../core/common/utils/upload-file-name';
import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Logger,
  Param,
  Patch,
  Post,
  Put,
  Req,
  Res,
  UploadedFile,
  UseFilters,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiBody, ApiTags } from '@nestjs/swagger';
import { MultipartUpload } from '../../core/common/decorators/multipart-upload.decorator';
import { Throttle } from '@nestjs/throttler';
import { Request, Response } from 'express';
import { CurrentUser } from '../../core/common/decorators/current-user.decorator';
import { AuthUser } from '../../core/common/types/auth-user';
import { InvitationView } from '../invitations/invitation.model';
import { ClientProjectView } from '../projects/project.model';
import { RevokedSessions, SessionView } from './session.model';
import { LinkedProvider, MyProfile } from './user.model';
import { UserPreferences } from './preferences';
import {
  ChangeEmailDto,
  ChangePasswordDto,
  ProviderParamDto,
  SessionParamDto,
  SetPasswordDto,
  StartProviderLinkDto,
  UpdateMeDto,
  ProjectMuteDto,
  ProjectMuteParamDto,
  UpdatePreferencesDto,
  WithdrawDto,
} from './user.schema';
import { AcceptResult, InvitationService } from '../invitations/invitation.service';
import { ProjectService } from '../projects/project.service';
import { PasswordChangedFilter } from './password-changed.filter';
import { SessionService } from './session.service';
import { UserService } from './user.service';
import { AuthCookies, clientInfo } from '../auth/auth-cookies';
import { STRICT } from '../auth/auth.controller';
import { OAuthProviderName } from '../auth/oauth-provider.service';
import { OAuthService } from '../auth/oauth.service';
import { TrashedWorkspaceView, WorkspaceService } from '../workspaces/workspace.service';
import { DataExportService } from './data-export.service';
import { pipeToResponse } from '../../core/common/utils/stream-response';
import { Readable } from 'node:stream';

// @ApiBearerAuth()를 클래스에 붙이면 이 컨트롤러의 모든 API에 Swagger 자물쇠 표시가 붙는다.
// @Public()이 없으므로 전부 로그인 필수 (전역 JwtAuthGuard)
@ApiTags('me')
@ApiBearerAuth()
@Controller('me')
export class MeController {
  private readonly logger = new Logger(MeController.name);

  constructor(
    private readonly users: UserService,
    private readonly sessions: SessionService,
    private readonly oauth: OAuthService,
    private readonly invitations: InvitationService,
    private readonly projects: ProjectService,
    private readonly cookies: AuthCookies,
    private readonly workspaces: WorkspaceService,
    private readonly exports: DataExportService,
  ) {}

  // ---------- 휴지통·내보내기 ----------

  /** 내가 OWNER인 작업실 중 30일 안에 지운 것 (되살리기: POST /workspaces/:wid/restore) */
  @Get('trash/workspaces')
  listTrashedWorkspaces(@CurrentUser() user: AuthUser): Promise<TrashedWorkspaceView[]> {
    return this.workspaces.listTrash(user.id);
  }

  /**
   * 내 데이터 내보내기: JSON 파일 여러 개를 묶은 ZIP (안의 파일은 data-export.service.ts 상단 주석)
   * 성공 200 application/zip (첨부 파일로 내려받는다). 파일 본문은 넣지 않고 목록만 넣는다.
   * rate limit: STRICT (같은 IP에서 분당 5회). 기록을 모두 읽는 무거운 요청이라 되풀이해 부를 일이 없다
   * [응답을 직접 보내는 이유]  ZIP 스트림을 흘려보내야 해서 (공통 { data } 감싸기를 거치지 않는다, 파일 content API와 같다)
   */
  @Throttle(STRICT)
  @Get('export')
  async exportMyData(@CurrentUser() user: AuthUser, @Res() res: Response): Promise<void> {
    const zip = await this.exports.build(user.id);
    res.status(HttpStatus.OK);
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${zip.fileName}"; filename*=UTF-8''${encodeDispositionName(zip.fileName)}`,
    );
    // Content-Length는 없다: 기록을 나눠 읽으며 만들어 끝까지 가 봐야 크기를 안다 (chunked, data-export.service.ts [흘려보내는 방법])
    // 개인정보 묶음이라 브라우저·프록시 어디에도 저장해 두지 않는다
    res.setHeader('Cache-Control', 'private, no-store');
    pipeToResponse(res, Readable.from(zip.stream), (err) =>
      this.logger.error(`내 데이터 내보내기 전송 실패: ${err.message}`),
    );
  }

  /**
   * 내 정보 + 소속 워크스페이스·역할
   * 성공 200: { data: { id, email, name, emailVerified, phone, hasPassword, lastLoginAt, createdAt, workspaces: [...] } }
   */
  @Get()
  getMe(@CurrentUser() user: AuthUser): Promise<MyProfile> {
    return this.users.getMe(user.id);
  }

  /**
   * 이름·전화번호 수정. 보낸 필드만 바뀐다. 전화번호 삭제는 { "phone": null }
   * 성공 200: 수정된 내 정보 (GET /me와 같은 모양)
   * 실패: 400 VALIDATION_FAILED
   */
  @Patch()
  updateMe(@CurrentUser() user: AuthUser, @Body() dto: UpdateMeDto): Promise<MyProfile> {
    return this.users.updateMe(user.id, dto);
  }

  /**
   * 프로필 사진 올리기. multipart의 file 필드에 JPG·PNG·WebP (5MB까지)
   * 가운데를 정사각형으로 잘라 128×128로 줄여 저장한다 (workspace-icon.ts makeIcon). 응답의 avatar(data URL)를 바로 쓴다
   * 성공 201: 내 정보 (GET /me와 같은 모양) / 실패: 400 (file 없음), 413 FILE_TOO_LARGE, 415 UNSUPPORTED_FILE_TYPE
   */
  @MultipartUpload()
  @ApiBody({
    schema: {
      type: 'object',
      required: ['file'],
      properties: { file: { type: 'string', format: 'binary' } },
    },
  })
  @Post('avatar')
  @UseInterceptors(FileInterceptor('file'))
  setAvatar(
    @CurrentUser() user: AuthUser,
    @UploadedFile() file: Express.Multer.File | undefined,
  ): Promise<MyProfile> {
    return this.users.setAvatar(user.id, file);
  }

  /** 프로필 사진 지우기 (이름 첫 글자로 돌아간다). 성공 200: 내 정보 */
  @Delete('avatar')
  removeAvatar(@CurrentUser() user: AuthUser): Promise<MyProfile> {
    return this.users.setAvatar(user.id, null);
  }

  /**
   * 프로필 카드 배경 사진 올리기. multipart file (JPG·PNG·WebP, 5MB까지). 가운데를 잘라 960×320 WebP로 저장
   * 성공 201: 내 정보 (banner = data URL) / 실패: 400, 413 FILE_TOO_LARGE, 415 UNSUPPORTED_FILE_TYPE
   * 배경색은 PATCH /me { bannerColor }
   */
  @MultipartUpload()
  @ApiBody({
    schema: {
      type: 'object',
      required: ['file'],
      properties: { file: { type: 'string', format: 'binary' } },
    },
  })
  @Post('banner')
  @UseInterceptors(FileInterceptor('file'))
  setBanner(
    @CurrentUser() user: AuthUser,
    @UploadedFile() file: Express.Multer.File | undefined,
  ): Promise<MyProfile> {
    return this.users.setBanner(user.id, file);
  }

  /** 프로필 카드 배경 사진 지우기 (배경색 또는 기본색으로 돌아간다). 성공 200: 내 정보 */
  @Delete('banner')
  removeBanner(@CurrentUser() user: AuthUser): Promise<MyProfile> {
    return this.users.setBanner(user.id, null);
  }

  /**
   * 개인화 설정: 화면 모양·시간 표시·처음 화면, 이메일 알림 켜고 끄기 (값과 기본값은 preferences.ts)
   * 성공 200: { data: { theme, text, motion, underline, clock, weekStart, start, wing,
   *                     emailReviewRequests, emailDeliveryDecisions, emailDeliveryReminders, emailPlanReminders } }
   */
  @Get('preferences')
  getPreferences(@CurrentUser() user: AuthUser): Promise<UserPreferences> {
    return this.users.getPreferences(user.id);
  }

  /**
   * 개인화 설정 바꾸기. 보낸 키만 바뀐다. 예: { "theme": "dark", "emailDeliveryReminders": false }
   * 성공 200: 바뀐 뒤의 전체 설정 (GET /me/preferences와 같은 모양)
   * 실패: 400 VALIDATION_FAILED (모르는 키, 정해진 값이 아님, null)
   */
  @Patch('preferences')
  updatePreferences(
    @CurrentUser() user: AuthUser,
    @Body() dto: UpdatePreferencesDto,
  ): Promise<UserPreferences> {
    return this.users.updatePreferences(user.id, dto);
  }

  /**
   * 프로젝트 하나의 벨 알림 끄기·켜기 (프로젝트 설정 > 알림). { muted: true | false }
   * 성공 200: 바뀐 뒤의 전체 설정 (mutedProjects에 반영). 실패: 400 (형식, 너무 많음)
   */
  @Put('project-mutes/:pid')
  setProjectMute(
    @CurrentUser() user: AuthUser,
    @Param() { pid }: ProjectMuteParamDto,
    @Body() dto: ProjectMuteDto,
  ): Promise<UserPreferences> {
    return this.users.setProjectMute(user.id, pid, dto.muted);
  }

  /**
   * 비밀번호 변경. 다른 기기는 모두 로그아웃되고, 지금 기기에는 새 세션을 발급한다.
   * 성공 200: { data: { accessToken, user } } + 새 refresh_token 쿠키 → 프론트는 accessToken을 교체한다
   * 실패: 400 INVALID_PASSWORD (현재 비밀번호 틀림, 비밀번호 없는 소셜 계정), 401 UNAUTHORIZED (처리하는 사이 계정 정보가 바뀜),
   *       409 PASSWORD_ALREADY_CHANGED (같은 세션이 방금 바꿈 = 버튼 두 번 누름. 로그아웃시키지 말고 첫 응답의 토큰을 쓴다),
   *       429 TOO_MANY_REQUESTS
   *   409 PASSWORD_ALREADY_CHANGED는 PasswordChangedFilter가 401을 바꿔 만든다 (password-changed.filter.ts)
   *
   * 현재 비밀번호를 확인하는 API라서 로그인과 같은 횟수 제한을 둔다.
   *   IP별: 분당 5회 (STRICT, auth.controller.ts)
   *   계정별: 로그인 실패와 합쳐서 15분 안에 10번 틀리면 15분 동안 429 (user.service.ts의 changePassword)
   */
  @Throttle(STRICT)
  @UseFilters(PasswordChangedFilter)
  @Patch('password')
  async changePassword(
    @CurrentUser() user: AuthUser,
    @Body() dto: ChangePasswordDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const { refresh, ...body } = await this.users.changePassword(
      user.id,
      dto,
      clientInfo(req),
      user.sessionId,
    );
    this.cookies.setRefresh(res, refresh); // 쿠키 Path는 /api/v1/auth 지만, 굽는 응답은 어느 경로여도 된다
    return body;
  }

  /**
   * 비밀번호 설정: 비밀번호가 없는 소셜 전용 계정(GET /me의 hasPassword: false)에 비밀번호를 정한다.
   * 비밀번호 변경과 같이 다른 기기는 로그아웃되고, 지금 기기에는 새 세션을 발급한다.
   * 성공 200: { data: { accessToken, user } } + 새 refresh_token 쿠키
   * 실패: 400 VALIDATION_FAILED, 403 EMAIL_NOT_VERIFIED, 403 RECENT_LOGIN_REQUIRED (구글로 다시 로그인한 뒤 10분 안에),
   *       409 PASSWORD_ALREADY_SET (이미 있음 → PATCH /me/password),
   *       409 PASSWORD_ALREADY_CHANGED (같은 세션이 방금 설정함 = 버튼 두 번 누름, 비밀번호 변경과 같음), 429
   * 조건을 정한 이유는 user.service.ts의 setPassword 주석 참고.
   */
  @Throttle(STRICT)
  @UseFilters(PasswordChangedFilter)
  @Post('password')
  @HttpCode(HttpStatus.OK) // 새 토큰을 돌려주는 응답이라 비밀번호 변경(PATCH)과 같은 200
  async setPassword(
    @CurrentUser() user: AuthUser,
    @Body() dto: SetPasswordDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const { refresh, ...body } = await this.users.setPassword(user, dto, clientInfo(req));
    this.cookies.setRefresh(res, refresh);
    return body;
  }

  /**
   * 이메일 주소 변경 요청 → 새 주소로 확인 링크({APP_WEB_URL}/confirm-email-change?token=...) 발송.
   * 링크를 눌러 POST /auth/change-email/confirm 까지 해야 실제로 바뀐다. (바뀌면 모든 기기 로그아웃 + 이전 주소로 알림)
   * 성공 204
   * 실패: 400 VALIDATION_FAILED (형식, 지금과 같은 주소), 400 INVALID_PASSWORD (비밀번호 계정의 현재 비밀번호),
   *       403 EMAIL_NOT_VERIFIED, 403 RECENT_LOGIN_REQUIRED (비밀번호 없는 계정), 409 EMAIL_ALREADY_EXISTS, 429
   * 현재 비밀번호를 확인하는 API라서 비밀번호 변경과 같은 횟수 제한(STRICT + 계정별 실패 제한)을 둔다.
   */
  @Throttle(STRICT)
  @Post('email')
  @HttpCode(HttpStatus.NO_CONTENT)
  requestEmailChange(@CurrentUser() user: AuthUser, @Body() dto: ChangeEmailDto): Promise<void> {
    return this.users.requestEmailChange(user, dto);
  }

  // ---------- 로그인된 기기(세션) ----------

  /**
   * 로그인된 기기 목록. 지금 기기(current: true)가 맨 앞, 나머지는 최근 사용 순.
   * 성공 200: { data: [{ id, device, userAgent, ip, createdAt, lastUsedAt, current }] }
   */
  @Get('sessions')
  listSessions(@CurrentUser() user: AuthUser): Promise<SessionView[]> {
    return this.sessions.list(user.id, user.sessionId);
  }

  /**
   * 그 기기 로그아웃. 그 기기의 refresh 토큰과 Access Token이 바로 무효가 된다.
   * 지금 기기의 id를 보내면 지금 기기 로그아웃과 같다 (refresh 쿠키도 지운다).
   * 성공 204 / 실패: 400 VALIDATION_FAILED (id 형식), 404 NOT_FOUND (없거나 이미 끝난 세션)
   */
  @Delete('sessions/:id')
  @HttpCode(HttpStatus.NO_CONTENT)
  async revokeSession(
    @CurrentUser() user: AuthUser,
    @Param() params: SessionParamDto,
    @Res({ passthrough: true }) res: Response,
  ): Promise<void> {
    await this.sessions.revoke(user.id, params.id);
    if (params.id === user.sessionId) this.cookies.clearRefresh(res);
  }

  /**
   * 지금 기기를 뺀 나머지 기기 모두 로그아웃.
   * 성공 200: { data: { revoked: 2 } } (로그아웃시킨 기기 수)
   */
  @Delete('sessions')
  revokeOtherSessions(@CurrentUser() user: AuthUser): Promise<RevokedSessions> {
    return this.sessions.revokeOthers(user.id, user.sessionId);
  }

  // ---------- 소셜 계정 ----------

  /**
   * 연결된 소셜 계정 목록
   * 성공 200: { data: [{ provider: "google", email, connectedAt }] }
   */
  @Get('providers')
  listProviders(@CurrentUser() user: AuthUser): Promise<LinkedProvider[]> {
    return this.users.listProviders(user.id);
  }

  /**
   * 로그인 상태에서 소셜 계정 연결 시작. :provider = google
   * 응답의 url로 브라우저를 이동시킨다(페이지 이동). 구글 로그인·동의 후 프론트 /oauth/callback 으로 돌아온다:
   *   성공: ?mode=link&provider=google&linked=true    실패: ?mode=link&provider=google&error=<코드>
   * 요청과 함께 oauth_state 쿠키(연결 티켓 포함, 10분)를 굽는다. fetch에 credentials: 'include'가 필요하다.
   * 본문: { currentPassword } — 비밀번호가 있는 계정은 필수. 비밀번호가 없는 계정은 로그인한 지 10분 안의 세션이어야 한다.
   *       (이메일 변경과 같은 본인 확인. user.service.ts의 confirmOwner)
   * 성공 200: { data: { url } }
   * 실패: 400 VALIDATION_FAILED (잘못된 provider), 400 INVALID_PASSWORD (현재 비밀번호 없음·틀림),
   *       403 EMAIL_NOT_VERIFIED, 403 RECENT_LOGIN_REQUIRED (비밀번호 없는 계정), 404 NOT_FOUND (꺼진 제공자),
   *       409 PROVIDER_ALREADY_LINKED (이미 구글 계정이 연결됨 → 먼저 해제), 429
   * 현재 비밀번호를 확인하는 API라서 비밀번호 변경과 같은 횟수 제한(STRICT + 계정별 실패 제한)을 둔다.
   * 흐름과 티켓은 auth/oauth.service.ts의 startLink, auth/oauth-state.ts 참고.
   */
  @Throttle(STRICT)
  @Post('providers/:provider')
  @HttpCode(HttpStatus.OK) // 아무것도 만들지 않고 이동할 주소만 돌려준다
  async startProviderLink(
    @CurrentUser() user: AuthUser,
    @Param() params: ProviderParamDto,
    @Body() dto: StartProviderLinkDto,
    @Res({ passthrough: true }) res: Response,
  ): Promise<{ url: string }> {
    const provider = params.provider.toLowerCase() as OAuthProviderName;
    const { url, stateCookie } = await this.oauth.startLink(
      user.id,
      user.sessionId,
      provider,
      (current) => this.users.confirmOwner(user, current, dto.currentPassword),
    );
    this.cookies.setOAuthState(res, stateCookie);
    return { url };
  }

  /**
   * 소셜 계정 연결 해제. :provider = google
   * 성공 204 / 실패: 404 NOT_FOUND, 409 LAST_LOGIN_METHOD (비밀번호가 없으면 POST /me/password로 먼저 설정)
   */
  @Delete('providers/:provider')
  @HttpCode(HttpStatus.NO_CONTENT)
  unlinkProvider(@CurrentUser() user: AuthUser, @Param() params: ProviderParamDto): Promise<void> {
    return this.users.unlinkProvider(user.id, params.provider);
  }

  /**
   * 회원 탈퇴. 성공하면 모든 기기에서 로그아웃되고 같은 이메일로 다시 가입할 수 있다.
   * 본문: { currentPassword } — 비밀번호가 있는 계정은 필수. 비밀번호가 없는 계정은 로그인한 지 10분 안의 세션이어야 한다.
   *       (이메일 변경과 같은 본인 확인. user.service.ts의 confirmOwner)
   * 성공 204
   * 실패: 400 VALIDATION_FAILED, 400 INVALID_PASSWORD (현재 비밀번호 없음·틀림),
   *       403 RECENT_LOGIN_REQUIRED (비밀번호 없는 계정), 409 SOLE_WORKSPACE_OWNER (details: 워크스페이스 이름 목록), 429
   * 현재 비밀번호를 확인하는 API라서 비밀번호 변경과 같은 횟수 제한(STRICT + 계정별 실패 제한)을 둔다.
   */
  @Throttle(STRICT)
  @Delete()
  @HttpCode(HttpStatus.NO_CONTENT)
  withdraw(@CurrentUser() user: AuthUser, @Body() dto: WithdrawDto): Promise<void> {
    return this.users.withdraw(user, dto);
  }

  // ---------- 나에게 온 초대 ----------
  // 메일 링크 없이도, 로그인한 이메일로 온 초대를 목록에서 바로 수락·거절할 수 있다.
  // (메일 링크로 수락하는 길은 domains/invitations/invitations.controller.ts)

  /** 나에게 온 대기 중 초대 목록 (워크스페이스·광고주 초대 모두, 만료 제외) */
  @Get('invitations')
  listInvitations(@CurrentUser() user: AuthUser): Promise<InvitationView[]> {
    return this.invitations.listMine(user);
  }

  /**
   * 초대 수락. :iid = 목록의 id
   * 성공 200: { data: { workspaceId, projectId } } / 실패: 404 NOT_FOUND (남의 초대·이미 처리됨)
   */
  @Post('invitations/:iid/accept')
  @HttpCode(HttpStatus.OK)
  acceptInvitation(
    @CurrentUser() user: AuthUser,
    @Param('iid') iid: string,
  ): Promise<AcceptResult> {
    return this.invitations.acceptById(user, iid);
  }

  /** 초대 거절  성공 204 / 실패: 404 NOT_FOUND */
  @Post('invitations/:iid/decline')
  @HttpCode(HttpStatus.NO_CONTENT)
  declineInvitation(@CurrentUser() user: AuthUser, @Param('iid') iid: string): Promise<void> {
    return this.invitations.declineById(user, iid);
  }

  // ---------- 홈 ----------

  /**
   * 홈 첫 화면용 프로젝트 모아 보기 (#13). 작업실마다 목록을 따로 받던 것을 한 번에.
   * 성공 200: { data: { teams: [{ workspaceId, projects: [프로젝트 요약], cut }], clients: [광고주로 참여한 프로젝트] } }
   *   teams: 내가 속한 작업실 순서 (먼저 들어간 순). projects는 보관 안 된 것, 마감 가까운 순 (MEMBER는 담당한 것만)
   *   cut: 그 작업실 프로젝트가 1,000개를 넘어 잘림
   */
  @Get('home')
  home(@CurrentUser() user: AuthUser) {
    return this.projects.home(user.id);
  }

  // ---------- 광고주로 참여한 프로젝트 ----------

  /**
   * 내가 광고주(CLIENT)로 참여한 프로젝트 목록 (최근 참여 순)
   * 광고주는 워크스페이스 멤버가 아니라서 /workspaces/:wid/projects를 쓸 수 없으므로 이 API로 찾는다.
   */
  @Get('client-projects')
  listClientProjects(@CurrentUser() user: AuthUser): Promise<ClientProjectView[]> {
    return this.projects.listClientProjects(user.id);
  }
}
