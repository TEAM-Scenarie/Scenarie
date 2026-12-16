// 프로젝트(제작 건)·참여자·광고주 초대 API. (기능 명세 C-1 ~ C-4, C-6, C-7)
//
// [경로가 두 갈래인 이유]
//   생성·목록은 "어느 워크스페이스의" 프로젝트인지가 필요해서 /workspaces/:wid/projects
//   그 외는 프로젝트 ID만으로 충분해서 /projects/:pid  (광고주는 워크스페이스를 모르므로 이 경로로만 접근)
//   그래서 @Controller()의 경로를 비워두고 메서드마다 전체 경로를 적는다.
//
// :wid = workspaces.public_id, :pid = projects.public_id, :uid = users.public_id
// [권한] 표기 (domains/workspaces/access.service.ts)
//   참여자 = 워크스페이스 MANAGER 이상 또는 이 프로젝트의 담당자·광고주
//   MANAGER·담당자 = 워크스페이스 MANAGER 이상 또는 담당자
//   참여자가 아니면 404, 볼 수는 있지만 권한이 부족하면 403
// [보관된 프로젝트] 수정·상태 변경·담당자 배정·광고주 초대는 409 PROJECT_ARCHIVED (access.service.ts 상단 주석)
//   조회, 담당자 해제, 광고주 제외, 광고주 초대 목록·취소는 보관 중에도 된다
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
  Query,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { CurrentUser } from '../../core/common/decorators/current-user.decorator';
import { Paginated } from '../../core/common/response.interceptor';
import { AuthUser } from '../../core/common/types/auth-user';
import { INVITE_THROTTLE } from '../invitations/invitation-rules';
import { InvitationView } from '../invitations/invitation.model';
import { ListInvitationsQuery } from '../invitations/invitation.schema';
import { ProjectDetail, ProjectMemberView, ProjectSummary } from './project.model';
import {
  AddAssigneeDto,
  ChangeStatusDto,
  CreateProjectDto,
  InviteClientDto,
  ListProjectsQuery,
  UpdateProjectDto,
} from './project.schema';
import { InvitationService } from '../invitations/invitation.service';
import { ProjectService } from './project.service';
import { BriefService } from '../briefs/brief.service';
import { BriefVersionSummary, BriefView } from '../briefs/brief.model';

@ApiTags('projects')
@ApiBearerAuth()
@Controller()
export class ProjectsController {
  constructor(
    private readonly projects: ProjectService,
    private readonly invitations: InvitationService,
    private readonly briefs: BriefService,
  ) {}

  // ---------- 프로젝트 ----------

  /**
   * 프로젝트 생성 [권한] 워크스페이스 MANAGER
   * 성공 201: 프로젝트 상세 / 실패: 400 VALIDATION_FAILED (워크스페이스 멤버가 아닌 담당자)
   */
  @Post('workspaces/:wid/projects')
  create(
    @CurrentUser() user: AuthUser,
    @Param('wid') wid: string,
    @Body() dto: CreateProjectDto,
  ): Promise<ProjectDetail> {
    return this.projects.create(user.id, wid, dto);
  }

  /**
   * 프로젝트 목록 [권한] 워크스페이스 MEMBER (MEMBER는 담당자로 배정된 것만)
   * ?q=검색어&status=REVIEW&archived=true&page=1&size=20&sort=-createdAt
   * 납기·담당자 필터: ?dueBefore=YYYY-MM-DD(그날 포함) &overdue=true(지연) &assigneeId=담당자 userId
   * 성공 200: { data: [...], meta: { page, size, total } }
   */
  @Get('workspaces/:wid/projects')
  list(
    @CurrentUser() user: AuthUser,
    @Param('wid') wid: string,
    @Query() query: ListProjectsQuery, // 쿼리스트링도 DTO로 검증된다
  ): Promise<Paginated<ProjectSummary>> {
    return this.projects.list(user.id, wid, query);
  }

  /** 프로젝트 상세 (내 권한, 다음 상태 목록 포함) [권한] 참여자 */
  @Get('projects/:pid')
  get(@CurrentUser() user: AuthUser, @Param('pid') pid: string): Promise<ProjectDetail> {
    return this.projects.get(user.id, pid);
  }

