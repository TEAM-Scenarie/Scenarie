import { quoteTotals } from './quote.rules';

describe('quoteTotals: 견적서 금액은 서버가 다시 계산한다', () => {
  const items = [
    { name: 'AI 시안 제작', qty: 12, unitPriceKrw: 120 },
    { name: '촬영 1일', qty: 1, unitPriceKrw: 500_000 },
  ];
  it('부가세 포함: 합계 = 줄 금액 합', () => {
    const t = quoteTotals(items, true);
    expect(t.items.map((i) => i.amountKrw)).toEqual([1_440, 500_000]);
    expect(t).toMatchObject({ supplyKrw: 501_440, vatKrw: 0, totalKrw: 501_440 });
  });
  it('부가세 별도: 10%를 원 단위로 반올림해 더한다', () => {
    expect(quoteTotals([{ name: 'x', qty: 3, unitPriceKrw: 335 }], false)).toMatchObject({
      supplyKrw: 1_005,
      vatKrw: 101,
      totalKrw: 1_106,
    });
  });
  it('항목이 없으면 0원', () => {
    expect(quoteTotals([], false)).toMatchObject({ supplyKrw: 0, vatKrw: 0, totalKrw: 0 });
  });
});
