-- AlterTable
ALTER TABLE `files` ADD COLUMN `deleted_by` BIGINT UNSIGNED NULL;

-- AlterTable
ALTER TABLE `workspaces` ADD COLUMN `deleted_by` BIGINT UNSIGNED NULL;

-- CreateTable
CREATE TABLE `error_reports` (
    `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    `fingerprint` CHAR(64) NOT NULL,
    `source` VARCHAR(10) NOT NULL,
    `message` VARCHAR(1000) NOT NULL,
    `stack` TEXT NULL,
    `url` VARCHAR(500) NULL,
    `user_id` BIGINT UNSIGNED NULL,
    `user_agent` VARCHAR(500) NULL,
    `release` VARCHAR(100) NULL,
    `count` INTEGER UNSIGNED NOT NULL DEFAULT 1,
    `first_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `last_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `error_reports_fingerprint_key`(`fingerprint`),
    INDEX `error_reports_last_at_idx`(`last_at`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateIndex
CREATE INDEX `files_deleted_at_idx` ON `files`(`deleted_at`);

-- AddForeignKey
ALTER TABLE `workspaces` ADD CONSTRAINT `workspaces_deleted_by_fkey` FOREIGN KEY (`deleted_by`) REFERENCES `users`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `files` ADD CONSTRAINT `files_deleted_by_fkey` FOREIGN KEY (`deleted_by`) REFERENCES `users`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;
