-- 관리자 공지(관리자 화면에 들어올 때 뜨던 창)를 없애고, 관리자 화면에서 써서 사용자 사이트 홈에 띄우는 사이트 공지로 바꾼다.
-- 출시 전이라 옛 관리자 공지 데이터는 옮기지 않고 지운다.

-- DropForeignKey
ALTER TABLE `admin_notice_dismissals` DROP FOREIGN KEY `admin_notice_dismissals_admin_id_fkey`;

-- DropForeignKey
ALTER TABLE `admin_notice_dismissals` DROP FOREIGN KEY `admin_notice_dismissals_notice_id_fkey`;

-- DropForeignKey
ALTER TABLE `admin_notices` DROP FOREIGN KEY `admin_notices_created_by_id_fkey`;

-- DropTable
DROP TABLE `admin_notice_dismissals`;

-- DropTable
DROP TABLE `admin_notices`;

-- CreateTable
CREATE TABLE `site_notices` (
    `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    `public_id` CHAR(26) NOT NULL,
    `title` VARCHAR(100) NOT NULL,
    `body` TEXT NOT NULL,
    `display` ENUM('BANNER', 'POPUP', 'BOTH') NOT NULL DEFAULT 'BANNER',
    `audience` JSON NOT NULL,
    `starts_at` DATETIME(3) NULL,
    `ends_at` DATETIME(3) NULL,
    `priority` INTEGER NOT NULL DEFAULT 0,
    `dismissible` BOOLEAN NOT NULL DEFAULT true,
    `cta_label` VARCHAR(30) NULL,
    `cta_url` VARCHAR(500) NULL,
    `embeds` JSON NOT NULL,
    `active` BOOLEAN NOT NULL DEFAULT true,
    `created_by_id` BIGINT UNSIGNED NOT NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updated_at` DATETIME(3) NOT NULL,

    UNIQUE INDEX `site_notices_public_id_key`(`public_id`),
    INDEX `site_notices_active_priority_idx`(`active`, `priority`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `site_notice_images` (
    `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    `public_id` CHAR(26) NOT NULL,
    `notice_id` BIGINT UNSIGNED NULL,
    `data` MEDIUMBLOB NOT NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `site_notice_images_public_id_key`(`public_id`),
    INDEX `site_notice_images_notice_id_idx`(`notice_id`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `site_notice_dismissals` (
    `notice_id` BIGINT UNSIGNED NOT NULL,
    `user_id` BIGINT UNSIGNED NOT NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `site_notice_dismissals_user_id_idx`(`user_id`),
    PRIMARY KEY (`notice_id`, `user_id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `site_notices` ADD CONSTRAINT `site_notices_created_by_id_fkey` FOREIGN KEY (`created_by_id`) REFERENCES `admin_users`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `site_notice_images` ADD CONSTRAINT `site_notice_images_notice_id_fkey` FOREIGN KEY (`notice_id`) REFERENCES `site_notices`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `site_notice_dismissals` ADD CONSTRAINT `site_notice_dismissals_notice_id_fkey` FOREIGN KEY (`notice_id`) REFERENCES `site_notices`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `site_notice_dismissals` ADD CONSTRAINT `site_notice_dismissals_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
