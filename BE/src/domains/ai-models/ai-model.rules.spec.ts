import { modelUnitPrice } from './ai-model.rules';

describe('modelUnitPrice: 계약 단가 > 모델 단가 > 판·서버 단가, 할인은 모델 단가에도', () => {
  const plan = { unitPriceKrw: 100, unitPriceSource: 'EDITION' as const, discountPercent: 0 };
  it('모델 단가가 있으면 판 단가 대신 모델 단가', () => {
    expect(modelUnitPrice(plan, 220)).toBe(220);
  });
  it('모델 단가가 없으면(NULL) 판 단가', () => {
    expect(modelUnitPrice(plan, null)).toBe(100);
  });
  it('계정 계약 단가가 있으면 모델과 관계없이 계약 단가', () => {
    expect(modelUnitPrice({ ...plan, unitPriceSource: 'ACCOUNT', unitPriceKrw: 50 }, 220)).toBe(50);
  });
  it('단가 할인 혜택은 모델 단가에도 같은 비율로', () => {
    expect(modelUnitPrice({ ...plan, discountPercent: 10 }, 220)).toBe(198);
  });
});
