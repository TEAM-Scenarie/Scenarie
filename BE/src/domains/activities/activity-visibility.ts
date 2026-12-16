// 활동 기록을 누가 어디까지 보는지 정하는 규칙. 활동 기록 조회(activity-log.service.ts)와 앱 안 알림
// (notifications/notification-audience.ts)이 같이 쓴다. 한 곳에 두어 두 경로의 광고주 공개 범위가 어긋나지 않게 한다.
// (활동 기록 서비스는 알림 서비스를 부르므로, 알림 쪽이 이 규칙을 서비스 파일에서 가져오면 서로를 불러오는 고리가 생긴다. 그래서 따로 둔다)
import { Prisma } from '../../generated/prisma/client';
import { ActivityView } from './activity.model';

/** 활동 한 건에서 공개 범위를 가를 때 보는 부분 (활동 기록 응답과 알림이 같이 쓴다) */
type ActionAndPayload = Pick<ActivityView, 'action' | 'payload'>;

/**
 * 광고주(CLIENT)가 볼 수 있는 활동. (API 명세: "CLIENT는 일부만")
 * 담당자 배정·초대·수정 같은 제작자 팀 내부 활동은 광고주에게 보여주지 않고,
 * 광고주와 함께 확인할 만한 진행 상황만 보여준다.
 */
export const CLIENT_VISIBLE_ACTIONS = [
  'project.created',
  'project.status_changed',
  'brief.saved',
  // 광고주 자신이 한 합의 기록이라 광고주에게도 보여준다 (시안 승인과 같은 수준)
  'brief.confirmed',
  'file.uploaded',
  'file.deleted',
  // 휴지통에서 되살린 자료. 지운 것(file.deleted)을 광고주도 봤으므로 돌아온 것도 보여 준다
  'file.restored',
  // 2차: 광고주와 주고받는 시안 진행 상황 (내부 생성·실패·취소는 보여주지 않는다)
  'draft_version.review_requested',
  'draft_version.changes_requested',
  'draft_version.approved',
  // 광고주가 한 승인을 제작자 팀이 취소한 것. 광고주의 합의 기록이 바뀐 일이라 광고주도 알아야 한다 (메일로도 알린다)
  'draft_version.approval_revoked',
  // 3차: 광고주가 받는 납품과 그에 대한 결정 (준비 중 파일 추가·삭제·결제·공유 링크는 팀 내부)
  //   준비 중 회차의 파일 삭제는 file.deleted가 아니라 delivery.file_removed로 기록된다 (file.service.ts remove)
  //   준비 중 회차의 수정·폐기(delivery.updated·delivery.discarded)도 광고주가 본 적 없는 회차라 팀 내부
  'delivery.sent',
  'delivery.accepted',
  'delivery.revision_requested',
  // 광고주의 회차가 기한이 지나 자동으로 확정된 것 (광고주에게 메일로도 알린다)
  'delivery.auto_accepted',
  // 광고주가 받은 회차를, 응답할 광고주가 남지 않아 제작자 팀이 닫은 것. 자동 확정과 같은 "광고주 대신 끝낸 결정"이라
  // 같은 공개 범위로 둔다. 나중에 광고주가 다시 초대되면 그 회차가 왜 확정돼 있는지 이 기록으로 알 수 있다
  'delivery.closed',
  // 광고주에게 보낸 견적서 (광고주가 받는 문서라 광고주에게도 알린다, quote.service.ts send)
  'quote.sent',
];

/**
 * 의견(draft_comment.created·delivery_comment.created)은 행마다 공개 범위가 다르다: payload.shared가 true인 것만 광고주에게 보인다
 * (남길 때 그 버전·회차가 광고주에게 공개돼 있었던 것. draft-review.service.ts createComment).
 * 검토 요청 전 버전·준비 중 회차의 의견은 광고주가 그 버전·회차를 볼 수 없으므로 action만으로는 고를 수 없다.
 * 그래서 CLIENT_VISIBLE_ACTIONS에 넣지 않고, 아래 두 함수가 따로 본다.
 */
