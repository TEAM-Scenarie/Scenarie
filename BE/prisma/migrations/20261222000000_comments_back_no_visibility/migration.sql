-- 시안 버전·납품 회차 의견을 되살리고 공개 범위(팀원만 보기·광고주도 보기)를 없앤다. 의견은 볼 수 있는 참여자 모두가 본다.
-- 20261221000001에서 지운 delivery_comments를 visibility 열 없이 다시 만든다 (이미 적용된 마이그레이션은 고치지 않는다)
ALTER TABLE `draft_comments` DROP COLUMN `visibility`;

-- 납품 회차 의견 (시안 의견 draft_comments와 같은 모양). 새 표만 더한다
-- CreateTable
CREATE TABLE `delivery_comments` (
    `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    `public_id` CHAR(26) NOT NULL,
    `delivery_id` BIGINT UNSIGNED NOT NULL,
    `author_id` BIGINT UNSIGNED NOT NULL,
    `body` TEXT NOT NULL,
    `file_id` BIGINT UNSIGNED NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `deleted_at` DATETIME(3) NULL,

    UNIQUE INDEX `delivery_comments_public_id_key`(`public_id`),
    INDEX `delivery_comments_delivery_id_created_at_idx`(`delivery_id`, `created_at`),
    INDEX `delivery_comments_author_id_idx`(`author_id`),
    INDEX `delivery_comments_file_id_idx`(`file_id`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `delivery_comments` ADD CONSTRAINT `delivery_comments_delivery_id_fkey` FOREIGN KEY (`delivery_id`) REFERENCES `deliveries`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `delivery_comments` ADD CONSTRAINT `delivery_comments_author_id_fkey` FOREIGN KEY (`author_id`) REFERENCES `users`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `delivery_comments` ADD CONSTRAINT `delivery_comments_file_id_fkey` FOREIGN KEY (`file_id`) REFERENCES `files`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

