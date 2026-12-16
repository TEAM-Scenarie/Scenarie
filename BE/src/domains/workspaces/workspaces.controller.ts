// 워크스페이스(제작자 팀)·멤버·초대 관리 API. (기능 명세 B-1 ~ B-5)
//
// :wid = workspaces.public_id, :uid = users.public_id, :iid = invitations.public_id
// 권한 확인은 서비스에서 한다 (domains/workspaces/access.service.ts). 각 API 주석의 [권한]은 최소 역할이다.
//   멤버가 아니면 404, 멤버지만 역할이 부족하면 403
//
// 컨트롤러 작성 규칙(요청 받기 → 서비스 호출 → 결과 반환)은 domains/auth/auth.controller.ts 상단 참고.
import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Put,
  Query,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBody } from '@nestjs/swagger';
import { MultipartUpload } from '../../core/common/decorators/multipart-upload.decorator';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { CurrentUser } from '../../core/common/decorators/current-user.decorator';
import { Paginated } from '../../core/common/response.interceptor';
import { AuthUser } from '../../core/common/types/auth-user';
import { BULK_INVITE_THROTTLE, INVITE_THROTTLE } from '../invitations/invitation-rules';
import { BulkInviteResult, InvitationView } from '../invitations/invitation.model';
import { ListInvitationsQuery } from '../invitations/invitation.schema';
import {
  BanView,
  InviteLinkView,
  MemberView,
  TeamRoleView,
  TransferOwnershipResult,
  WorkspaceView,
} from './workspace.model';
import { UpdateWorkspaceNicknameDto } from '../users/user.schema';
import {
  BanMemberDto,
  CreateInviteLinkDto,
  WorkspaceNotifyDto,
  BulkWorkspaceInvitationDto,
  CreateWorkspaceDto,
  CreateTeamRoleDto,
  CreateWorkspaceInvitationDto,
  SetMemberTeamRolesDto,
  TransferOwnershipDto,
  UpdateMemberRoleDto,
  UpdateTeamRoleDto,
  UpdateWorkspaceDto,
} from './workspace.schema';
import { InvitationService } from '../invitations/invitation.service';
import { TeamRoleService } from './team-role.service';
import { InviteLinkService } from './invite-link.service';
import { WorkspaceNotifyLevel } from '../users/preferences';
import { WorkspaceService } from './workspace.service';

@ApiTags('workspaces')
@ApiBearerAuth()
@Controller('workspaces')
export class WorkspacesController {
  constructor(
    private readonly workspaces: WorkspaceService,
    private readonly invitations: InvitationService,
    private readonly teamRoles: TeamRoleService,
    private readonly inviteLinks: InviteLinkService,
  ) {}

  // ---------- 워크스페이스 ----------

  /**
   * 워크스페이스 생성. 만든 사람이 OWNER [권한] 로그인
   * 성공 201: { data: { id, name, businessType, myRole: "OWNER", memberCount: 1, createdAt } }
   */
  @Post()
  create(@CurrentUser() user: AuthUser, @Body() dto: CreateWorkspaceDto): Promise<WorkspaceView> {
    return this.workspaces.create(user.id, dto);
  }

  /** 내 워크스페이스 목록 [권한] 로그인 */
  @Get()
  listMine(@CurrentUser() user: AuthUser): Promise<WorkspaceView[]> {
    return this.workspaces.listMine(user.id);
  }

  /** 워크스페이스 상세 [권한] MEMBER */
  @Get(':wid')
  get(@CurrentUser() user: AuthUser, @Param('wid') wid: string): Promise<WorkspaceView> {
    return this.workspaces.get(user.id, wid);
  }

  /**
   * 작업실 아이콘 올리기 [권한] MANAGER. multipart의 file 필드에 JPG·PNG·WebP (5MB까지)
   * 가운데를 정사각형으로 잘라 128×128로 줄여 저장한다 (workspace-icon.ts). 응답의 icon(data URL)을 바로 쓴다
   * 성공 200: 작업실 정보 / 실패: 400 (file 없음), 413 FILE_TOO_LARGE, 415 UNSUPPORTED_FILE_TYPE, 403·404
   */
  @MultipartUpload()
  @ApiBody({
    schema: {
      type: 'object',
      required: ['file'],
      properties: { file: { type: 'string', format: 'binary' } },
    },
  })
  @Post(':wid/icon')
  @UseInterceptors(FileInterceptor('file'))
  setIcon(
    @CurrentUser() user: AuthUser,
    @Param('wid') wid: string,
    @UploadedFile() file: Express.Multer.File | undefined,
  ): Promise<WorkspaceView> {
    return this.workspaces.setIcon(user.id, wid, file);
  }

