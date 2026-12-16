// 프로젝트 목록의 납기·담당자 필터(dueBefore·overdue·assigneeId)를 DB 조건으로 바꾸는 순수 함수.
// 단위 테스트: project-filter.spec.ts
//
// [납기(due_date) 비교 기준]
//   due_date는 시각 없는 DATE 컬럼이고, Prisma는 이를 그 날짜의 UTC 자정(Date)으로 다룬다 (project.model.ts fromDateString).
//   그래서 날짜끼리 비교할 때는 같은 방식(UTC 자정)으로 바꾼 값과 비교하면 시간대가 끼어들지 않는다.
//   시간대가 필요한 것은 "오늘이 며칠인가"뿐이다. 사용자가 보는 날짜는 한국 날짜이므로
//   오늘은 한국 시간 기준(currentKstDate, core/common/utils/month.ts)으로 정한다.
//   (UTC로 정하면 매일 00:00~08:59(KST) 동안 어제를 오늘로 보고, 어제가 납기인 건을 지연으로 잡지 못한다)
import { Prisma, ProjectStatus } from '../../generated/prisma/client';

/** "YYYY-MM-DD" → 그 날짜의 UTC 자정. DATE 컬럼 값과 같은 방식 (project.model.ts fromDateString) */
const utcDay = (date: string): Date => new Date(`${date}T00:00:00.000Z`);

/**
 * 끝난 상태. 납기가 지나도 "지연"으로 보지 않는다.
 *   DELIVERED: 납품까지 끝남 (광고주가 수정을 요청하면 PRODUCTION으로 돌아가 다시 지연 대상이 된다)
 *   CLOSED   : 종료
 * 상태 목록은 project-status.ts 참고. 상태가 늘면 여기도 확인한다.
 */
export const FINISHED_STATUSES: ProjectStatus[] = ['DELIVERED', 'CLOSED'];

export interface ProjectListFilter {
  dueBefore?: string; // YYYY-MM-DD. 납기가 이 날짜이거나 그 전인 건 (그날 포함)
  overdue?: boolean; // true면 납기가 오늘(한국 날짜) 전으로 지났고 끝나지 않은 건
  assigneeId?: string; // 담당자의 users.public_id
}

/**
 * 필터 조건 목록. 호출한 쪽은 기존 조건(워크스페이스·보관·권한 범위)과 AND로 묶는다.
 * 필터가 하나도 없으면 빈 배열.
 *
 * [왜 객체 하나가 아니라 배열(AND)인가?]
 *   담당자 필터와 MEMBER의 범위 제한(내가 담당자인 프로젝트만)이 둘 다 members 관계 조건이다.
 *   한 객체에 members 키를 두 번 쓸 수 없으므로 AND로 따로 둔다. 그래서 MEMBER가 다른 사람의 assigneeId로
 *   거르면 "그 사람과 내가 함께 담당하는 프로젝트"만 나오고, 원래 볼 수 있는 범위를 넘지 않는다.
 *   납기 조건도 dueBefore와 overdue가 같은 dueDate 키라서 같은 이유로 나눠 둔다 (둘 다 주면 둘 다 만족하는 건).
 *
 * @param today 오늘 한국 날짜 YYYY-MM-DD (테스트에서 고정할 수 있게 인자로 받는다)
 */
export function projectListFilterWhere(
  filter: ProjectListFilter,
  today: string,
): Prisma.ProjectWhereInput[] {
  const and: Prisma.ProjectWhereInput[] = [];
  // 납기가 없는(NULL) 프로젝트는 비교 결과가 참이 아니므로 납기 필터에서 자연히 빠진다
  if (filter.dueBefore) and.push({ dueDate: { lte: utcDay(filter.dueBefore) } });
  if (filter.overdue) {
    // 오늘이 납기인 건은 아직 지연이 아니다 (그날 안에 끝내면 됨) → 납기 < 오늘
    and.push({ dueDate: { lt: utcDay(today) } });
    and.push({ status: { notIn: FINISHED_STATUSES } });
  }
  if (filter.assigneeId) {
    and.push({ members: { some: { role: 'ASSIGNEE', user: { publicId: filter.assigneeId } } } });
  }
  return and;
}
