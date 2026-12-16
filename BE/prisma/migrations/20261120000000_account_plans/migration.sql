-- 요금제를 작업실 단위에서 계정(사람) 단위로 옮긴다.
--   판(라이선스)·구독·청구서·결제 안내·코드 혜택·사용량 알림은 계정(user_id)에 붙고, 그 계정이 대표(OWNER)인 작업실 전부에 적용된다.
--   AI 사용량 원장(usage_ledger)은 생성이 일어난 작업실(workspace_id)과 함께 청구 계정(user_id = 예약 때의 대표)을 남겨,
--   한도·청구를 계정 합계로 센다. 월 한도·단가 계약 조건과 체험판(계정마다 한 번)도 users로 옮긴다.
--   출시 전이라 옮길 데이터가 없다(개발 DB를 비운 뒤 적용): 옛 칸을 지우고 새 칸을 만든다 (채워 넣기 없음).
--   테스트 DB처럼 옛 요금제 행이 남아 있는 DB에서도 새 NOT NULL 칸·외래 키가 실패하지 않게, 작업실에 붙어 있던 요금제 행을 먼저 비운다.

DELETE FROM `usage_alerts`;
DELETE FROM `billing_notices`;
DELETE FROM `invoices`;
DELETE FROM `subscriptions`;
DELETE FROM `benefit_grants`;
DELETE FROM `workspace_licenses`;
DELETE FROM `usage_ledger`;

-- DropForeignKey
ALTER TABLE `benefit_grants` DROP FOREIGN KEY `benefit_grants_workspace_id_fkey`;

-- DropForeignKey
ALTER TABLE `billing_notices` DROP FOREIGN KEY `billing_notices_workspace_id_fkey`;

-- DropForeignKey
ALTER TABLE `invoices` DROP FOREIGN KEY `invoices_workspace_id_fkey`;

-- DropForeignKey
ALTER TABLE `subscriptions` DROP FOREIGN KEY `subscriptions_payer_id_fkey`;

-- DropForeignKey
ALTER TABLE `subscriptions` DROP FOREIGN KEY `subscriptions_workspace_id_fkey`;

-- DropForeignKey
ALTER TABLE `usage_alerts` DROP FOREIGN KEY `usage_alerts_workspace_id_fkey`;

-- DropForeignKey
ALTER TABLE `usage_ledger` DROP FOREIGN KEY `usage_ledger_workspace_id_fkey`;

-- DropForeignKey
ALTER TABLE `workspace_licenses` DROP FOREIGN KEY `workspace_licenses_code_id_fkey`;

-- DropForeignKey
ALTER TABLE `workspace_licenses` DROP FOREIGN KEY `workspace_licenses_redemption_id_fkey`;

-- DropForeignKey
ALTER TABLE `workspace_licenses` DROP FOREIGN KEY `workspace_licenses_workspace_id_fkey`;

-- DropIndex
DROP INDEX `benefit_grants_workspace_id_type_idx` ON `benefit_grants`;

-- DropIndex
DROP INDEX `billing_notices_workspace_id_kind_ref_key` ON `billing_notices`;

-- DropIndex
DROP INDEX `code_redemptions_code_id_workspace_id_key` ON `code_redemptions`;

-- DropIndex
DROP INDEX `invoices_workspace_id_created_at_idx` ON `invoices`;

-- DropIndex
DROP INDEX `subscriptions_payer_id_idx` ON `subscriptions`;

-- DropIndex
DROP INDEX `subscriptions_workspace_id_key` ON `subscriptions`;

-- DropIndex
DROP INDEX `usage_alerts_workspace_id_month_threshold_key` ON `usage_alerts`;

-- DropIndex
DROP INDEX `usage_ledger_ws_type_created_sum_idx` ON `usage_ledger`;

-- AlterTable
ALTER TABLE `benefit_grants` DROP COLUMN `workspace_id`,
    ADD COLUMN `user_id` BIGINT UNSIGNED NOT NULL;

-- AlterTable
ALTER TABLE `billing_notices` DROP COLUMN `workspace_id`,
    ADD COLUMN `user_id` BIGINT UNSIGNED NOT NULL;

-- AlterTable
ALTER TABLE `code_redemptions` DROP COLUMN `workspace_id`;

