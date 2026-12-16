// 브리프 API. (기능 명세 C-5)
// 프로젝트마다 브리프는 하나이고, 저장할 때마다 버전이 쌓인다. (domains/briefs/brief.service.ts 참고)
//
// [권한] 조회·비교: 참여자(광고주 포함) / 저장·복원: MANAGER·담당자 / 확인: 광고주만
// [보관·종료된 프로젝트] 저장·복원·확인은 409 PROJECT_ARCHIVED · PROJECT_CLOSED
import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseIntPipe,
  Post,
  Put,
  Query,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { CurrentUser } from '../../core/common/decorators/current-user.decorator';
import { AuthUser } from '../../core/common/types/auth-user';
import { BriefDiffView, BriefVersionSummary, BriefView } from './brief.model';
import { BriefDiffQuery, SaveBriefDto, RestoreBriefDto } from './brief.schema';
import { BriefService } from './brief.service';

@ApiTags('briefs')
@ApiBearerAuth()
@Controller('projects/:pid/brief')
export class BriefsController {
  constructor(private readonly briefs: BriefService) {}

  /**
   * 최신 브리프 [권한] 참여자
   * 성공 200: { data: { version, productName, ..., createdBy, createdAt, confirmed, confirmedBy, confirmedAt } }
   *          아직 저장된 브리프가 없으면 { data: null }
   */
  @Get()
  getLatest(@CurrentUser() user: AuthUser, @Param('pid') pid: string): Promise<BriefView | null> {
    return this.briefs.getLatest(user.id, pid);
  }

  /** 버전 목록 (최신부터, 내용 없이 누가·언제·광고주 확인 여부만) [권한] 참여자 */
  @Get('versions')
  listVersions(
    @CurrentUser() user: AuthUser,
    @Param('pid') pid: string,
  ): Promise<BriefVersionSummary[]> {
    return this.briefs.listVersions(user.id, pid);
  }

  /**
   * 두 버전 비교 ?from=2&to=3 [권한] 참여자
   * 성공 200: { data: { from: 버전 요약, to: 버전 요약, changes: [{ field, before, after, (배열 필드) added, removed }] } }
   * 실패: 400 VALIDATION_FAILED (from·to 없음·숫자 아님), 404 NOT_FOUND (없는 버전)
   */
  @Get('diff')
  diff(
    @CurrentUser() user: AuthUser,
    @Param('pid') pid: string,
    @Query() query: BriefDiffQuery,
  ): Promise<BriefDiffView> {
    return this.briefs.diff(user.id, pid, query);
  }

  /**
   * 특정 버전 [권한] 참여자
   * ParseIntPipe: 경로 값 "3"을 숫자 3으로 바꾼다. 숫자가 아니면 400
   */
  @Get('versions/:v')
  getVersion(
    @CurrentUser() user: AuthUser,
    @Param('pid') pid: string,
    @Param('v', ParseIntPipe) version: number,
  ): Promise<BriefView> {
    return this.briefs.getVersion(user.id, pid, version);
  }

  /**
   * 저장 (새 버전 생성). 일부만 바꿔도 전체를 보낸다 [권한] MANAGER·담당자
   * 본문의 baseVersion(편집을 시작할 때 불러온 버전, 브리프가 없었으면 null)을 프론트는 항상 보낸다.
   * 그 사이 다른 사람이 저장했으면 409 BRIEF_NOT_LATEST (details: [{ latestVersion }]). 생략하면 확인하지 않는다
   * 성공 200: 저장된 버전 / 실패: 400 VALIDATION_FAILED, 409 BRIEF_NOT_LATEST, 409 PROJECT_ARCHIVED · PROJECT_CLOSED
   */
  @Put()
  save(
    @CurrentUser() user: AuthUser,
    @Param('pid') pid: string,
    @Body() dto: SaveBriefDto,
  ): Promise<BriefView> {
    return this.briefs.save(user.id, pid, dto);
  }

  /**
   * 과거 버전 복원 = 그 버전 내용으로 새 버전 저장 [권한] MANAGER·담당자
   * 본문 { baseVersion? } (선택, 저장과 같은 동시 편집 확인)
   * 성공 200: 새로 저장된 버전 (광고주 확인 전)
   * 실패: 404 NOT_FOUND, 409 BRIEF_NOT_LATEST, 409 PROJECT_ARCHIVED · PROJECT_CLOSED
   */
  @Post('versions/:v/restore')
  @HttpCode(HttpStatus.OK)
  restore(
    @CurrentUser() user: AuthUser,
    @Param('pid') pid: string,
    @Param('v', ParseIntPipe) version: number,
    @Body() dto: RestoreBriefDto,
  ): Promise<BriefView> {
    return this.briefs.restore(user.id, pid, version, dto);
  }

  /**
   * 광고주의 브리프 확인(합의). 최신 버전만, 같은 버전 재확인은 그대로 200 [권한] 광고주
   * 성공 200: 확인된 버전 (confirmed: true)
   * 실패: 403 FORBIDDEN (광고주가 아님), 404 NOT_FOUND, 409 BRIEF_NOT_LATEST, 409 PROJECT_ARCHIVED
   */
  @Post('versions/:v/confirm')
  @HttpCode(HttpStatus.OK)
  confirm(
    @CurrentUser() user: AuthUser,
    @Param('pid') pid: string,
    @Param('v', ParseIntPipe) version: number,
  ): Promise<BriefView> {
    return this.briefs.confirm(user.id, pid, version);
  }
}
