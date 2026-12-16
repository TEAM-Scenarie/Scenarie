import { TRASH_RETENTION_DAYS, trashCutoff, trashDaysLeft } from './trash';

const DAY = 24 * 60 * 60_000;

describe('휴지통 기간 (trash.ts)', () => {
  const now = new Date('2026-11-11T12:00:00.000Z');

  it('되살릴 수 있는 기준 시각은 지금 - 30일', () => {
    expect(trashCutoff(now).getTime()).toBe(now.getTime() - TRASH_RETENTION_DAYS * DAY);
  });

  it('남은 날은 올림이고, 지났으면 0', () => {
    expect(trashDaysLeft(now, now)).toBe(30);
    expect(trashDaysLeft(new Date(now.getTime() - 1), now)).toBe(30); // 방금 지움 → 29.99일 → 30
    expect(trashDaysLeft(new Date(now.getTime() - 29.5 * DAY), now)).toBe(1); // 오늘 정리될 것
    expect(trashDaysLeft(new Date(now.getTime() - 31 * DAY), now)).toBe(0);
  });
});
