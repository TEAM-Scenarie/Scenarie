import {
  cleanStatus,
  clearAtFor,
  dndOn,
  dndUntilFor,
  liveStatus,
  presenceOf,
} from './presence.rules';

describe('presence.rules', () => {
  it('presenceOf: 숨김·신호 없음은 오프라인, 직접 자리 비움·idle은 자리 비움', () => {
    const base = { seen: true, active: true, awayManual: false, hidden: false };
    expect(presenceOf(base)).toBe('active');
    expect(presenceOf({ ...base, active: false })).toBe('away');
    expect(presenceOf({ ...base, awayManual: true })).toBe('away');
    expect(presenceOf({ ...base, seen: false })).toBe('offline');
    expect(presenceOf({ ...base, hidden: true })).toBe('offline');
  });

  it('liveStatus: 끝나는 시각이 지나면 없는 것으로 본다', () => {
    const now = new Date('2026-11-20T03:00:00Z');
    const s = {
      statusEmoji: '🎬',
      statusText: '촬영 중',
      statusClearAt: new Date('2026-11-20T04:00:00Z'),
    };
    expect(liveStatus(s, now)?.text).toBe('촬영 중');
    expect(liveStatus({ ...s, statusClearAt: new Date('2026-11-20T02:59:59Z') }, now)).toBeNull();
    expect(
      liveStatus({ statusEmoji: null, statusText: null, statusClearAt: null }, now),
    ).toBeNull();
    expect(liveStatus({ ...s, statusClearAt: null }, now)?.clearAt).toBeNull();
  });

  it('clearAtFor: 오늘 = 한국 자정, 이번 주 = 다음 월요일 0시(한국)', () => {
    // 2026-11-20 금요일 12:00 KST
    const now = new Date('2026-11-20T03:00:00Z');
    expect((clearAtFor('30m', now) as Date).toISOString()).toBe('2026-11-20T03:30:00.000Z');
    expect((clearAtFor('today', now) as Date).toISOString()).toBe('2026-11-20T15:00:00.000Z');
    expect((clearAtFor('week', now) as Date).toISOString()).toBe('2026-11-22T15:00:00.000Z');
    // 일요일 23:00 KST → 그날 자정
    const sun = new Date('2026-11-22T14:00:00Z');
    expect((clearAtFor('week', sun) as Date).toISOString()).toBe('2026-11-22T15:00:00.000Z');
    expect(clearAtFor('never', now)).toBeNull();
    expect(clearAtFor('custom', now, '2026-11-20T02:00:00Z')).toBe('error');
    expect(clearAtFor('custom', now, 'nope')).toBe('error');
    expect((clearAtFor('custom', now, '2026-11-21T00:00:00Z') as Date).toISOString()).toBe(
      '2026-11-21T00:00:00.000Z',
    );
  });

  it('dndUntilFor: 내일까지 = 내일 오전 9시(한국), off = 끄기', () => {
    const now = new Date('2026-11-20T14:30:00Z'); // 23:30 KST
    expect((dndUntilFor('tomorrow', now) as Date).toISOString()).toBe('2026-11-21T00:00:00.000Z');
    expect((dndUntilFor('2h', now) as Date).toISOString()).toBe('2026-11-20T16:30:00.000Z');
    expect(dndUntilFor('off', now)).toBeNull();
    expect(dndOn(new Date('2026-11-20T15:00:00Z'), now)).toBe(true);
    expect(dndOn(new Date('2026-11-20T14:00:00Z'), now)).toBe(false);
    expect(dndOn(null, now)).toBe(false);
  });

  it('cleanStatus: 길이 제한, 빈 값은 지우기', () => {
    expect(cleanStatus('🎬', '  촬영   중 ')).toEqual({ emoji: '🎬', text: '촬영 중' });
    expect(cleanStatus('', '')).toEqual({ emoji: null, text: null });
    expect('error' in cleanStatus('', 'x'.repeat(61))).toBe(true);
    expect('error' in cleanStatus('🎬🎬🎬🎬🎬🎬🎬🎬🎬', '')).toBe(true);
  });
});
