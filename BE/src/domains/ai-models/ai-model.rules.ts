// AI 모델별 단가 계산 (순수 함수, ai-model.rules.spec.ts).
//
// [장당 단가가 정해지는 순서]  (usage.service.ts reserve·estimateFor가 이 함수로 고른다)
//   1) 계정 계약 단가 (users.ai_image_unit_price_krw, 운영자가 계정별로 정함) — 있으면 모델과 관계없이 이 값
//   2) 고른 모델의 단가 (ai_models.unit_price_krw) — 모델 단가가 없으면(NULL) 다음 단계
//   3) 판 기본 단가 → 서버 기본 단가 (usage.service.ts planOf)
//   그 위에 코드 혜택의 단가 할인(PRICE_DISCOUNT)을 똑같이 적용한다. 계약 단가에는 planFor가 이미 적용해 둔 값을 그대로 쓴다.
import { discountedUnitPrice } from '../redeem-codes/benefit.rules';
import type { UsagePlan } from '../usage/usage.model';

/** 버전에 적어 두는 모델 정보 (draft_versions.image_model·model_label·model_unit_price_krw) */
export interface ModelChoice {
  model: string | null; // 공급사 모델 이름. null = 모델 목록이 비어 서버 기본(AI_IMAGE_MODEL)
  label: string | null;
  unitPriceKrw: number | null; // null = 요금제 단가
}

/** 모델 목록이 비었을 때(또는 모델 정보가 없는 옛 버전): 요금제 단가 */
export const DEFAULT_CHOICE: ModelChoice = {
  model: null,
  label: null,
  unitPriceKrw: null,
};

/** 이 모델로 만들 때의 장당 단가 (파일 상단 [장당 단가가 정해지는 순서]) */
export function modelUnitPrice(
  plan: Pick<UsagePlan, 'unitPriceKrw' | 'unitPriceSource' | 'discountPercent'>,
  modelPrice: number | null,
): number {
  if (modelPrice === null || plan.unitPriceSource === 'ACCOUNT') return plan.unitPriceKrw;
  return discountedUnitPrice(modelPrice, plan.discountPercent);
}
