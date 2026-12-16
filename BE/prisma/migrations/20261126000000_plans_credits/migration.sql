-- 요금제 개편: 체험판(TRIAL) 삭제, MAX 추가 (순서 FREE → PRO → MAX → 기업용). 크레딧(원) 잔액·원장 추가.
-- 출시 전이라 체험판 데이터는 옮기지 않고 지운다 (체험판 라이선스·키·요금제 행·알림 기록)
DELETE FROM `account_licenses` WHERE `edition` = 'TRIAL' OR `source` = 'TRIAL';
DELETE FROM `code_redemptions` WHERE `code_id` IN (SELECT `id` FROM `redeem_codes` WHERE `edition` = 'TRIAL');
DELETE FROM `redeem_codes` WHERE `edition` = 'TRIAL';
DELETE FROM `plan_entitlements` WHERE `edition` = 'TRIAL';
DELETE FROM `billing_notices` WHERE `kind` LIKE 'trial\_%';
UPDATE `subscriptions` SET `edition` = 'PRO' WHERE `edition` = 'TRIAL';

ALTER TABLE `redeem_codes` MODIFY `edition` ENUM('PRO', 'MAX', 'ENTERPRISE') NULL;
ALTER TABLE `account_licenses` MODIFY `edition` ENUM('PRO', 'MAX', 'ENTERPRISE') NOT NULL,
  MODIFY `source` ENUM('KEY', 'ADMIN', 'SUBSCRIPTION') NOT NULL;
ALTER TABLE `subscriptions` MODIFY `edition` ENUM('PRO', 'MAX', 'ENTERPRISE') NOT NULL DEFAULT 'PRO';
ALTER TABLE `plan_entitlements` MODIFY `edition` ENUM('FREE', 'PRO', 'MAX', 'ENTERPRISE') NOT NULL;
INSERT INTO `plan_entitlements` (`edition`) VALUES ('MAX');

ALTER TABLE `benefit_grants` MODIFY `type` ENUM('FREE_IMAGES', 'LIMIT_BOOST', 'PRICE_DISCOUNT', 'CREDIT') NOT NULL;

ALTER TABLE `users` DROP COLUMN `trial_granted_at`,
  ADD COLUMN `credit_krw` DECIMAL(12, 2) NOT NULL DEFAULT 0,
  ADD COLUMN `signup_credit_at` DATETIME(3) NULL;
ALTER TABLE `usage_ledger` ADD COLUMN `credit_krw` DECIMAL(12, 2) NOT NULL DEFAULT 0;

CREATE TABLE `credit_ledger` (
    `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    `user_id` BIGINT UNSIGNED NOT NULL,
    `source` ENUM('SIGNUP', 'PROMO', 'ADMIN', 'GENERATION') NOT NULL,
    `amount_krw` DECIMAL(12, 2) NOT NULL,
    `balance_krw` DECIMAL(12, 2) NOT NULL,
    `reason` VARCHAR(200) NULL,
    `generation_job_id` BIGINT UNSIGNED NULL,
    `actor` VARCHAR(100) NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `credit_ledger_generation_job_id_key`(`generation_job_id`),
    INDEX `credit_ledger_user_id_created_at_idx`(`user_id`, `created_at`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

ALTER TABLE `credit_ledger` ADD CONSTRAINT `credit_ledger_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
