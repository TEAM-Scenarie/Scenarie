// 앱 안 알림을 누구에게, 어떤 모양으로 보낼지 정하는 규칙 (DB를 보지 않는 순수 함수만. 단위 테스트: notification-audience.spec.ts)
//
// [받는 사람]  (notification.service.ts onActivity가 DB에서 사람을 모아 이 규칙에 넘긴다)
//   - 작업실 MANAGER 이상 (OWNER·MANAGER): 그 작업실의 모든 활동. 작업실 활동 기록 API를 볼 수 있는 사람과 같다
//   - 프로젝트 활동이면 그 프로젝트의 참여자 (담당자·광고주). 프로젝트 활동 기록 API를 볼 수 있는 사람과 같다
//   - 행동한 본인은 빼고 (내가 한 일을 나에게 알릴 필요가 없다)
//   - 대상이 사람인 활동(targetType 'member')의 그 사람: TARGET_NOTIFY_ACTIONS만 (내 역할이 바뀜 등)
//   - 초대(invitation.created)의 받는 사람: 가입된 계정이면 받은 초대도 알림으로 온다
//
// [보는 사람마다 다른 범위]  활동 기록 API의 공개 범위를 그대로 따른다 (activities/activity-log.service.ts listForProject)
//   TEAM   = 작업실 MANAGER 이상: 모두 그대로
//   MEMBER = 작업실 MEMBER(담당자): 담당 프로젝트의 활동을 TEAM과 같이 본다
//   CLIENT = 작업실 멤버가 아닌 광고주: 광고주에게 보이는 활동만(isClientVisible), 자동 상태 전이의 팀 내부 이유는 뺀다(forClientView)
import { Prisma } from '../../generated/prisma/client';
import { forClientView, isClientVisible } from '../activities/activity-visibility';

export type Viewer = 'TEAM' | 'MEMBER' | 'CLIENT';

/**
 * 알림을 만들지 않는 활동 (기록·실시간 화면 갱신 신호는 그대로 남는다).
 * 벨 목록이 "알아야 할 소식"으로 남게, 너무 잦거나 다른 알림과 겹치는 것을 뺀다.
 *   project.updated            제목·설명·납기 수정. 고칠 때마다 쌓인다
 *   draft_version.requested    생성 요청. 곧 ready·failed가 따로 남는다 (요청한 사람은 본인이라 어차피 빠진다)
 *   draft_version.cancelled    생성 취소. 요청한 사람이 스스로 한 일이 대부분이다
 *   delivery.updated / delivery.file_added / delivery.file_removed
 *                              준비 중 회차 편집. 파일 하나 올릴 때마다 쌓이고, 납품(delivery.sent) 때 한 번 알리면 된다
 * 자동 상태 전이(project.status_changed, payload.auto: true)도 뺀다 (isQuiet). 검토 요청·납품 같은 다른 활동과 같은 순간에
 * 함께 남는 기록이라, 그 활동의 알림 하나로 충분하다.
 * → 새 action이 잦게 남는 종류면 여기에 넣는다.
 */
export const QUIET_ACTIONS = [
  'project.updated',
  'draft_version.requested',
  'draft_version.cancelled',
  'delivery.updated',
  'delivery.file_added',
  'delivery.file_removed',
];

/**
 * 대상 사람(targetType 'member'의 targetId)에게도 알림을 보내는 활동. 그 사람이 받는 사람 목록에 없을 수 있어서 따로 더한다.
 *   member.role_changed / workspace.ownership_transferred: 내 역할이 바뀜 (MEMBER면 작업실 활동을 받지 않는다)
 *   project.assignee_added: 이 프로젝트 담당자가 됨 (이미 참여자라 보통 받는 사람에 들어 있다)
 *   project.assignee_removed: 담당에서 빠짐. 빠진 뒤라 참여자 목록에 없다
 * 작업실에서 나가거나 내보내진 사람은 넣지 않는다. 그 작업실의 알림은 나갈 때 함께 지우기 때문이다 (workspace.service.ts).
 * 광고주 제외(project.client_removed)는 광고주에게 보이지 않는 팀 내부 기록이라 넣지 않는다.
 */
export const TARGET_NOTIFY_ACTIONS = [
  'member.role_changed',
  'workspace.ownership_transferred',
  'project.assignee_added',
  'project.assignee_removed',
];

type Activity = { action: string; payload: Prisma.JsonValue | null };

/** 알림을 만들지 않는 활동인지 (QUIET_ACTIONS, 자동 상태 전이) */
export function isQuiet({ action, payload }: Activity): boolean {
  if (QUIET_ACTIONS.includes(action)) return true;
  return (
    action === 'project.status_changed' &&
    typeof payload === 'object' &&
    payload !== null &&
    !Array.isArray(payload) &&
    payload.auto === true
  );
}

/** 이 사람이 이 활동을 볼 수 있는지 (광고주만 걸러진다) */
export const canSee = (viewer: Viewer, activity: Activity): boolean =>
  viewer !== 'CLIENT' || isClientVisible(activity);

/** 이 사람에게 보낼 payload (canSee를 통과한 활동만 넘긴다) */
export function payloadFor(viewer: Viewer, activity: Activity): Prisma.JsonValue | null {
  if (viewer === 'CLIENT') return forClientView(activity).payload;
  return activity.payload;
}

/**
 * 작업실 알림 단계(users.preferences.workspaceNotify)를 통과하는가.
 *   MUTE     = 아무것도 받지 않는다
 *   MENTIONS = 나를 콕 집은 알림만: 대상이 나인 활동(TARGET_NOTIFY_ACTIONS — 내 역할이 바뀜·담당이 됨 등)과 나에게 온 초대.
 *              이 앱에는 @멘션이 따로 없어서 "나를 가리키는 활동"을 멘션으로 본다
 *   ALL      = 그대로
 */
export function passesWorkspaceLevel(
  level: 'ALL' | 'MENTIONS' | 'MUTE',
  aboutMe: boolean,
): boolean {
  if (level === 'MUTE') return false;
  if (level === 'MENTIONS') return aboutMe;
  return true;
}