  /** 작업실 아이콘 지우기 (이름 첫 글자로 돌아간다) [권한] MANAGER. 성공 200: 작업실 정보 */
  @Delete(':wid/icon')
  removeIcon(@CurrentUser() user: AuthUser, @Param('wid') wid: string): Promise<WorkspaceView> {
    return this.workspaces.setIcon(user.id, wid, null);
  }

  /** 이 작업실의 내 알림 단계 [권한] MEMBER. 성공 200: { level: "ALL" | "MENTIONS" | "MUTE" } */
  @Get(':wid/notification-setting')
  getNotifySetting(
    @CurrentUser() user: AuthUser,
    @Param('wid') wid: string,
  ): Promise<{ level: WorkspaceNotifyLevel }> {
    return this.workspaces.getNotifySetting(user.id, wid);
  }

  /**
   * 알림 단계 바꾸기 [권한] MEMBER. 요청: { level: "ALL" | "MENTIONS" | "MUTE" }
   * MUTE = 이 작업실 벨 알림 없음, MENTIONS = 나를 가리키는 알림만(내 역할 변경·담당 배정/해제·나에게 온 초대)
   * 성공 200: { level } / 실패: 400 VALIDATION_FAILED
   */
  @Put(':wid/notification-setting')
  setNotifySetting(
    @CurrentUser() user: AuthUser,
    @Param('wid') wid: string,
    @Body() dto: WorkspaceNotifyDto,
  ): Promise<{ level: WorkspaceNotifyLevel }> {
    return this.workspaces.setNotifySetting(user.id, wid, dto.level);
  }

  /** 이름·업종 수정. 보낸 필드만 바뀐다 [권한] OWNER */
  @Patch(':wid')
  update(
    @CurrentUser() user: AuthUser,
    @Param('wid') wid: string,
    @Body() dto: UpdateWorkspaceDto,
  ): Promise<WorkspaceView> {
    return this.workspaces.update(user.id, wid, dto);
  }

  /** 워크스페이스 삭제 (소프트). 대기 중 초대도 취소됨 [권한] OWNER  성공 204 */
  @Delete(':wid')
  @HttpCode(HttpStatus.NO_CONTENT)
  remove(@CurrentUser() user: AuthUser, @Param('wid') wid: string): Promise<void> {
    return this.workspaces.remove(user.id, wid);
  }

  /**
   * 지운 워크스페이스 되살리기 (지운 지 30일 안) [권한] OWNER
   * 성공 200: 워크스페이스 정보 / 실패: 403, 404 (없음·30일 지남)
   * 지울 때 취소된 대기 중 초대·결제 전 주문은 돌아오지 않는다
   */
  @Post(':wid/restore')
  @HttpCode(HttpStatus.OK)
  restore(@CurrentUser() user: AuthUser, @Param('wid') wid: string): Promise<WorkspaceView> {
    return this.workspaces.restore(user.id, wid);
  }

  // ---------- 멤버 ----------

  /** 멤버 목록 (역할 높은 순) [권한] MEMBER */
  @Get(':wid/members')
  listMembers(@CurrentUser() user: AuthUser, @Param('wid') wid: string): Promise<MemberView[]> {
    return this.workspaces.listMembers(user.id, wid);
  }

  /**
   * 이 작업실에서 쓸 내 별명 [권한] 멤버 누구나 (자기 것만). 예: { "nickname": "촬영팀 지호" }, 지우기는 null
   * 이 작업실의 팀원 목록·기록에서 계정 별명·이름 대신 보인다 (users/profile.ts)
   * 성공 200: 바뀐 내 멤버 정보 (팀원 목록 한 칸과 같은 모양) / 실패: 400 VALIDATION_FAILED, 404 NOT_FOUND
   * 경로가 :wid/members/:uid가 아닌 이유: 그 경로는 역할 변경(OWNER 전용)이고 'me'가 :uid로 읽힌다
   */
  @Patch(':wid/me')
  updateMyNickname(
    @CurrentUser() user: AuthUser,
    @Param('wid') wid: string,
    @Body() dto: UpdateWorkspaceNicknameDto,
  ): Promise<MemberView> {
    return this.workspaces.updateMyNickname(user.id, wid, dto.nickname);
  }

