import { nextReset, weekStart, weeklyRemaining } from './weekly-credit.rules';

// 한국 시간 문자열 → Date
const kst = (s: string) => new Date(`${s}+09:00`);

describe('weekly-credit.rules', () => {
  it('수요일 11:59 KST는 지난주, 12:00은 새 주', () => {
    expect(weekStart(kst('2026-11-18T11:59:59'))).toEqual(kst('2026-11-11T12:00:00'));
    expect(weekStart(kst('2026-11-18T12:00:00'))).toEqual(kst('2026-11-18T12:00:00'));
  });

  it('주 중간(일요일·화요일 밤)은 그 주 수요일 12시부터', () => {
    expect(weekStart(kst('2026-11-15T03:00:00'))).toEqual(kst('2026-11-11T12:00:00'));
    expect(weekStart(kst('2026-11-17T23:59:00'))).toEqual(kst('2026-11-11T12:00:00'));
    expect(nextReset(kst('2026-11-15T03:00:00'))).toEqual(kst('2026-11-18T12:00:00'));
  });

  it('지난주에 쓴 금액은 이번 주에 세지 않는다 (넘어가지 않고 처음으로)', () => {
    const row = { weeklyCreditStart: kst('2026-11-11T12:00:00'), weeklyCreditUsed: 4000 };
    expect(weeklyRemaining(5000, row, kst('2026-11-18T11:00:00'))).toBe(1000);
    expect(weeklyRemaining(5000, row, kst('2026-11-18T12:00:00'))).toBe(5000);
    expect(
      weeklyRemaining(5000, { weeklyCreditStart: null, weeklyCreditUsed: 0 }, new Date()),
    ).toBe(5000);
    expect(
      weeklyRemaining(3000, { ...row, weeklyCreditUsed: 4000 }, kst('2026-11-12T00:00:00')),
    ).toBe(0);
  });
});
