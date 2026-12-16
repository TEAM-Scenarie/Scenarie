-- AI 모델 기준 단가: 단가(unit_price_krw)를 비워 두면 이 금액으로 청구한다
ALTER TABLE `ai_models` ADD COLUMN `list_price_krw` DECIMAL(10, 2) NULL;
