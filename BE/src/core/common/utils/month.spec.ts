import {
  currentKstMonth,
  DATE_PATTERN,
  kstDateTime,
  kstDayStart,
  kstMonthRange,
  MONTH_PATTERN,
} from './month';

describe('month (KST)', () => {
  it('UTC 전날 15시 이후는 한국 시간으로 다음 날이다', () => {
    expect(currentKstMonth(new Date('2026-09-30T14:59:59Z'))).toBe('2026-09');
    expect(currentKstMonth(new Date('2026-09-30T15:00:00Z'))).toBe('2026-10');
  });

  it('월 범위는 한국 시간 자정 기준이다', () => {
    const { start, end } = kstMonthRange('2026-10');
    expect(start.toISOString()).toBe('2026-09-30T15:00:00.000Z');
    expect(end.toISOString()).toBe('2026-10-31T15:00:00.000Z');
  });

  it('12월은 다음 해 1월 1일에 끝난다', () => {
    expect(kstMonthRange('2026-12').end.toISOString()).toBe('2026-12-31T15:00:00.000Z');
  });

  it('연도 0~99도 1900년대로 바꾸지 않고 입력한 연도 그대로 계산한다', () => {
    const { start, end } = kstMonthRange('0099-12');
    expect(start.toISOString()).toBe('0099-11-30T15:00:00.000Z');
    expect(end.toISOString()).toBe('0099-12-31T15:00:00.000Z');
    expect(kstMonthRange('0000-01').start.toISOString()).toBe('-000001-12-31T15:00:00.000Z');
    expect(kstDayStart('0099-12-31').toISOString()).toBe('0099-12-30T15:00:00.000Z');
    // 월말·연말 넘김도 같은 방식으로 처리한다
    expect(kstDayStart('0099-12-31', 1).toISOString()).toBe('0099-12-31T15:00:00.000Z');
    expect(kstDayStart('2024-02-28', 1).toISOString()).toBe('2024-02-28T15:00:00.000Z');
  });

  it('입력 형식은 연도 2000~9999년만 받는다', () => {
    for (const ok of ['2000-01', '2026-10', '9999-12']) expect(MONTH_PATTERN.test(ok)).toBe(true);
    for (const bad of ['0099-12', '1999-12', '0000-01', '2026-13', '2026-00', '10000-01']) {
      expect(MONTH_PATTERN.test(bad)).toBe(false);
    }
    for (const ok of ['2000-01-01', '9999-12-31']) expect(DATE_PATTERN.test(ok)).toBe(true);
    for (const bad of ['0099-12-31', '1999-12-31', '2026-1-01']) {
      expect(DATE_PATTERN.test(bad)).toBe(false);
    }
    // 허용 범위의 끝(9999-12)이 끝나는 순간도 계산된다
    expect(kstMonthRange('9999-12').end.toISOString()).toBe('9999-12-31T15:00:00.000Z');
  });

  it('시각은 한국 시간 YYYY-MM-DD HH:mm:ss로 적는다 (밀리초 버림, 날짜가 넘어가는 경우 포함)', () => {
    expect(kstDateTime(new Date('2026-10-05T05:03:22.120Z'))).toBe('2026-10-05 14:03:22');
    expect(kstDateTime(new Date('2026-10-31T15:00:00.000Z'))).toBe('2026-11-01 00:00:00');
  });
});
