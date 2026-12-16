-- 사용자 사이 쪽지·차단·쪽지 신고 (schema.prisma "사용자 사이 쪽지")
CREATE TABLE `direct_threads` (
    `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    `public_id` CHAR(26) NOT NULL,
    `user_a_id` BIGINT UNSIGNED NOT NULL,
    `user_b_id` BIGINT UNSIGNED NOT NULL,
    `a_read_at` DATETIME(3) NULL,
    `b_read_at` DATETIME(3) NULL,
    `last_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `direct_threads_public_id_key`(`public_id`),
    INDEX `direct_threads_user_a_id_last_at_idx`(`user_a_id`, `last_at`),
    INDEX `direct_threads_user_b_id_last_at_idx`(`user_b_id`, `last_at`),
    UNIQUE INDEX `direct_threads_user_a_id_user_b_id_key`(`user_a_id`, `user_b_id`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE `direct_messages` (
    `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    `public_id` CHAR(26) NOT NULL,
    `thread_id` BIGINT UNSIGNED NOT NULL,
    `sender_id` BIGINT UNSIGNED NOT NULL,
    `body` TEXT NOT NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `deleted_at` DATETIME(3) NULL,
    `hidden_at` DATETIME(3) NULL,

    UNIQUE INDEX `direct_messages_public_id_key`(`public_id`),
    INDEX `direct_messages_thread_id_id_idx`(`thread_id`, `id`),
    INDEX `direct_messages_sender_id_created_at_idx`(`sender_id`, `created_at`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE `user_blocks` (
    `blocker_id` BIGINT UNSIGNED NOT NULL,
    `blocked_id` BIGINT UNSIGNED NOT NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `user_blocks_blocked_id_idx`(`blocked_id`),
    PRIMARY KEY (`blocker_id`, `blocked_id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE `message_reports` (
    `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    `public_id` CHAR(26) NOT NULL,
    `message_id` BIGINT UNSIGNED NOT NULL,
    `thread_id` BIGINT UNSIGNED NOT NULL,
    `reporter_id` BIGINT UNSIGNED NOT NULL,
    `target_id` BIGINT UNSIGNED NOT NULL,
    `reason` ENUM('SPAM', 'ABUSE', 'SCAM', 'OTHER') NOT NULL,
    `memo` VARCHAR(500) NULL,
    `snapshot` TEXT NOT NULL,
    `status` ENUM('NEW', 'RESOLVED', 'DISMISSED') NOT NULL DEFAULT 'NEW',
    `note` VARCHAR(1000) NULL,
    `handled_by` BIGINT UNSIGNED NULL,
    `handled_at` DATETIME(3) NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `message_reports_public_id_key`(`public_id`),
    INDEX `message_reports_status_created_at_idx`(`status`, `created_at`),
    UNIQUE INDEX `message_reports_message_id_reporter_id_key`(`message_id`, `reporter_id`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
