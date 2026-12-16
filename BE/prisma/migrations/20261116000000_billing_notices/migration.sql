-- 요금제·결제 안내를 한 번만 보내기 위한 기록 (domains/billing/billing-notice.service.ts). 더하기만 한다.

-- CreateTable
CREATE TABLE `billing_notices` (
    `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    `workspace_id` BIGINT UNSIGNED NOT NULL,
    `kind` VARCHAR(40) NOT NULL,
    `ref` VARCHAR(64) NOT NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `billing_notices_workspace_id_kind_ref_key`(`workspace_id`, `kind`, `ref`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `billing_notices` ADD CONSTRAINT `billing_notices_workspace_id_fkey` FOREIGN KEY (`workspace_id`) REFERENCES `workspaces`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