-- AlterTable
ALTER TABLE `invoices` DROP COLUMN `workspace_id`,
    ADD COLUMN `user_id` BIGINT UNSIGNED NOT NULL;

-- AlterTable
ALTER TABLE `subscriptions` DROP COLUMN `payer_id`,
    DROP COLUMN `workspace_id`,
    ADD COLUMN `user_id` BIGINT UNSIGNED NOT NULL;

-- AlterTable
ALTER TABLE `usage_alerts` DROP COLUMN `workspace_id`,
    ADD COLUMN `user_id` BIGINT UNSIGNED NOT NULL;

-- AlterTable
ALTER TABLE `usage_ledger` ADD COLUMN `user_id` BIGINT UNSIGNED NOT NULL;

-- AlterTable
ALTER TABLE `users` ADD COLUMN `ai_image_unit_price_krw` DECIMAL(10, 2) NULL,
    ADD COLUMN `ai_monthly_image_limit` INTEGER NULL,
    ADD COLUMN `trial_granted_at` DATETIME(3) NULL;

-- AlterTable
ALTER TABLE `workspaces` DROP COLUMN `ai_image_unit_price_krw`,
    DROP COLUMN `ai_monthly_image_limit`;

-- DropTable
DROP TABLE `workspace_licenses`;

-- CreateTable
CREATE TABLE `account_licenses` (
    `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    `user_id` BIGINT UNSIGNED NOT NULL,
    `edition` ENUM('PRO', 'ENTERPRISE', 'TRIAL') NOT NULL,
    `source` ENUM('TRIAL', 'KEY', 'ADMIN', 'SUBSCRIPTION') NOT NULL,
    `starts_at` DATETIME(3) NOT NULL,
    `ends_at` DATETIME(3) NOT NULL,
    `code_id` BIGINT UNSIGNED NULL,
    `redemption_id` BIGINT UNSIGNED NULL,
    `note` VARCHAR(500) NULL,
    `revoked_at` DATETIME(3) NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `account_licenses_user_id_ends_at_idx`(`user_id`, `ends_at`),
    INDEX `account_licenses_code_id_idx`(`code_id`),
    INDEX `account_licenses_redemption_id_idx`(`redemption_id`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateIndex
CREATE INDEX `benefit_grants_user_id_type_idx` ON `benefit_grants`(`user_id`, `type`);

-- CreateIndex
CREATE UNIQUE INDEX `billing_notices_user_id_kind_ref_key` ON `billing_notices`(`user_id`, `kind`, `ref`);

-- CreateIndex
CREATE INDEX `invoices_user_id_created_at_idx` ON `invoices`(`user_id`, `created_at`);

-- CreateIndex
CREATE UNIQUE INDEX `subscriptions_user_id_key` ON `subscriptions`(`user_id`);

-- CreateIndex
CREATE UNIQUE INDEX `usage_alerts_user_id_month_threshold_key` ON `usage_alerts`(`user_id`, `month`, `threshold`);

-- CreateIndex
CREATE INDEX `usage_ledger_user_id_created_at_idx` ON `usage_ledger`(`user_id`, `created_at`);

-- CreateIndex
CREATE INDEX `usage_ledger_user_type_created_sum_idx` ON `usage_ledger`(`user_id`, `type`, `created_at`, `project_id`, `quantity`, `free_quantity`, `amount_krw`);

-- AddForeignKey
ALTER TABLE `usage_ledger` ADD CONSTRAINT `usage_ledger_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `usage_alerts` ADD CONSTRAINT `usage_alerts_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `account_licenses` ADD CONSTRAINT `account_licenses_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `account_licenses` ADD CONSTRAINT `account_licenses_code_id_fkey` FOREIGN KEY (`code_id`) REFERENCES `redeem_codes`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `account_licenses` ADD CONSTRAINT `account_licenses_redemption_id_fkey` FOREIGN KEY (`redemption_id`) REFERENCES `code_redemptions`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `benefit_grants` ADD CONSTRAINT `benefit_grants_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `subscriptions` ADD CONSTRAINT `subscriptions_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `invoices` ADD CONSTRAINT `invoices_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `billing_notices` ADD CONSTRAINT `billing_notices_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `usage_ledger` ADD CONSTRAINT `usage_ledger_workspace_id_fkey` FOREIGN KEY (`workspace_id`) REFERENCES `workspaces`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
