-- AlterTable
ALTER TABLE `code_redemptions` ADD COLUMN `workspace_id` BIGINT UNSIGNED NULL;

-- AlterTable
-- 혜택 칸이 생기기 전에 만든 코드(개발 DB의 시험 코드)는 줄 혜택이 정해져 있지 않다. 잠깐 기본값으로 칸을 채운 뒤
-- 기본값을 지우고(코드는 늘 혜택을 정해서 만든다), 그 코드들은 사용 중지해 "0장 혜택"이 새로 등록되지 않게 한다.
-- 이미 등록한 기록은 그대로 둔다 (혜택 없이 등록된 기록, workspace_id NULL)
ALTER TABLE `redeem_codes` ADD COLUMN `benefit_amount` INTEGER UNSIGNED NOT NULL DEFAULT 0,
    ADD COLUMN `benefit_months` INTEGER UNSIGNED NULL,
    ADD COLUMN `benefit_type` ENUM('FREE_IMAGES', 'LIMIT_BOOST', 'PRICE_DISCOUNT') NOT NULL DEFAULT 'FREE_IMAGES';
UPDATE `redeem_codes` SET `disabled_at` = COALESCE(`disabled_at`, CURRENT_TIMESTAMP(3));
ALTER TABLE `redeem_codes` ALTER COLUMN `benefit_amount` DROP DEFAULT,
    ALTER COLUMN `benefit_type` DROP DEFAULT;

-- AlterTable
ALTER TABLE `usage_ledger` ADD COLUMN `free_quantity` INTEGER UNSIGNED NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE `benefit_grants` (
    `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    `public_id` CHAR(26) NOT NULL,
    `workspace_id` BIGINT UNSIGNED NOT NULL,
    `code_id` BIGINT UNSIGNED NOT NULL,
    `redemption_id` BIGINT UNSIGNED NOT NULL,
    `type` ENUM('FREE_IMAGES', 'LIMIT_BOOST', 'PRICE_DISCOUNT') NOT NULL,
    `amount` INTEGER UNSIGNED NOT NULL,
    `months` INTEGER UNSIGNED NULL,
    `remaining` INTEGER UNSIGNED NULL,
    `starts_at` DATETIME(3) NOT NULL,
    `ends_at` DATETIME(3) NULL,
    `revoked_at` DATETIME(3) NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `benefit_grants_public_id_key`(`public_id`),
    UNIQUE INDEX `benefit_grants_redemption_id_key`(`redemption_id`),
    INDEX `benefit_grants_workspace_id_type_idx`(`workspace_id`, `type`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateIndex
CREATE UNIQUE INDEX `code_redemptions_code_id_workspace_id_key` ON `code_redemptions`(`code_id`, `workspace_id`);

-- AddForeignKey
ALTER TABLE `benefit_grants` ADD CONSTRAINT `benefit_grants_workspace_id_fkey` FOREIGN KEY (`workspace_id`) REFERENCES `workspaces`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `benefit_grants` ADD CONSTRAINT `benefit_grants_code_id_fkey` FOREIGN KEY (`code_id`) REFERENCES `redeem_codes`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `benefit_grants` ADD CONSTRAINT `benefit_grants_redemption_id_fkey` FOREIGN KEY (`redemption_id`) REFERENCES `code_redemptions`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

