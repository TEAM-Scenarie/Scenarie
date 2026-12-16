// 내가 속한 작업실·프로젝트 묶음이 바뀌었다는 신호 (순수 모듈 + 창 신호, membership.test.ts).
//
// [왜 따로 두나]
//   사이드바·날개·작업실 바꾸기 목록은 화면을 옮길 때마다 다시 받지 않는다 (성능 #1). 그래서 초대를 수락하거나
//   팀에서 내보내졌을 때, 새로 고침 전까지 사이드바에 새 작업실·'광고주로 받음' 프로젝트가 나타나지 않았다.
//   이 신호가 오면 App이 계정 정보(작업실 목록)와 사이드바·날개 목록을 한 번 다시 읽는다 (폴링 없이 일이 생길 때만).
// [누가 쏘나]
//   - 이 탭에서 초대를 수락했을 때 (InviteCard·InvitationPage)
//   - 실시간 'activity' 신호 중 소속을 바꾸는 활동 (내 다른 탭의 수락, 상대가 나를 내보냄·프로젝트 지움 등, core/realtime.ts)

export const MEMBERSHIP_EVENT = 'scenarie:membership-changed';
export const membershipChanged = () => window.dispatchEvent(new Event(MEMBERSHIP_EVENT));

// 소속(어느 작업실·프로젝트에 들어 있나)이나 사이드바 묶음이 바뀌는 활동 (BE activity action 이름 그대로).
// 단계 변경·시안 같은 일상 활동은 넣지 않는다: 그건 열려 있는 화면만 다시 읽으면 된다 (REFRESH_EVENT)
const ACTIONS = new Set([
  'invitation.accepted',
  'member.removed',
  'member.withdrawn',
  'member.role_changed',
  'project.created',
  'project.deleted',
  'project.archived',
  'project.unarchived',
  'project.client_removed',
  'project.client_left', // 광고주가 스스로 나감: 팀 화면의 사람 목록·사이드바도 다시 읽는다
  'workspace.created',
  'workspace.deleted',
  'workspace.restored',
  'workspace.updated',
  'workspace.ownership_transferred',
]);

/** 실시간 활동 action이 소속을 바꾸는 것인지 */
export const isMembershipAction = (action: string): boolean => ACTIONS.has(action);
