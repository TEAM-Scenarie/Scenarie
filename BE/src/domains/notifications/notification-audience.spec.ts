// 앱 안 알림의 받는 사람별 공개 범위·제외 규칙(notification-audience.ts) 단위 테스트
import { canSee, isQuiet, passesWorkspaceLevel, payloadFor } from './notification-audience';

const statusChanged = (extra: object) => ({
  action: 'project.status_changed',
  payload: { before: { status: 'APPROVED' }, after: { status: 'PRODUCTION' }, ...extra },
});

describe('notification-audience', () => {
  it('잦은 활동과 자동 상태 전이는 알림을 만들지 않는다', () => {
    expect(isQuiet({ action: 'delivery.file_added', payload: null })).toBe(true);
    expect(isQuiet(statusChanged({ auto: true, reason: 'delivery.sent' }))).toBe(true);
    expect(isQuiet(statusChanged({}))).toBe(false);
    expect(isQuiet({ action: 'draft_version.approved', payload: null })).toBe(false);
  });

  it('광고주는 광고주에게 보이는 활동만 받는다', () => {
    expect(canSee('CLIENT', { action: 'draft_version.approved', payload: null })).toBe(true);
    expect(canSee('CLIENT', { action: 'project.assignee_added', payload: null })).toBe(false);
    expect(canSee('MEMBER', { action: 'project.assignee_added', payload: null })).toBe(true);
  });

  it('광고주에게는 자동 전이의 팀 내부 이유를 뺀다', () => {
    expect(payloadFor('CLIENT', statusChanged({ auto: true, reason: 'draft.created' }))).toEqual({
      before: { status: 'APPROVED' },
      after: { status: 'PRODUCTION' },
      auto: true,
    });
  });

  it('작업실 알림 단계: MUTE는 모두 막고, MENTIONS는 나를 가리키는 것만', () => {
    expect(passesWorkspaceLevel('ALL', false)).toBe(true);
    expect(passesWorkspaceLevel('MENTIONS', false)).toBe(false);
    expect(passesWorkspaceLevel('MENTIONS', true)).toBe(true);
    expect(passesWorkspaceLevel('MUTE', true)).toBe(false);
  });
});
