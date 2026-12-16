-- 친구(friendships)와 슬랙식 접속 상태 설정(users 칸). 지금 접속 중인지는 Redis에만 둔다 (presence.service.ts)
ALTER TABLE `users`
  ADD COLUMN `status_emoji` VARCHAR(16) NULL,
  ADD COLUMN `status_text` VARCHAR(255) NULL,
  ADD COLUMN `status_clear_at` DATETIME(3) NULL,
  ADD COLUMN `away_manual` BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN `dnd_until` DATETIME(3) NULL,
  ADD COLUMN `presence_hidden` BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE `friendships` (
  `user_a_id` BIGINT UNSIGNED NOT NULL,
  `user_b_id` BIGINT UNSIGNED NOT NULL,
  `requester_id` BIGINT UNSIGNED NOT NULL,
  `status` ENUM('PENDING', 'ACCEPTED') NOT NULL DEFAULT 'PENDING',
  `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `accepted_at` DATETIME(3) NULL,
  INDEX `friendships_user_b_id_idx`(`user_b_id`),
  INDEX `friendships_requester_id_created_at_idx`(`requester_id`, `created_at`),
  PRIMARY KEY (`user_a_id`, `user_b_id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
