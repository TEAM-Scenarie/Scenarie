-- 작업실 홈 '최근 소식' 지우기 (나에게만 숨김). 활동 기록 자체는 지우지 않는다
CREATE TABLE `activity_hides` (
    `user_id` BIGINT UNSIGNED NOT NULL,
    `activity_id` BIGINT UNSIGNED NOT NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `activity_hides_activity_id_idx`(`activity_id`),
    PRIMARY KEY (`user_id`, `activity_id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE `activity_feed_clears` (
    `user_id` BIGINT UNSIGNED NOT NULL,
    `workspace_id` BIGINT UNSIGNED NOT NULL,
    `cleared_at` DATETIME(3) NOT NULL,

    INDEX `activity_feed_clears_workspace_id_idx`(`workspace_id`),
    PRIMARY KEY (`user_id`, `workspace_id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

ALTER TABLE `activity_hides` ADD CONSTRAINT `activity_hides_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE `activity_hides` ADD CONSTRAINT `activity_hides_activity_id_fkey` FOREIGN KEY (`activity_id`) REFERENCES `activity_logs`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE `activity_feed_clears` ADD CONSTRAINT `activity_feed_clears_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE `activity_feed_clears` ADD CONSTRAINT `activity_feed_clears_workspace_id_fkey` FOREIGN KEY (`workspace_id`) REFERENCES `workspaces`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
