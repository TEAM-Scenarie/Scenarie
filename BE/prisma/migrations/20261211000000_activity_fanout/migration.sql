-- 활동 기록의 알림 나누기를 트랜잭션 밖으로 (#16). 이미 있는 기록은 알림을 나눈 것으로 본다 (다시 나누면 알림이 두 번 생긴다)
ALTER TABLE `activity_logs` ADD COLUMN `notified_at` DATETIME(3) NULL;
UPDATE `activity_logs` SET `notified_at` = `created_at`;
CREATE INDEX `activity_logs_notified_at_idx` ON `activity_logs`(`notified_at`);
