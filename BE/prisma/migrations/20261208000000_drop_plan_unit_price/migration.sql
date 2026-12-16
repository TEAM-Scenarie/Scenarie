-- 판(요금제)마다 장당 단가를 없앤다. 단가는 계정 계약 단가 → 모델 단가 → 모델 기준 단가 순서로 정한다 (ai-model.rules.ts).
-- 모든 모델에 기준 단가가 있어 이 칸은 청구에 쓰이지 않았고, 관리자 화면만 헷갈리게 했다.

-- AlterTable
ALTER TABLE `plan_entitlements` DROP COLUMN `unit_price_krw`;
