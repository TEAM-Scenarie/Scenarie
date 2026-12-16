-- 월 AI 한도를 장(IMAGES) 또는 원(KRW)으로 정할 수 있게 한다. 기존 값은 모두 장 (지금까지와 같다)
ALTER TABLE `plan_entitlements` ADD COLUMN `limit_unit` ENUM('IMAGES', 'KRW') NOT NULL DEFAULT 'IMAGES';
ALTER TABLE `users` ADD COLUMN `ai_limit_unit` ENUM('IMAGES', 'KRW') NULL;
