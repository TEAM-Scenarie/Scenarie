// 활동 기록 조회 API의 요청 형식과 검증 규칙.
// 검증 방식과 데코레이터 읽는 법은 domains/auth/auth.schema.ts 상단 주석 참고.
import { IsIn, IsOptional, Matches } from 'class-validator';
import { PaginationQuery } from '../../core/common/pagination.schema';
import { DATE_PATTERN } from '../../core/common/utils/month';
import { IsExistingDate } from '../../core/common/utils/calendar-date';
import {
  ACTION_FILTER_PATTERN,
  ACTIONS_FILTER_PATTERN,
  ACTIVITY_SCOPES,
  ActivityScope,
} from './activity-filter';

/**
 * GET /projects/:pid/activities 쿼리스트링. 예: ?actions=draft.*,draft_version.*&page=1&size=10
 * actions: 기록 종류 필터 (쉼표로 여러 개, 하나라도 맞으면). 생략하면 전부
 */
export class ListProjectActivitiesQuery extends PaginationQuery {
  @IsOptional()
  @Matches(ACTIONS_FILTER_PATTERN, {
    message: 'actions는 "file.*" 또는 "draft.*,draft_version.*" 형식으로 입력해 주세요.',
  })
  actions?: string;
}

/**
 * GET /workspaces/:wid/activities 쿼리스트링
 * 예: ?action=member.*&scope=workspace&from=2026-10-01&to=2026-10-31&page=1&size=20
 * page·size는 PaginationQuery에서 물려받는다
 */
export class ListWorkspaceActivitiesQuery extends PaginationQuery {
  /**
   * 동작 필터. 정확한 값(member.removed) 또는 대상 단위(member.*)
   * action 이름 규칙(<대상>.<동작>)은 activity-log.service.ts 상단 참고
   */
  @IsOptional()
  @Matches(ACTION_FILTER_PATTERN, {
    message: 'action은 "member.removed" 또는 "member.*" 형식으로 입력해 주세요.',
  })
  action?: string;

  /** all(기본) | workspace(워크스페이스·멤버·초대 등 프로젝트 밖 활동만) | project(프로젝트 활동만) */
  @IsOptional()
  @IsIn(ACTIVITY_SCOPES)
  scope: ActivityScope = 'all';

  /** 이 날짜(한국 시간 0시)부터. YYYY-MM-DD */
  @IsOptional()
  // 연도는 2000~9999년만 받는다 (이유는 core/common/utils/month.ts 상단 [입력으로 받는 연도 범위])
  @Matches(DATE_PATTERN, {
    message: '시작일은 YYYY-MM-DD 형식으로 입력해 주세요. 연도는 2000~9999까지 입력할 수 있어요.',
  })
  @IsExistingDate() // 2026-02-30 같은 값 차단. 모양이 틀린 값은 위 @Matches만 오류를 낸다 (calendar-date.ts)
  from?: string;

  /** 이 날짜(한국 시간)가 끝날 때까지. YYYY-MM-DD (그날 하루를 포함한다) */
  @IsOptional()
  @Matches(DATE_PATTERN, {
    message: '종료일은 YYYY-MM-DD 형식으로 입력해 주세요. 연도는 2000~9999까지 입력할 수 있어요.',
  })
  @IsExistingDate() // 모양이 틀린 값은 위 @Matches만 오류를 낸다 (calendar-date.ts)
  to?: string;

  /** 1 = 작업실 홈 '최근 소식'으로 읽는다: 내가 지운 기록(나에게만 숨김)을 뺀다. 감사·필터 화면은 안 붙여 전부 본다 */
  @IsOptional()
  @IsIn(['1'])
  feed?: '1';
}
