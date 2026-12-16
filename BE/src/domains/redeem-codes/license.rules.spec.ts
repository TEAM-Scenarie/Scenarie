import { addPeriod, currentLicense, periodError, periodLabel, planLicense } from './license.rules';

// 한국 시간 벽시계 → Date (KST = UTC+9)
const kst = (s: string) => new Date(`${s}+09:00`);

describe('addPeriod (한국 시간 달력)', () => {
  it('N개월: 같은 날·같은 시각, 해를 넘겨도', () => {
    expect(addPeriod(kst('2026-11-13T15:30:00.000'), { value: 12, unit: 'month' })).toEqual(
      kst('2027-11-13T15:30:00.000'),
    );
    expect(addPeriod(kst('2026-11-13T00:00:00.000'), { value: 3, unit: 'month' })).toEqual(
      kst('2027-02-13T00:00:00.000'),
    );
  });

  it('그 달에 그날이 없으면 마지막 날로 (1/31 + 1개월 = 2/28, 윤년은 2/29)', () => {
    expect(addPeriod(kst('2027-01-31T10:00:00.000'), { value: 1, unit: 'month' })).toEqual(
      kst('2027-02-28T10:00:00.000'),
    );
    expect(addPeriod(kst('2028-01-31T10:00:00.000'), { value: 1, unit: 'month' })).toEqual(
      kst('2028-02-29T10:00:00.000'),
    );
    expect(addPeriod(kst('2026-08-31T10:00:00.000'), { value: 1, unit: 'month' })).toEqual(
      kst('2026-09-30T10:00:00.000'),
    );
  });

  it('UTC로는 앞 달이지만 한국 시간으로는 다음 달 1일인 시각도 한국 달력으로 센다', () => {
    // 한국 2026-12-01 05:00 = UTC 2026-11-30 20:00. UTC로 계산하면 12/30이 되지만 한국 기준은 2027-01-01
    expect(addPeriod(kst('2026-12-01T05:00:00.000'), { value: 1, unit: 'month' })).toEqual(
      kst('2027-01-01T05:00:00.000'),
    );
    // 한국 1/31 05:00 (UTC로는 1/30) + 1개월 = 한국 2/28
    expect(addPeriod(kst('2027-01-31T05:00:00.000'), { value: 1, unit: 'month' })).toEqual(
      kst('2027-02-28T05:00:00.000'),
    );
  });

  it('N일: 달 끝을 넘어가도 N × 24시간', () => {
    expect(addPeriod(kst('2026-11-20T09:00:00.000'), { value: 14, unit: 'day' })).toEqual(
      kst('2026-12-04T09:00:00.000'),
    );
    expect(addPeriod(kst('2028-02-20T09:00:00.000'), { value: 10, unit: 'day' })).toEqual(
      kst('2028-03-01T09:00:00.000'),
    );
  });
});

describe('planLicense', () => {
  const now = kst('2026-11-13T12:00:00.000');
  const year = { value: 12, unit: 'month' } as const;

  it('라이선스가 없으면 지금부터', () => {
    expect(planLicense(null, 'PRO', year, now)).toEqual({
      startsAt: now,
      endsAt: kst('2027-11-13T12:00:00.000'),
      endLiveNow: false,
    });
  });

  it('같은 판이면 지금 라이선스의 끝에 이어 붙인다', () => {
    const live = { edition: 'PRO' as const, endsAt: kst('2027-03-31T00:00:00.000') };
    expect(planLicense(live, 'PRO', { value: 1, unit: 'month' }, now)).toMatchObject({
      endsAt: kst('2027-04-30T00:00:00.000'),
      endLiveNow: false,
    });
  });

  it('다른 판이면 지금부터 새로, 이전 것은 지금 끝낸다', () => {
    const live = { edition: 'PRO' as const, endsAt: kst('2027-03-31T00:00:00.000') };
    expect(planLicense(live, 'ENTERPRISE', year, now)).toMatchObject({
      startsAt: now,
      endsAt: kst('2027-11-13T12:00:00.000'),
      endLiveNow: true,
    });
    // PRO 중에 MAX를 받으면 바로 MAX
    expect(planLicense(live, 'MAX', year, now)).toMatchObject({ endLiveNow: true });
  });
});

describe('currentLicense', () => {
  const now = kst('2026-11-13T12:00:00.000');
  const row = (edition: 'PRO' | 'MAX', s: string, e: string, revoked?: string) => ({
    edition,
    startsAt: kst(s),
    endsAt: kst(e),
    revokedAt: revoked ? kst(revoked) : null,
  });

  it('겹친 행(연장)은 가장 늦은 끝으로 한 줄', () => {
    expect(
      currentLicense(
        [
          row('PRO', '2026-01-01T00:00:00.000', '2027-01-01T00:00:00.000'),
          row('PRO', '2026-06-01T00:00:00.000', '2028-01-01T00:00:00.000'),
        ],
        now,
      ),
    ).toEqual({
      edition: 'PRO',
      startsAt: kst('2026-01-01T00:00:00.000'),
      endsAt: kst('2028-01-01T00:00:00.000'),
      active: true,
    });
  });

  it('효과 있는 것이 없으면 마지막으로 끝난 것을 active: false로 (끝낸 시각 우선), 없으면 null', () => {
    expect(
      currentLicense(
        [
          row('MAX', '2026-01-01T00:00:00.000', '2026-01-15T00:00:00.000'),
          row(
            'PRO',
            '2026-02-01T00:00:00.000',
            '2027-02-01T00:00:00.000',
            '2026-10-01T00:00:00.000',
          ),
        ],
        now,
      ),
    ).toEqual({
      edition: 'PRO',
      startsAt: kst('2026-02-01T00:00:00.000'),
      endsAt: kst('2026-10-01T00:00:00.000'),
      active: false,
    });
    expect(currentLicense([], now)).toBeNull();
  });
});

it('기간 검사·문구', () => {
  expect(periodLabel({ value: 14, unit: 'day' })).toBe('14일');
  expect(periodLabel({ value: 12, unit: 'month' })).toBe('12개월');
  expect(periodError({ value: 12, unit: 'month' })).toBeNull();
  expect(periodError({ value: 0, unit: 'day' })).toMatch(/1~1095일/);
  expect(periodError({ value: 37, unit: 'month' })).toMatch(/1~36개월/);
});
