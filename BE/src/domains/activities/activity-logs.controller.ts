// 활동 기록 조회 API. (프로젝트 단위, 워크스페이스 단위)
// 누가 언제 무엇을 했는지(상태 변경, 브리프 저장, 멤버 초대·제거 등)를 최신순으로 보여준다.
// 기록을 남기는 쪽은 각 서비스이고(domains/activities/activity-log.service.ts의 record), 여기는 조회만 한다.
//
// [경로가 두 갈래인 이유]
//   프로젝트 활동은 /projects/:pid/activities, 워크스페이스 활동은 /workspaces/:wid/activities 이다.
//   같은 활동 기록을 보는 API라 한 컨트롤러에 두고, projects.controller.ts처럼 @Controller()의 경로를 비워
//   메서드마다 전체 경로를 적는다.
import { Controller, Delete, Get, HttpCode, Param, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { CurrentUser } from '../../core/common/decorators/current-user.decorator';
import { Paginated } from '../../core/common/response.interceptor';
import { AuthUser } from '../../core/common/types/auth-user';
import { ActivityView, WorkspaceActivityView } from './activity.model';
import { ActivityLogService } from './activity-log.service';
import { ListProjectActivitiesQuery, ListWorkspaceActivitiesQuery } from './activity.schema';

@ApiTags('activities')
@ApiBearerAuth()
@Controller()
export class ActivityLogsController {
  constructor(private readonly activity: ActivityLogService) {}

  /**
   * 프로젝트 활동 기록 (?page=&size=&actions=) [권한] 참여자. 광고주는 진행 상황 관련 활동만
   * 성공 200: { data: [{ id, action, actor, targetType, payload, createdAt }], meta: { page, size, total } }
   */
  @Get('projects/:pid/activities')
  list(
    @CurrentUser() user: AuthUser,
    @Param('pid') pid: string,
    @Query() query: ListProjectActivitiesQuery,
  ): Promise<Paginated<ActivityView>> {
    return this.activity.listForProject(user.id, pid, query);
  }

  /**
   * 워크스페이스 활동 기록 (?page=&size=&action=&scope=&from=&to=) [권한] MANAGER
   * 워크스페이스·멤버·초대 활동과 이 워크스페이스 프로젝트들의 활동을 최신순으로 보여준다.
   * 성공 200: { data: [{ id, action, actor, targetType, payload, createdAt, project }], meta: { page, size, total } }
   *   project: { id, title } (프로젝트 밖 활동이면 null)
   * 실패: 400 VALIDATION_FAILED (형식 오류, from이 to보다 늦음), 403 FORBIDDEN (MEMBER), 404 NOT_FOUND
   */
  @Get('workspaces/:wid/activities')
  listForWorkspace(
    @CurrentUser() user: AuthUser,
    @Param('wid') wid: string,
    @Query() query: ListWorkspaceActivitiesQuery,
  ): Promise<Paginated<WorkspaceActivityView>> {
    return this.activity.listForWorkspace(user.id, wid, query);
  }

  /**
   * 최근 소식 모두 지우기 (나에게만 숨김, 기록 자체는 남는다) [권한] MANAGER
   * 이후 ?feed=1 목록에서 지금까지의 기록이 빠진다. 성공 204
   */
  @Delete('workspaces/:wid/activities')
  @HttpCode(204)
  clear(@CurrentUser() user: AuthUser, @Param('wid') wid: string): Promise<void> {
    return this.activity.clearForMe(user.id, wid);
  }

  /**
   * 최근 소식 하나 지우기 (나에게만 숨김) [권한] MANAGER
   * 성공 204, 실패 404 NOT_FOUND (이 작업실 기록이 아님)
   */
  @Delete('workspaces/:wid/activities/:id')
  @HttpCode(204)
  hide(
    @CurrentUser() user: AuthUser,
    @Param('wid') wid: string,
    @Param('id') id: string,
  ): Promise<void> {
    return this.activity.hideForMe(user.id, wid, id);
  }
}
