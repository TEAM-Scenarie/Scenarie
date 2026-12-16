-- 주간 무료 크레딧을 관리자에서 정한다: 판마다(plan_entitlements, 관리자 요금제 '기본 제공 크레딧')와 계정마다(users). NULL = 다음 단계
ALTER TABLE `plan_entitlements` ADD COLUMN `weekly_credit_krw` INTEGER UNSIGNED NULL;
ALTER TABLE `users` ADD COLUMN `weekly_credit_krw` INTEGER UNSIGNED NULL;
