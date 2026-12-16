// 프로젝트 상태 흐름 규칙. (기능 명세 C-4)
//
//   DRAFT(작성중) → BRIEFING(브리프 확인) → DRAFTING(시안) → REVIEW(검토)
//   → APPROVED(승인) → PRODUCTION(촬영·편집) → DELIVERED(납품) → CLOSED(종료)
//
//   사람이 직접 바꿀 때(POST /projects/:pid/status)의 역방향은 REVIEW → DRAFTING 하나만 허용한다.
//
//   시안·납품 흐름에 따른 자동 전이는 project.service.ts의 systemTransition이 처리하며, 이 표를 거치지 않는다.
//     시안 요청 → DRAFTING, 검토 요청 → REVIEW, 수정 요청 → DRAFTING, 승인 → APPROVED (2차)
//     납품 회차 생성 APPROVED → PRODUCTION, 납품 → DELIVERED, 납품 수정 요청 DELIVERED → PRODUCTION (3차)
//
// 규칙을 바꿀 때는 아래 NEXT 표만 고치면 된다. (project-status.spec.ts 테스트도 같이 수정)
//
// [표 위에 얹는 두 가지 제한]  (allowedNextStatuses)
//   1) 승인(APPROVED)으로의 수동 변경은 워크스페이스 MANAGER 이상만 한다.
//      APPROVED는 "광고주와 이 방향으로 합의했다"는 단계라서, 원래는 광고주의 시안 승인이 자동으로 넘긴다(systemTransition).
//      담당자(MEMBER)가 버튼 하나로 합의를 대신 기록하면 광고주가 승인하지 않은 건이 촬영 단계로 넘어가므로,
//      그 판단은 프로젝트 전체를 책임지는 MANAGER 이상에게만 둔다. 다른 수동 전이는 담당자도 그대로 할 수 있다.
//   2) 광고주가 납품 수정을 요청한 회차(REVISION_REQUESTED)가 마지막 회차면, 수정 회차를 납품하기 전에는
//      PRODUCTION → DELIVERED, DELIVERED → CLOSED로 넘기지 않는다. 수정 요청을 받은 프로젝트는 PRODUCTION으로 돌아오는데
//      (delivery.service.ts), 이때 수동으로 DELIVERED → CLOSED를 누르면 광고주가 요청한 수정을 건너뛰고 끝난 것처럼 된다.
//      다음 회차를 납품하면(자동으로 DELIVERED) 이 제한이 풀린다.
import { ProjectStatus } from '../../generated/prisma/client';

/** 현재 상태 → 바꿀 수 있는 다음 상태들 */
const NEXT: Record<ProjectStatus, ProjectStatus[]> = {
  DRAFT: ['BRIEFING'],
  BRIEFING: ['DRAFTING'],
  DRAFTING: ['REVIEW'],
  REVIEW: ['APPROVED', 'DRAFTING'],
  APPROVED: ['PRODUCTION'],
  PRODUCTION: ['DELIVERED'],
  DELIVERED: ['CLOSED'],
  CLOSED: [],
};

/** from 상태에서 바꿀 수 있는 상태 목록. 프론트가 "다음 단계" 버튼을 그리는 데도 쓴다 */
export const nextStatuses = (from: ProjectStatus): ProjectStatus[] => NEXT[from];

export const canTransition = (from: ProjectStatus, to: ProjectStatus): boolean =>
  NEXT[from].includes(to);

/** 수동으로 바꾸려면 워크스페이스 MANAGER 이상이어야 하는 상태 (파일 상단 [표 위에 얹는 두 가지 제한] 1) */
export const MANAGER_ONLY_TARGETS: readonly ProjectStatus[] = ['APPROVED'];

/** 납품 수정 요청이 남아 있는 동안 수동으로 넘길 수 없는 상태 (파일 상단 [표 위에 얹는 두 가지 제한] 2) */
export const BLOCKED_WHILE_REVISION_PENDING: readonly ProjectStatus[] = ['DELIVERED', 'CLOSED'];

/**
 * 이 사람이 지금 수동으로 바꿀 수 있는 다음 상태들. 프로젝트 상세의 nextStatuses와 상태 변경 409의 details.allowed가 쓴다.
 * NEXT 표에서 MANAGER 전용 상태(canManage가 아니면)와, 납품 수정 요청이 남아 있을 때 막히는 상태(revisionPending)를 뺀다.
 * revisionPending을 모르는 곳(상태 변경이 밀린 뒤의 안내)은 false로 두고, 실제 요청은 상태 변경이 다시 확인한다.
 */
export function allowedNextStatuses(
  from: ProjectStatus,
  opts: { canManage: boolean; revisionPending: boolean },
): ProjectStatus[] {
  return NEXT[from].filter(
    (to) =>
      (opts.canManage || !MANAGER_ONLY_TARGETS.includes(to)) &&
      !(opts.revisionPending && BLOCKED_WHILE_REVISION_PENDING.includes(to)),
  );
}
