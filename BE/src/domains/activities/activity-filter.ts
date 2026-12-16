// 워크스페이스 활동 기록 조회의 필터(동작·범위·기간)를 DB 조건으로 바꾸는 순수 함수.
// 단위 테스트: activity-filter.spec.ts
import { Prisma } from '../../generated/prisma/client';
import { escapeLike } from '../../core/common/utils/like-pattern';
import { kstDayStart } from '../../core/common/utils/month';

/**
 * action 필터 형식: "member.removed"(정확히 그 동작) 또는 "member.*"(member로 시작하는 모든 동작)
 * action 이름 규칙 <대상>.<동작>에 맞는 소문자·숫자·밑줄만 받는다. (activity_logs.action 컬럼 길이 50)
 */
export const ACTION_FILTER_PATTERN = /^(?=.{1,50}$)[a-z][a-z0-9_]*\.([a-z][a-z0-9_]*|\*)$/;

/**
 * 프로젝트 기록의 종류 필터: 쉼표로 묶은 action 필터 여러 개 중 하나라도 맞으면 (예: "draft.*,draft_version.*").
 * 화면의 '시안'처럼 한 묶음이 여러 대상(draft·draft_version·draft_comment)에 걸쳐서 여러 개를 받는다. 최대 5개
 */
export const ACTIONS_FILTER_PATTERN =
  /^(?=.{1,250}$)[a-z][a-z0-9_]*\.([a-z][a-z0-9_]*|\*)(,[a-z][a-z0-9_]*\.([a-z][a-z0-9_]*|\*)){0,4}$/;

/** 쉼표로 묶은 action 필터 → OR 조건 (각각은 workspaceActivityWhere의 action과 같은 규칙) */
export function actionsWhere(actions: string): Prisma.ActivityLogWhereInput {
  return {
    OR: actions.split(',').map((a) => ({
      action: a.endsWith('.*') ? { startsWith: escapeLike(a.slice(0, -1)) } : a,
    })),
  };
}

/**
 * 조회 범위
 *   all       : 워크스페이스의 모든 활동 (프로젝트 활동 포함)
 *   workspace : 프로젝트에 속하지 않은 활동 (workspace.*, member.*, 워크스페이스 초대)
 *   project   : 이 워크스페이스 프로젝트들의 활동
 */
export const ACTIVITY_SCOPES = ['all', 'workspace', 'project'] as const;
export type ActivityScope = (typeof ACTIVITY_SCOPES)[number];

export interface WorkspaceActivityFilter {
  action?: string;
  scope: ActivityScope;
  from?: string; // YYYY-MM-DD (한국 시간)
  to?: string; // YYYY-MM-DD (한국 시간, 그날 포함)
}

/**
 * 필터를 activity_logs 조건으로 바꾼다. from이 to보다 늦으면 null (호출한 쪽이 400으로 응답)
 *
 * [인덱스]
 *   workspaceId 조건 + createdAt 범위·정렬은 (workspace_id, created_at) 인덱스로 처리된다.
 *   action·projectId 조건은 그 인덱스로 고른 행에서 거른다. 한 워크스페이스의 활동 수라 이것으로 충분하다.
 *
 * [기간을 한국 시간으로 자르는 이유]
 *   사용자가 고르는 "10월 1일"은 한국 날짜다. UTC로 자르면 그날 00:00~08:59(KST) 활동이 전날로 빠진다.
 *   (AI 사용량 월 집계와 같은 기준, core/common/utils/month.ts)
 */
export function workspaceActivityWhere(
  workspaceId: bigint,
  filter: WorkspaceActivityFilter,
): Prisma.ActivityLogWhereInput | null {
  const start = filter.from ? kstDayStart(filter.from) : undefined;
  const end = filter.to ? kstDayStart(filter.to, 1) : undefined; // to 날짜 하루를 포함하도록 다음 날 0시 미만
  if (start && end && start >= end) return null;

  const where: Prisma.ActivityLogWhereInput = { workspaceId };
  if (start || end) where.createdAt = { ...(start && { gte: start }), ...(end && { lt: end }) };
  if (filter.scope === 'workspace') where.projectId = null;
  if (filter.scope === 'project') where.projectId = { not: null };
  if (filter.action) {
    where.action = filter.action.endsWith('.*')
      ? // "member.*" → "member."로 시작하는 동작 (LIKE 'member.%').
        // Prisma startsWith는 _(아무 한 글자)를 이스케이프하지 않으므로 "share_link."의 _가 글자 그대로 맞도록 escapeLike를 쓴다
        { startsWith: escapeLike(filter.action.slice(0, -1)) }
      : filter.action;
  }
  return where;
}