  /**
   * 멤버 역할 변경 [권한] OWNER
   * OWNER 넘기기는 POST :wid/transfer-ownership 을 쓴다 (승격과 내 강등을 한 번에 처리)
   * MEMBER로 내리면 그 사람이 보낸 대기 중 초대가 함께 취소된다.
   * 실패: 404 NOT_FOUND, 409 LAST_OWNER (마지막 OWNER 강등)
   */
  @Patch(':wid/members/:uid')
  changeMemberRole(
    @CurrentUser() user: AuthUser,
    @Param('wid') wid: string,
    @Param('uid') uid: string,
    @Body() dto: UpdateMemberRoleDto,
  ): Promise<MemberView> {
    return this.workspaces.changeMemberRole(user.id, wid, uid, dto.role);
  }

  /**
   * 멤버 제거, 또는 :uid에 내 ID를 넣으면 나가기 [권한] MANAGER (나가기는 MEMBER)
   * MANAGER는 MEMBER만, OWNER는 누구든 제거할 수 있다.
   * 나간 사람이 보낸 대기 중 초대(워크스페이스·광고주)는 함께 취소된다.
   * 성공 204 / 실패: 403 FORBIDDEN, 404 NOT_FOUND, 409 LAST_OWNER
   */
  @Delete(':wid/members/:uid')
  @HttpCode(HttpStatus.NO_CONTENT)
  removeMember(
    @CurrentUser() user: AuthUser,
    @Param('wid') wid: string,
    @Param('uid') uid: string,
  ): Promise<void> {
    return this.workspaces.removeMember(user.id, wid, uid);
  }

  /**
   * 작업실에서 나가기 (DELETE :wid/members/:내 uid 와 같다. 화면이 내 uid를 몰라도 되게) [권한] MEMBER
   * 성공 204 / 실패: 409 LAST_OWNER (마지막 OWNER는 먼저 OWNER를 넘긴다)
   */
  @Post(':wid/leave')
  @HttpCode(HttpStatus.NO_CONTENT)
  leave(@CurrentUser() user: AuthUser, @Param('wid') wid: string): Promise<void> {
    return this.workspaces.removeMember(user.id, wid, user.publicId);
  }

  // ---------- 차단 (workspace.service.ts [차단]) ----------

  /**
   * 멤버 차단 = 내보내기 + 다시 못 들어오게 [권한] MANAGER (MANAGER는 MEMBER만, OWNER는 누구든). 요청: { userId, reason? }
   * 성공 204 / 실패: 400 (나를 차단), 403 FORBIDDEN, 404 NOT_FOUND (멤버 아님), 409 LAST_OWNER
   */
  @Post(':wid/bans')
  @HttpCode(HttpStatus.NO_CONTENT)
  ban(
    @CurrentUser() user: AuthUser,
    @Param('wid') wid: string,
    @Body() dto: BanMemberDto,
  ): Promise<void> {
    return this.workspaces.ban(user.id, wid, dto.userId, dto.reason || null);
  }

  /** 차단 목록 (최근 순) [권한] MANAGER. 성공 200: [{ user: { id, name }, reason, bannedBy: { id, name }, createdAt }] */
  @Get(':wid/bans')
  listBans(@CurrentUser() user: AuthUser, @Param('wid') wid: string): Promise<BanView[]> {
    return this.workspaces.listBans(user.id, wid);
  }

  /** 차단 풀기 [권한] MANAGER. 성공 204 / 실패: 404 (차단돼 있지 않음) */
  @Delete(':wid/bans/:uid')
  @HttpCode(HttpStatus.NO_CONTENT)
  unban(
    @CurrentUser() user: AuthUser,
    @Param('wid') wid: string,
    @Param('uid') uid: string,
  ): Promise<void> {
    return this.workspaces.unban(user.id, wid, uid);
  }

  // ---------- 초대 링크 (invite-link.service.ts) ----------

  /**
   * 초대 링크 만들기 [권한] MANAGER. 요청: { expiresAt?: ISO 시각 | null, maxUses?: 1~1000 | null } (생략 = 제한 없음)
   * 링크로 들어온 사람은 늘 MEMBER. 성공 201: 링크 / 실패: 400 VALIDATION_FAILED (지난 시각, 50개 넘음)
   */
  @Post(':wid/invite-links')
  createInviteLink(
    @CurrentUser() user: AuthUser,
    @Param('wid') wid: string,
    @Body() dto: CreateInviteLinkDto,
  ): Promise<InviteLinkView> {
    return this.inviteLinks.create(user.id, wid, dto);
  }