  /**
   * 프로젝트 화면을 열 때 필요한 것을 한 번에 (#13) [권한] 참여자
   * 성공 200: { data: { project, brief, members, briefVersions } } — 각 값은 GET /projects/:pid, /brief, /members,
   *   /brief/versions와 같은 모양이다. 화면(FE2 Project.tsx)은 이 응답을 나눠 그 주소들의 '미리 받기'로 넣는다.
   * [왜]  프로젝트를 열면 브리프 탭이 늘 붙어 있어 네 요청이 함께 나갔다. 요청마다 로그인 확인·요청 제한·접근 기록이 따로 돈다.
   *   한 요청으로 합쳐 그 비용을 한 번으로 줄인다. 권한 확인은 각 서비스 함수가 그대로 해서, 볼 수 없으면 개별 요청과 같은 404·403이다
   */
  @Get('projects/:pid/overview')
  async overview(
    @CurrentUser() user: AuthUser,
    @Param('pid') pid: string,
  ): Promise<{
    project: ProjectDetail;
    brief: BriefView | null;
    members: ProjectMemberView[];
    briefVersions: BriefVersionSummary[];
  }> {
    // 프로젝트 먼저: 볼 수 없으면 여기서 404·403으로 끝나 나머지 쿼리를 쓰지 않는다
    const project = await this.projects.get(user.id, pid);
    const [brief, members, briefVersions] = await Promise.all([
      this.briefs.getLatest(user.id, pid),
      this.projects.listMembers(user.id, pid),
      this.briefs.listVersions(user.id, pid),
    ]);
    return { project, brief, members, briefVersions };
  }

  /** 제목·광고주명·희망 납기 수정. 보낸 필드만 바뀐다 [권한] MANAGER·담당자 */
  @Patch('projects/:pid')
  update(
    @CurrentUser() user: AuthUser,
    @Param('pid') pid: string,
    @Body() dto: UpdateProjectDto,
  ): Promise<ProjectDetail> {
    return this.projects.update(user.id, pid, dto);
  }

  /**
   * 상태 변경 [권한] MANAGER·담당자
   * 성공 200: 프로젝트 상세 / 실패: 409 INVALID_STATUS_TRANSITION (details: [{ from, allowed }])
   */
  @Post('projects/:pid/status')
  @HttpCode(HttpStatus.OK)
  changeStatus(
    @CurrentUser() user: AuthUser,
    @Param('pid') pid: string,
    @Body() dto: ChangeStatusDto,
  ): Promise<ProjectDetail> {
    return this.projects.changeStatus(user.id, pid, dto.status);
  }

  /** 보관 (기본 목록에서 빠지고, 쓰기 요청은 409 PROJECT_ARCHIVED) [권한] 워크스페이스 MANAGER */
  @Post('projects/:pid/archive')
  @HttpCode(HttpStatus.OK)
  archive(@CurrentUser() user: AuthUser, @Param('pid') pid: string): Promise<ProjectDetail> {
    return this.projects.archive(user.id, pid);
  }

  /** 삭제 (소프트 삭제, 되살리기 없음). 성공 204 [권한] 워크스페이스 MANAGER */
  @Delete('projects/:pid')
  @HttpCode(HttpStatus.NO_CONTENT)
  remove(@CurrentUser() user: AuthUser, @Param('pid') pid: string): Promise<void> {
    return this.projects.remove(user.id, pid);
  }

  /**
   * 보관 해제 (기본 목록·쓰기 가능 상태로 되돌림) [권한] 워크스페이스 MANAGER
   * 성공 200: 프로젝트 상세 (archivedAt: null). 보관 안 된 프로젝트에 보내도 200
   */
  @Post('projects/:pid/unarchive')
  @HttpCode(HttpStatus.OK)
  unarchive(@CurrentUser() user: AuthUser, @Param('pid') pid: string): Promise<ProjectDetail> {
    return this.projects.unarchive(user.id, pid);
  }

  // ---------- 참여자 ----------

  /** 담당자·광고주 목록 [권한] 참여자 */
  @Get('projects/:pid/members')
  listMembers(
    @CurrentUser() user: AuthUser,
    @Param('pid') pid: string,
  ): Promise<ProjectMemberView[]> {
    return this.projects.listMembers(user.id, pid);
  }

