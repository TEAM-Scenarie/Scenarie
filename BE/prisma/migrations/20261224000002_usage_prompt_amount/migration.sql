-- 자료 프롬프트 변환 AI(글 모델) 금액: 확정 행의 청구 금액(amount_krw)에 포함되고, 따로도 남긴다
ALTER TABLE `usage_ledger` ADD COLUMN `prompt_amount_krw` DECIMAL(12, 2) NOT NULL DEFAULT 0;
