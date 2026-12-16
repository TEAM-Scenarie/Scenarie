import {
  DEFAULT_PREFERENCES,
  readPreferences,
  wantsEmail,
  workspaceNotifyLevel,
} from './preferences';

describe('개인화 설정 읽기 (preferences.ts)', () => {
  it('저장된 값이 없거나 객체가 아니면 모두 기본값', () => {
    for (const stored of [null, undefined, 'dark', 3, [], true])
      expect(readPreferences(stored)).toEqual(DEFAULT_PREFERENCES);
  });

  it('정해진 값만 받고, 모르는 키와 잘못된 값은 버린다', () => {
    expect(
      readPreferences({ theme: 'dark', text: 'huge', underline: 'yes', wing: false, extra: 1 }),
    ).toEqual({
      ...DEFAULT_PREFERENCES,
      theme: 'dark',
      wing: false,
    });
  });

  it('메일 설정이 없으면 받는다, false로 끈 메일만 받지 않는다', () => {
    expect(wantsEmail(null, 'emailDeliveryReminders')).toBe(true);
    expect(wantsEmail({ emailDeliveryReminders: false }, 'emailDeliveryReminders')).toBe(false);
    expect(wantsEmail({ emailDeliveryReminders: false }, 'emailReviewRequests')).toBe(true);
    expect(wantsEmail({ emailPlanReminders: 'false' }, 'emailPlanReminders')).toBe(true); // 문자열 "false"는 잘못된 값 → 기본값(받음)
  });
  it('알림 끈 프로젝트: 26자 public id만, 겹치면 하나로, 200개까지', () => {
    const id = (n: number) => String(n).padStart(26, '0');
    expect(
      readPreferences({ mutedProjects: [id(1), id(1), 'nope', 3, '0123456789abcdefghjkmnpqrs'] })
        .mutedProjects,
    ).toEqual([id(1)]);
    expect(readPreferences({ mutedProjects: 'x' }).mutedProjects).toEqual([]);
    const many = Array.from({ length: 250 }, (_, i) => id(i));
    expect(readPreferences({ mutedProjects: many }).mutedProjects).toHaveLength(200);
  });
  it('작업실 알림 단계: 26자 id와 MENTIONS·MUTE만 남기고 ALL·잘못된 값은 버린다', () => {
    const id = (n: number) => String(n).padStart(26, '0');
    const p = readPreferences({
      workspaceNotify: {
        [id(1)]: 'MUTE',
        [id(2)]: 'MENTIONS',
        [id(3)]: 'ALL',
        nope: 'MUTE',
        [id(4)]: 'x',
      },
    });
    expect(p.workspaceNotify).toEqual({ [id(1)]: 'MUTE', [id(2)]: 'MENTIONS' });
    expect(workspaceNotifyLevel({ workspaceNotify: { [id(1)]: 'MUTE' } }, id(1))).toBe('MUTE');
    expect(workspaceNotifyLevel({}, id(1))).toBe('ALL');
    expect(readPreferences({ workspaceNotify: [] }).workspaceNotify).toEqual({});
  });
});