  /**
   * 담당자 배정 [권한] 워크스페이스 MANAGER
   * 실패: 404 NOT_FOUND (워크스페이스 멤버 아님), 409 ALREADY_MEMBER
   */
  @Post('projects/:pid/assignees')
  addAssignee(
    @CurrentUser() user: AuthUser,
    @Param('pid') pid: string,
    @Body() dto: AddAssigneeDto,
  ): Promise<ProjectMemberView> {
    return this.projects.addAssignee(user.id, pid, dto.userId);
  }

  /** 담당자 해제 [권한] 워크스페이스 MANAGER  성공 204 */
  @Delete('projects/:pid/assignees/:uid')
  @HttpCode(HttpStatus.NO_CONTENT)
  removeAssignee(
    @CurrentUser() user: AuthUser,
    @Param('pid') pid: string,
    @Param('uid') uid: string,
  ): Promise<void> {
    return this.projects.removeAssignee(user.id, pid, uid);
  }

  // ---------- 광고주 ----------

  /**
   * 광고주 초대 메일 발송 (7일 유효) [권한] MANAGER·담당자
   * 같은 워크스페이스에서 같은 이메일로는 재발송 간격(기본 60초)이 지나야 다시 보낼 수 있다.
   * 워크스페이스 멤버는 광고주로 초대할 수 없다 (409 ALREADY_MEMBER).
   * 요청 한 번이 메일 발송이라 IP당 분당 60회로 좁히고, 하루 발송 상한도 있다 (invitation-rules.ts)
   * body: { email } 또는 { uid } (정확히 하나). UID 초대는 응답에 이메일 대신 invitee가 들어간다 (invitation.model.ts toInvitationView)
   * 성공 201: 초대 정보 / 실패: 400 VALIDATION_FAILED (email·uid 둘 다·둘 다 없음), 404 USER_NOT_FOUND (UID),
   *           409 ALREADY_MEMBER, 429 TOO_MANY_REQUESTS
   */
  @Post('projects/:pid/clients/invitations')
  @Throttle(INVITE_THROTTLE)
  inviteClient(
    @CurrentUser() user: AuthUser,
    @Param('pid') pid: string,
    @Body() dto: InviteClientDto,
  ): Promise<InvitationView> {
    return this.invitations.inviteClient(user.id, pid, dto);
  }

  /**
   * 광고주 초대 목록 (?status=&page=&size=) [권한] MANAGER·담당자
   * status: PENDING(기본, 만료 전 대기 중) | ACCEPTED | DECLINED | EXPIRED | REVOKED
   * 성공 200: { data: [초대], meta: { page, size, total } }
   */
  @Get('projects/:pid/clients/invitations')
  listClientInvitations(
    @CurrentUser() user: AuthUser,
    @Param('pid') pid: string,
    @Query() query: ListInvitationsQuery,
  ): Promise<Paginated<InvitationView>> {
    return this.invitations.listForProject(user.id, pid, query);
  }

  /** 광고주 초대 취소 [권한] MANAGER·담당자  성공 204 */
  @Delete('projects/:pid/clients/invitations/:iid')
  @HttpCode(HttpStatus.NO_CONTENT)
  revokeClientInvitation(
    @CurrentUser() user: AuthUser,
    @Param('pid') pid: string,
    @Param('iid') iid: string,
  ): Promise<void> {
    return this.invitations.revokeForProject(user.id, pid, iid);
  }

  /** 광고주 제외 [권한] MANAGER·담당자  성공 204 */
  /** 광고주가 스스로 프로젝트에서 나가기 [권한] 이 프로젝트의 광고주 본인만 (팀원은 403) */
  @Post('projects/:pid/clients/me/leave')
  @HttpCode(HttpStatus.NO_CONTENT)
  leaveAsClient(@CurrentUser() user: AuthUser, @Param('pid') pid: string): Promise<void> {
    return this.projects.leaveAsClient(user.id, pid);
  }

  @Delete('projects/:pid/clients/:uid')
  @HttpCode(HttpStatus.NO_CONTENT)
  removeClient(
    @CurrentUser() user: AuthUser,
    @Param('pid') pid: string,
    @Param('uid') uid: string,
  ): Promise<void> {
    return this.projects.removeClient(user.id, pid, uid);
  }
}
