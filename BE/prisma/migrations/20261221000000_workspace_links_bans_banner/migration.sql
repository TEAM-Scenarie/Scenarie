-- 작업실 초대 링크·차단·배너 (더하기만)
-- AlterTable
ALTER TABLE `workspaces` ADD COLUMN `banner` MEDIUMBLOB NULL;

-- CreateTable
CREATE TABLE `workspace_invite_links` (
    `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    `public_id` CHAR(26) NOT NULL,
    `workspace_id` BIGINT UNSIGNED NOT NULL,
    `code` VARCHAR(16) NOT NULL,
    `created_by` BIGINT UNSIGNED NOT NULL,
    `expires_at` DATETIME(3) NULL,
    `max_uses` INTEGER UNSIGNED NULL,
    `uses` INTEGER UNSIGNED NOT NULL DEFAULT 0,
    `revoked_at` DATETIME(3) NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `workspace_invite_links_public_id_key`(`public_id`),
    UNIQUE INDEX `workspace_invite_links_code_key`(`code`),
    INDEX `workspace_invite_links_workspace_id_created_at_idx`(`workspace_id`, `created_at`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `workspace_bans` (
    `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    `workspace_id` BIGINT UNSIGNED NOT NULL,
    `user_id` BIGINT UNSIGNED NOT NULL,
    `reason` VARCHAR(200) NULL,
    `banned_by` BIGINT UNSIGNED NOT NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `workspace_bans_user_id_idx`(`user_id`),
    UNIQUE INDEX `workspace_bans_workspace_id_user_id_key`(`workspace_id`, `user_id`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `workspace_invite_links` ADD CONSTRAINT `workspace_invite_links_workspace_id_fkey` FOREIGN KEY (`workspace_id`) REFERENCES `workspaces`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `workspace_invite_links` ADD CONSTRAINT `workspace_invite_links_created_by_fkey` FOREIGN KEY (`created_by`) REFERENCES `users`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `workspace_bans` ADD CONSTRAINT `workspace_bans_workspace_id_fkey` FOREIGN KEY (`workspace_id`) REFERENCES `workspaces`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `workspace_bans` ADD CONSTRAINT `workspace_bans_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `workspace_bans` ADD CONSTRAINT `workspace_bans_banned_by_fkey` FOREIGN KEY (`banned_by`) REFERENCES `users`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

