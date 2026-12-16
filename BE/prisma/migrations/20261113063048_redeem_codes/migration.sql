-- CreateTable
CREATE TABLE `redeem_codes` (
    `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    `code` VARCHAR(32) NOT NULL,
    `kind` ENUM('PROMO', 'KEY') NOT NULL,
    `note` VARCHAR(500) NOT NULL,
    `max_uses` INTEGER UNSIGNED NULL,
    `used_count` INTEGER UNSIGNED NOT NULL DEFAULT 0,
    `expires_at` DATETIME(3) NULL,
    `disabled_at` DATETIME(3) NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `redeem_codes_code_key`(`code`),
    INDEX `redeem_codes_kind_created_at_idx`(`kind`, `created_at`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `code_redemptions` (
    `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    `code_id` BIGINT UNSIGNED NOT NULL,
    `user_id` BIGINT UNSIGNED NOT NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `code_redemptions_user_id_created_at_idx`(`user_id`, `created_at`),
    UNIQUE INDEX `code_redemptions_code_id_user_id_key`(`code_id`, `user_id`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `code_redemptions` ADD CONSTRAINT `code_redemptions_code_id_fkey` FOREIGN KEY (`code_id`) REFERENCES `redeem_codes`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;
