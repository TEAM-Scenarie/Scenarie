// 견적서 금액 계산 (순수 함수, quote.rules.spec.ts).
//
// [서버가 다시 계산하는 이유]
//   화면이 보낸 금액·합계를 그대로 저장하면, 화면 버그나 조작된 요청으로 줄 금액과 합계가 서로 안 맞는 견적서가 광고주에게 간다.
//   그래서 항목은 이름·수량·단가만 받고, 줄 금액(수량 × 단가)과 합계는 여기서만 만든다.
//
// [부가세]
//   vatIncluded = true: 단가에 부가세가 들어 있다 → 합계 = 줄 금액 합.
//   vatIncluded = false: 부가세 별도 → 합계 = 줄 금액 합 + 10% (원 단위 반올림). 공급가액·부가세를 따로 보여 준다.

export interface QuoteItemInput {
  name: string;
  qty: number;
  unitPriceKrw: number;
}

export interface QuoteTotals {
  items: (QuoteItemInput & { amountKrw: number })[];
  supplyKrw: number; // 줄 금액 합
  vatKrw: number; // 별도일 때 더하는 부가세 (포함이면 0)
  totalKrw: number;
}

export const VAT_RATE = 0.1;

export function quoteTotals(items: QuoteItemInput[], vatIncluded: boolean): QuoteTotals {
  const lines = items.map((i) => ({ ...i, amountKrw: Math.round(i.qty * i.unitPriceKrw) }));
  const supplyKrw = lines.reduce((sum, l) => sum + l.amountKrw, 0);
  const vatKrw = vatIncluded ? 0 : Math.round(supplyKrw * VAT_RATE);
  return { items: lines, supplyKrw, vatKrw, totalKrw: supplyKrw + vatKrw };
}