  /** 초대 링크 목록 (취소·만료 포함, 최근 순) [권한] MANAGER */
  @Get(':wid/invite-links')
  listInviteLinks(
    @CurrentUser() user: AuthUser,
    @Param('wid') wid: string,
  ): Promise<InviteLinkView[]> {
    return this.inviteLinks.list(user.id, wid);
  }

  /** 초대 링크 취소 [권한] MANAGER. 성공 204 / 실패: 404 */
  @Delete(':wid/invite-links/:lid')
  @HttpCode(HttpStatus.NO_CONTENT)
  revokeInviteLink(
    @CurrentUser() user: AuthUser,
    @Param('wid') wid: string,
    @Param('lid') lid: string,
  ): Promise<void> {
    return this.inviteLinks.revoke(user.id, wid, lid);
  }

  /**
   * OWNER 넘기기. 대상 멤버를 OWNER로 올리고 내 역할을 낮추거나 나간다 (한 트랜잭션) [권한] OWNER
   * 요청: { userId, myNextRole?: "MANAGER"(기본) | "MEMBER" | "LEAVE" }
   * 성공 200: { data: { owner: 멤버, me: 멤버 | null(나감) } }
   * 실패: 400 VALIDATION_FAILED (나에게 넘김), 403 FORBIDDEN, 404 NOT_FOUND (멤버 아님)
   */
  @Post(':wid/transfer-ownership')
  @HttpCode(HttpStatus.OK)
  transferOwnership(
    @CurrentUser() user: AuthUser,
    @Param('wid') wid: string,
    @Body() dto: TransferOwnershipDto,
  ): Promise<TransferOwnershipResult> {
    return this.workspaces.transferOwnership(user, wid, dto);
  }

  // ---------- 팀 역할 (꾸밈용 표시, 권한과 관계없음. team-role.service.ts) ----------

  /** 팀 역할 목록 (순서대로) [권한] MEMBER. 성공 200: [{ id, name, color, position, memberCount }] */
  @Get(':wid/team-roles')
  listTeamRoles(@CurrentUser() user: AuthUser, @Param('wid') wid: string): Promise<TeamRoleView[]> {
    return this.teamRoles.list(user.id, wid);
  }

  /**
   * 팀 역할 만들기 (맨 뒤에 붙음) [권한] MANAGER. 요청: { name: 1~20자, color: 팔레트 중 하나 }
   * 성공 201: 역할 / 실패: 400 VALIDATION_FAILED, 409 TEAM_ROLE_NAME_TAKEN, 409 TEAM_ROLE_LIMIT_EXCEEDED (30개)
   */
  @Post(':wid/team-roles')
  createTeamRole(
    @CurrentUser() user: AuthUser,
    @Param('wid') wid: string,
    @Body() dto: CreateTeamRoleDto,
  ): Promise<TeamRoleView> {
    return this.teamRoles.create(user.id, wid, dto);
  }

  /**
   * 팀 역할 이름·색·순서 바꾸기. 보낸 필드만 바뀐다 [권한] MANAGER. 요청: { name?, color?, position? }
   * 성공 200: 역할 / 실패: 404 NOT_FOUND, 409 TEAM_ROLE_NAME_TAKEN
   */
  @Patch(':wid/team-roles/:rid')
  updateTeamRole(
    @CurrentUser() user: AuthUser,
    @Param('wid') wid: string,
    @Param('rid') rid: string,
    @Body() dto: UpdateTeamRoleDto,
  ): Promise<TeamRoleView> {
    return this.teamRoles.update(user.id, wid, rid, dto);
  }

  /** 팀 역할 지우기. 받은 팀원들에게서도 빠진다 [권한] MANAGER. 성공 204 / 실패: 404 NOT_FOUND */
  @Delete(':wid/team-roles/:rid')
  @HttpCode(HttpStatus.NO_CONTENT)
  removeTeamRole(
    @CurrentUser() user: AuthUser,
    @Param('wid') wid: string,
    @Param('rid') rid: string,
  ): Promise<void> {
    return this.teamRoles.remove(user.id, wid, rid);
  }

