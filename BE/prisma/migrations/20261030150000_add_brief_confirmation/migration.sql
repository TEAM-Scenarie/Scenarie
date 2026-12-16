-- 광고주의 브리프 확인(합의) 기록. (POST /projects/:pid/brief/versions/:v/confirm)
--   버전 행마다 처음 확인한 광고주(confirmed_by)와 시각(confirmed_at)을 남긴다. 기존 행은 모두 확인 전(NULL).
--   새 버전은 새 행이라 자연히 확인 전 상태로 시작한다.
--   확인한 사용자 행이 지워져도 브리프 기록은 남도록 ON DELETE SET NULL (deliveries.decided_by와 같은 규칙).

-- AlterTable
ALTER TABLE `briefs` ADD COLUMN `confirmed_at` DATETIME(3) NULL,
    ADD COLUMN `confirmed_by` BIGINT UNSIGNED NULL;

-- AddForeignKey
ALTER TABLE `briefs` ADD CONSTRAINT `briefs_confirmed_by_fkey` FOREIGN KEY (`confirmed_by`) REFERENCES `users`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;
