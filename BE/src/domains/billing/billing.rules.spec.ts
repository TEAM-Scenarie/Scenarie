// 자동결제 구독 규칙 (billing.rules.ts) 단위 테스트: 결제 기간(한국 시간 달력, 기준일 유지), 다시 시도 일정, 산 날 수, 구매자 키.
// 판 올리기(PRO → MAX) 차액 계산(upgradeCharge)도 여기서 본다 (billing.rules.ts 아래쪽).
import {
  afterFailure,
  customerKeyOf,
  DAY_MS,
  fromLookup,
  nextPeriod,
  nextRetryAt,
  paidDays,
  periodEndAfter,
  RETRY_DAYS,
  upgradeCharge,
} from './billing.rules';

// 한국 시간 벽시계 → UTC Date
const kst = (y: number, m: number, d: number, h = 10) => new Date(Date.UTC(y, m - 1, d, h - 9));

describe('billing.rules', () => {
  describe('periodEndAfter: 기준일 + N개월 (짧은 달은 말일, 다음 달에는 기준일로 돌아온다)', () => {
    const anchor = kst(2027, 1, 31);
    it('1월 31일 시작 → 2월 28일 → 3월 31일 → 4월 30일', () => {
      const feb = periodEndAfter(anchor, anchor);
      expect(feb).toEqual(kst(2027, 2, 28));
      const mar = periodEndAfter(anchor, feb);
      expect(mar).toEqual(kst(2027, 3, 31)); // 앞 끝(2/28)에 1개월을 더했다면 3/28로 당겨졌을 것
      expect(periodEndAfter(anchor, mar)).toEqual(kst(2027, 4, 30));
    });
    it('윤년 2월 29일', () => {
      expect(periodEndAfter(kst(2028, 1, 31), kst(2028, 1, 31))).toEqual(kst(2028, 2, 29));
    });
    it('시각(한국 시간)도 그대로 따른다: 밤 11시 30분 시작은 다음 달 같은 시각', () => {
      const a = new Date(Date.UTC(2027, 4, 15, 14, 30)); // KST 5/15 23:30
      expect(periodEndAfter(a, a)).toEqual(new Date(Date.UTC(2027, 5, 15, 14, 30)));
    });
  });

  describe('nextPeriod', () => {
    const now = kst(2027, 3, 31, 9);
    it('처음 구독: 지금부터 1개월, 지금이 새 기준', () => {
      expect(nextPeriod(null, null, now)).toEqual({
        anchor: now,
        start: now,
        end: kst(2027, 4, 30, 9),
      });
    });
    it('갱신을 미리 함(기간이 아직 안 끝남): 끝에서 이어서, 기준은 그대로', () => {
      const anchor = kst(2027, 1, 31, 10);
      const end = kst(2027, 3, 31, 10);
      expect(nextPeriod(anchor, end, now)).toEqual({
        anchor,
        start: end,
        end: kst(2027, 4, 30, 10),
      });
    });
    it('이미 끝남(다시 시도 중 라이선스가 끊김): 지금부터 새 기준으로 (쓰지 못한 날을 사게 하지 않는다)', () => {
      const anchor = kst(2027, 1, 10);
      const p = nextPeriod(anchor, kst(2027, 3, 10), now);
      expect(p.anchor).toEqual(now);
      expect(p.start).toEqual(now);
    });
  });

  describe('nextRetryAt: 처음 실패한 때부터 1·3·7일, 다 쓰면 null(만료)', () => {
    const since = kst(2027, 6, 1);
    it('일정', () => {
      expect(RETRY_DAYS).toEqual([1, 3, 7]);
      expect(nextRetryAt(since, 0)).toEqual(new Date(since.getTime() + DAY_MS));
      expect(nextRetryAt(since, 1)).toEqual(new Date(since.getTime() + 3 * DAY_MS));
      expect(nextRetryAt(since, 2)).toEqual(new Date(since.getTime() + 7 * DAY_MS));
      expect(nextRetryAt(since, 3)).toBeNull();
    });
  });

  it('paidDays: 기간의 날 수 (라이선스를 그만큼 이어 붙인다)', () => {
    expect(paidDays(kst(2027, 1, 31), kst(2027, 2, 28))).toBe(28);
    expect(paidDays(kst(2027, 2, 28), kst(2027, 3, 31))).toBe(31);
    expect(paidDays(kst(2027, 5, 1), kst(2027, 5, 1))).toBe(1); // 0일 라이선스는 만들지 않는다
  });

  it('customerKeyOf: 같은 계정은 늘 같고, 계정·비밀값이 다르면 다르다. 결제사 형식(2~50자, 영문·숫자·_)', () => {
    const a = customerKeyOf('s'.repeat(32), '01ABCDEFGHJKMNPQRSTVWXYZ00');
    expect(a).toBe(customerKeyOf('s'.repeat(32), '01ABCDEFGHJKMNPQRSTVWXYZ00'));
    expect(a).not.toBe(customerKeyOf('s'.repeat(32), '01ABCDEFGHJKMNPQRSTVWXYZ01'));
    expect(a).not.toBe(customerKeyOf('t'.repeat(32), '01ABCDEFGHJKMNPQRSTVWXYZ00'));
    expect(a).toMatch(/^[A-Za-z0-9_]{2,50}$/);
  });

  describe('fromLookup: 결제사에 다시 물어본 결과 → 청구서 결과', () => {
    const base = { paymentKey: null, approvedAt: null, receiptUrl: null, canceledKrw: 0 };
    it('CANCELED(결제사에서 취소됨)는 거절과 같이 failed: PENDING으로 영영 남지 않고 다시 시도·만료로 이어진다', () => {
      expect(fromLookup({ ...base, status: 'CANCELED' })).toMatchObject({
        kind: 'failed',
        code: 'CANCELED',
      });
    });
    it('FAILED → failed, NOT_FOUND → void, OTHER → unknown, DONE → paid', () => {
      expect(fromLookup({ ...base, status: 'FAILED' }).kind).toBe('failed');
      expect(fromLookup({ ...base, status: 'NOT_FOUND' }).kind).toBe('void');
      expect(fromLookup({ ...base, status: 'OTHER' }).kind).toBe('unknown');
      expect(fromLookup({ ...base, status: 'DONE', paymentKey: 'pk' }).kind).toBe('paid');
    });
  });

  describe('afterFailure: 결제 거절 뒤 구독', () => {
    const now = kst(2027, 6, 1);
    const sub = {
      status: 'ACTIVE' as const,
      cancelAtPeriodEnd: false,
      retryCount: 0,
      pastDueSince: null,
    };
    it('쓰는 중이면 PAST_DUE + 1일 뒤 다시 시도', () => {
      expect(afterFailure(sub, false, now)).toEqual({
        status: 'PAST_DUE',
        pastDueSince: now,
        retryCount: 0,
        nextRetryAt: new Date(now.getTime() + DAY_MS),
      });
    });
    it('해지 예약 중 이미 보낸 갱신 결제가 거절되면 그대로 둔다 (다시 시도로 해지한 사람에게 결제하지 않는다)', () => {
      expect(afterFailure({ ...sub, cancelAtPeriodEnd: true }, false, now)).toEqual({});
    });
    it('해지됨(CANCELED)·첫 결제(INCOMPLETE)는 그대로', () => {
      expect(afterFailure({ ...sub, status: 'CANCELED' }, false, now)).toEqual({});
      expect(afterFailure({ ...sub, status: 'INCOMPLETE' }, false, now)).toEqual({});
    });
    it('다시 시도를 다 쓰면 EXPIRED(결제 수단도 비움), 카드를 바꿔 한 시도는 세지 않는다', () => {
      const due = { ...sub, status: 'PAST_DUE' as const, retryCount: 2, pastDueSince: now };
      expect(afterFailure(due, false, now)).toEqual({
        status: 'EXPIRED',
        retryCount: 3,
        nextRetryAt: null,
        billingKeyEnc: null,
      });
      expect(afterFailure(due, true, now)).toEqual({});
    });
  });
});

