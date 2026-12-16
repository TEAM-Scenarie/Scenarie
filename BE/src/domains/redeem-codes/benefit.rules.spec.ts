import {
  benefitError,
  benefitLabel,
  benefitsError,
  benefitWindow,
  discountedUnitPrice,
  parseBenefits,
  splitFree,
  windowCovers,
} from './benefit.rules';

describe('코드 혜택 규칙 (benefit.rules)', () => {
  it('혜택 숫자 검증: 종류별 범위, 무료 장수에는 기간 없음', () => {
    expect(benefitError({ type: 'FREE_IMAGES', amount: 20, months: null })).toBeNull();
    expect(benefitError({ type: 'FREE_IMAGES', amount: 0, months: null })).not.toBeNull();
    expect(benefitError({ type: 'FREE_IMAGES', amount: 2.5, months: null })).not.toBeNull();
    expect(benefitError({ type: 'FREE_IMAGES', amount: 5, months: 1 })).not.toBeNull();
    // 크레딧(원): 1원~1천만 원, 기간 없음
    expect(benefitError({ type: 'CREDIT', amount: 5000, months: null })).toBeNull();
    expect(benefitError({ type: 'CREDIT', amount: 10_000_001, months: null })).not.toBeNull();
    expect(benefitError({ type: 'CREDIT', amount: 5000, months: 1 })).not.toBeNull();
    expect(benefitError({ type: 'PRICE_DISCOUNT', amount: 50, months: null })).not.toBeNull();
    expect(benefitError({ type: 'PRICE_DISCOUNT', amount: 50, months: 25 })).not.toBeNull();
    expect(benefitError({ type: 'PRICE_DISCOUNT', amount: 100, months: 1 })).toBeNull();
    expect(benefitError({ type: 'PRICE_DISCOUNT', amount: 101, months: 1 })).not.toBeNull();
    expect(benefitError({ type: 'PRICE_DISCOUNT', amount: 0, months: 1 })).not.toBeNull();
  });

  it('혜택 목록 검증: 1~3개, 같은 종류 두 번 금지, 각각 범위', () => {
    const free = { type: 'FREE_IMAGES' as const, amount: 100, months: null };
    const credit = { type: 'CREDIT' as const, amount: 5000, months: null };
    const off = { type: 'PRICE_DISCOUNT' as const, amount: 20, months: 12 };
    expect(benefitsError([free])).toBeNull();
    expect(benefitsError([credit, off, free])).toBeNull();
    expect(benefitsError([])).not.toBeNull();
    expect(benefitsError([free, { ...free, amount: 5 }])).toBe(
      '같은 종류의 혜택은 하나만 넣어 주세요.',
    );
    expect(benefitsError([credit, { ...off, amount: 101 }])).not.toBeNull();
  });

  it('DB의 혜택 칸 읽기: 모양만 보고(옛 0장 코드도 읽힘), 모양이 틀리면 던진다', () => {
    expect(parseBenefits([{ type: 'FREE_IMAGES', amount: 0, months: null, extra: 1 }])).toEqual([
      { type: 'FREE_IMAGES', amount: 0, months: null },
    ]);
    expect(() => parseBenefits({ type: 'FREE_IMAGES' })).toThrow();
    expect(() => parseBenefits([{ type: 'CASH', amount: 1, months: null }])).toThrow();
    expect(() => parseBenefits([{ type: 'PRICE_DISCOUNT', amount: '5', months: 1 }])).toThrow();
  });

  it('사람이 읽는 한 줄', () => {
    expect(benefitLabel({ type: 'FREE_IMAGES', amount: 20, months: null })).toBe(
      '무료 AI 시안 20장',
    );
    expect(benefitLabel({ type: 'CREDIT', amount: 5000, months: null })).toBe('크레딧 5,000원');
    expect(benefitLabel({ type: 'PRICE_DISCOUNT', amount: 30, months: 1 })).toBe(
      '단가 30% 할인 · 1개월',
    );
  });

  it('기간은 한국 시간 달력: 등록한 달 1일 0시부터 months달 뒤 1일 0시까지 (연말을 넘어도)', () => {
    // 2026-11-30 23:30 KST = 14:30Z
    const w = benefitWindow(
      { type: 'PRICE_DISCOUNT', amount: 1, months: 3 },
      new Date('2026-11-30T14:30:00Z'),
    );
    expect(w.startsAt.toISOString()).toBe('2026-10-31T15:00:00.000Z'); // 11월 1일 0시 KST
    expect(w.endsAt?.toISOString()).toBe('2027-01-31T15:00:00.000Z'); // 2027년 2월 1일 0시 KST
    // 2026-11-30 15:30Z = 12월 1일 0:30 KST → 12월부터
    const dec = benefitWindow(
      { type: 'PRICE_DISCOUNT', amount: 1, months: 1 },
      new Date('2026-11-30T15:30:00Z'),
    );
    expect(dec.startsAt.toISOString()).toBe('2026-11-30T15:00:00.000Z');
    expect(dec.endsAt?.toISOString()).toBe('2026-12-31T15:00:00.000Z');
    // 무료 장수는 기간 없음
    const now = new Date();
    expect(benefitWindow({ type: 'FREE_IMAGES', amount: 1, months: null }, now)).toEqual({
      startsAt: now,
      endsAt: null,
    });
  });

  it('기간 안·밖·거둠', () => {
    const g = {
      startsAt: new Date('2026-10-31T15:00:00Z'),
      endsAt: new Date('2026-12-31T15:00:00Z'),
      revokedAt: null,
    };
    expect(windowCovers(g, new Date('2026-10-31T15:00:00Z'))).toBe(true);
    expect(windowCovers(g, new Date('2026-12-31T14:59:59Z'))).toBe(true);
    expect(windowCovers(g, new Date('2026-12-31T15:00:00Z'))).toBe(false);
    expect(windowCovers(g, new Date('2026-10-31T14:59:59Z'))).toBe(false);
    expect(windowCovers({ ...g, revokedAt: new Date() }, new Date('2026-11-15T00:00:00Z'))).toBe(
      false,
    );
  });

  it('할인 단가는 소수 둘째 자리 반올림, 100%면 0원', () => {
    expect(discountedUnitPrice(300, 30)).toBe(210);
    expect(discountedUnitPrice(0.29, 50)).toBe(0.15); // 0.145 → 0.15
    expect(discountedUnitPrice(300, 100)).toBe(0);
    expect(discountedUnitPrice(300, 0)).toBe(300);
  });

  it('확정 장수는 먼저 받은 무료 혜택부터 쓴다', () => {
    const grants = [
      { id: 1n, remaining: 2 },
      { id: 2n, remaining: 0 },
      { id: 3n, remaining: 10 },
    ];
    expect(splitFree(4, grants)).toEqual({
      draws: [
        { id: 1n, take: 2 },
        { id: 3n, take: 2 },
      ],
      free: 4,
    });
    expect(splitFree(15, grants)).toEqual({
      draws: [
        { id: 1n, take: 2 },
        { id: 3n, take: 10 },
      ],
      free: 12,
    });
    expect(splitFree(0, grants)).toEqual({ draws: [], free: 0 });
    expect(splitFree(3, [])).toEqual({ draws: [], free: 0 });
  });
});