// 납품 회차 의견도 같은 규칙 (payload.shared = 광고주가 볼 수 있는 회차. deliveries/delivery-comment.service.ts)
const SHARED_COMMENT_ACTIONS = ['draft_comment.created', 'delivery_comment.created'];

/** 광고주가 이 활동을 볼 수 있는지 (알림 받는 사람을 고를 때. 목록 조회는 같은 규칙의 clientVisibleWhere) */
export function isClientVisible({ action, payload }: ActionAndPayload): boolean {
  if (CLIENT_VISIBLE_ACTIONS.includes(action)) return true;
  return (
    SHARED_COMMENT_ACTIONS.includes(action) &&
    typeof payload === 'object' &&
    payload !== null &&
    !Array.isArray(payload) &&
    payload.shared === true
  );
}

/** 광고주가 볼 수 있는 활동만 고르는 조건 (isClientVisible과 같은 규칙을 SQL로) */
export const clientVisibleWhere: Prisma.ActivityLogWhereInput = {
  OR: [
    { action: { in: CLIENT_VISIBLE_ACTIONS } },
    { action: { in: SHARED_COMMENT_ACTIONS }, payload: { path: '$.shared', equals: true } },
  ],
};

/**
 * 자동 상태 전이(project.status_changed, payload.auto: true)의 payload.reason 중 광고주에게 그대로 보여 주는 값.
 * reason은 전이를 일으킨 동작이다 (project.service.ts systemTransition).
 *
 * [왜 이유를 거르나?]
 *   상태 변경 기록 자체는 광고주에게 보인다 (프로젝트 상태는 광고주도 상세에서 본다). 그런데 이유 중에는 광고주가 볼 수 없는
 *   팀 내부 동작이 있다. 예) 'delivery.created'(준비 중 회차 생성)는 광고주에게 숨긴 준비 중 회차가 생겼다는 사실을,
 *   'draft.created'(첫 시안 생성 요청)는 아직 공개하지 않은 내부 시안 작업이 시작됐다는 사실을 알려 준다.
 *   그래서 광고주가 받는 활동(CLIENT_VISIBLE_ACTIONS)에 대응하는 이유만 남기고, 나머지는 reason 키를 빼고 보낸다
 *   (상태 변경 전·후와 auto는 그대로). 목록에 없는 새 이유는 자동으로 숨겨진다 → 새 이유가 광고주에게도 보여야 하면 여기에 추가한다.
 */
export const CLIENT_VISIBLE_STATUS_REASONS = [
  'draft.review_requested',
  'draft.changes_requested',
  'draft.approved',
  'draft.approval_revoked',
  'delivery.sent',
  'delivery.revision_requested',
];

/**
 * 광고주에게 내보낼 활동 한 건. 자동 상태 전이의 팀 내부 이유(payload.reason)를 뺀다 (CLIENT_VISIBLE_STATUS_REASONS).
 * 다른 활동은 그대로 둔다 (광고주에게 보이는 활동은 CLIENT_VISIBLE_ACTIONS로 이미 걸렀다)
 */
export function forClientView<T extends ActionAndPayload>(view: T): T {
  const payload = view.payload;
  if (
    view.action !== 'project.status_changed' ||
    payload === null ||
    typeof payload !== 'object' ||
    Array.isArray(payload) ||
    !('reason' in payload) ||
    (typeof payload.reason === 'string' && CLIENT_VISIBLE_STATUS_REASONS.includes(payload.reason))
  ) {
    return view;
  }
  // 저장된 값(view.payload)은 건드리지 않고 복사본에서 reason만 뺀다 (상태 변경 전·후와 auto는 그대로)
  const rest = { ...payload };
  delete rest.reason;
  return { ...view, payload: rest };
}