describe('upgradeCharge (판 올리기 차액)', () => {
  const start = new Date('2026-11-01T00:00:00Z');
  const end = new Date('2026-12-01T00:00:00Z'); // 30일
  const at = (iso: string) => new Date(iso);

  it('남은 비율만큼 가격 차이를 받고 원 아래는 버린다', () => {
    // 12일 남음: 40,000 × 12/30 = 16,000
    expect(upgradeCharge(50_000, 90_000, start, end, at('2026-11-19T00:00:00Z'))).toEqual({
      amountKrw: 16_000,
      days: 12,
    });
    // 1/3 남음 → 13,333.33… → 13,333 (버림)
    expect(upgradeCharge(50_000, 90_000, start, end, at('2026-11-21T00:00:00Z')).amountKrw).toBe(
      13_333,
    );
  });

  it('기간 시작에 올리면 차액 전부, 끝났으면 0원', () => {
    expect(upgradeCharge(50_000, 90_000, start, end, start)).toEqual({
      amountKrw: 40_000,
      days: 30,
    });
    expect(upgradeCharge(50_000, 90_000, start, end, end)).toEqual({ amountKrw: 0, days: 0 });
    expect(upgradeCharge(50_000, 90_000, start, end, at('2026-12-05T00:00:00Z'))).toEqual({
      amountKrw: 0,
      days: 0,
    });
  });

  it('마지막 날 몇 시간 남으면 남은 날은 1일, 최소 금액보다 작으면 0원', () => {
    const r = upgradeCharge(50_000, 90_000, start, end, at('2026-11-30T23:00:00Z'));
    expect(r.days).toBe(1);
    expect(r.amountKrw).toBe(0); // 40,000 × 1h/720h ≈ 55원 < 100원
  });

  it('같거나 더 싼 판, 길이 0인 기간은 0원', () => {
    expect(upgradeCharge(90_000, 90_000, start, end, start).amountKrw).toBe(0);
    expect(upgradeCharge(90_000, 50_000, start, end, start).amountKrw).toBe(0);
    expect(upgradeCharge(50_000, 90_000, start, start, start).amountKrw).toBe(0);
  });
});