  /**
   * 팀원의 팀 역할을 이 목록으로 통째로 바꾼다 ([]면 모두 뺌) [권한] MANAGER. 요청: { roleIds: [역할 id] }
   * 성공 200: 바뀐 멤버 정보 / 실패: 404 NOT_FOUND (멤버 아님, 이 작업실의 역할이 아닌 id)
   */
  @Put(':wid/members/:uid/team-roles')
  setMemberTeamRoles(
    @CurrentUser() user: AuthUser,
    @Param('wid') wid: string,
    @Param('uid') uid: string,
    @Body() dto: SetMemberTeamRolesDto,
  ): Promise<MemberView> {
    return this.teamRoles.setMemberRoles(user.id, wid, uid, dto.roleIds);
  }

  // ---------- 초대 ----------

  /**
   * 멤버 초대 메일 발송 (7일 유효). 같은 이메일로 다시 보내면 이전 초대는 취소된다 [권한] MANAGER
   * 같은 이메일로는 INVITATION_RESEND_INTERVAL_SECONDS(기본 60초)가 지나야 다시 보낼 수 있다.
   * 요청 한 번이 메일 발송이라 IP당 분당 60회로 좁히고, 하루 발송 상한도 있다 (invitation-rules.ts)
   * body: { email, role } 또는 { uid, role } (email·uid 정확히 하나). UID 초대는 응답에 이메일 대신 invitee가 들어간다
   * 성공 201: 초대 정보 / 실패: 400 VALIDATION_FAILED (email·uid 둘 다·둘 다 없음), 404 USER_NOT_FOUND (UID),
   *           409 ALREADY_MEMBER (이미 멤버·이 워크스페이스 프로젝트의 광고주),
   *           429 TOO_MANY_REQUESTS (details[0].retryAfterSeconds)
   */
  @Post(':wid/invitations')
  @Throttle(INVITE_THROTTLE)
  invite(
    @CurrentUser() user: AuthUser,
    @Param('wid') wid: string,
    @Body() dto: CreateWorkspaceInvitationDto,
  ): Promise<InvitationView> {
    return this.invitations.inviteToWorkspace(user.id, wid, dto);
  }

  /**
   * 여러 이메일 일괄 초대 (최대 20개) [권한] MANAGER
   * 요청: { emails: [...], role: "MANAGER" | "MEMBER" }
   * 성공 200: { data: { results: [{ input, email, result, invitation, retryAfterSeconds? }], counts } }
   *   result: INVITED | MAIL_FAILED | ALREADY_MEMBER | INVALID_EMAIL | DUPLICATE | RATE_LIMITED
   *   201이 아니라 200인 이유: 건별로 성공·실패가 섞이고, 하나도 만들어지지 않을 수도 있어서
   * 실패(요청 전체): 400 VALIDATION_FAILED (배열이 아님·0개·21개 이상), 403, 404
   * 요청 하나에 메일이 최대 20통이라 IP당 분당 20회로 좁힌다 (invitation-rules.ts)
   */
  @Post(':wid/invitations/bulk')
  @Throttle(BULK_INVITE_THROTTLE)
  @HttpCode(HttpStatus.OK)
  inviteBulk(
    @CurrentUser() user: AuthUser,
    @Param('wid') wid: string,
    @Body() dto: BulkWorkspaceInvitationDto,
  ): Promise<BulkInviteResult> {
    return this.invitations.inviteToWorkspaceBulk(user.id, wid, dto);
  }

  /**
   * 초대 목록 (?status=&page=&size=) [권한] MANAGER
   * status: PENDING(기본, 만료 전 대기 중) | ACCEPTED | DECLINED | EXPIRED | REVOKED
   * 성공 200: { data: [초대], meta: { page, size, total } }
   */
  @Get(':wid/invitations')
  listInvitations(
    @CurrentUser() user: AuthUser,
    @Param('wid') wid: string,
    @Query() query: ListInvitationsQuery,
  ): Promise<Paginated<InvitationView>> {
    return this.invitations.listForWorkspace(user.id, wid, query);
  }

  /** 초대 취소 (워크스페이스 초대만. 광고주 초대 ID는 404) [권한] MANAGER  성공 204 / 실패: 404 NOT_FOUND */
  @Delete(':wid/invitations/:iid')
  @HttpCode(HttpStatus.NO_CONTENT)
  revokeInvitation(
    @CurrentUser() user: AuthUser,
    @Param('wid') wid: string,
    @Param('iid') iid: string,
  ): Promise<void> {
    return this.invitations.revoke(user.id, wid, iid);
  }
}
