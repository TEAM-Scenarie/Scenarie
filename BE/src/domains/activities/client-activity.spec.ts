// 광고주에게 내보내는 활동 기록에서 자동 상태 전이의 팀 내부 이유를 빼는 규칙(activity-visibility.ts forClientView) 단위 테스트
import { ActivityView } from './activity.model';
import {
  CLIENT_VISIBLE_STATUS_REASONS,
  forClientView,
  isClientVisible,
} from './activity-visibility';

const statusChanged = (reason: string): ActivityView => ({
  id: '1',
  action: 'project.status_changed',
  actor: { userId: 'u', name: '김담당' },
  targetType: 'project',
  payload: { before: { status: 'APPROVED' }, after: { status: 'PRODUCTION' }, auto: true, reason },
  createdAt: '2026-11-01T00:00:00.000Z',
});

describe('forClientView', () => {
  it('팀 내부 동작(준비 중 회차 생성·첫 시안 생성 요청)이 이유인 자동 전이는 reason만 빼고 보낸다', () => {
    for (const reason of ['delivery.created', 'draft.created', 'something.new']) {
      expect(forClientView(statusChanged(reason)).payload).toEqual({
        before: { status: 'APPROVED' },
        after: { status: 'PRODUCTION' },
        auto: true,
      });
    }
  });

  it('광고주가 받는 동작이 이유이면 그대로 둔다', () => {
    for (const reason of CLIENT_VISIBLE_STATUS_REASONS) {
      expect(forClientView(statusChanged(reason))).toEqual(statusChanged(reason));
    }
  });

  it('사람이 바꾼 상태 변경(reason 없음)과 다른 활동은 그대로 둔다', () => {
    const manual: ActivityView = {
      ...statusChanged('x'),
      payload: { before: { status: 'DRAFT' }, after: { status: 'BRIEFING' } },
    };
    expect(forClientView(manual)).toBe(manual);
    const other: ActivityView = {
      ...statusChanged('x'),
      action: 'delivery.closed',
      payload: { reason: 'no_eligible_client' },
    };
    expect(forClientView(other)).toBe(other);
  });
});

describe('isClientVisible: 의견은 payload.shared가 true인 것만 광고주에게', () => {
  it.each(['draft_comment.created', 'delivery_comment.created'])('%s', (action) => {
    expect(isClientVisible({ action, payload: { shared: true } })).toBe(true);
    expect(isClientVisible({ action, payload: { shared: false } })).toBe(false);
    expect(isClientVisible({ action, payload: null })).toBe(false);
  });
});
