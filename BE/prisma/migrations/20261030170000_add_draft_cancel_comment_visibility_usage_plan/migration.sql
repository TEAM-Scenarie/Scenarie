-- AI 시안·사용량 묶음
--   1) 생성 취소: 버전·작업 상태에 CANCELLED 추가
--      전에는 삭제된 프로젝트의 작업 취소를 FAILED + error_code 'CANCELLED'로 남겼다.
--      이제 error_code 'CANCELLED'는 "사용자가 취소"라는 뜻이라, 기존 행은 상태 CANCELLED + 'PROJECT_DELETED'로 옮긴다.
--      (삭제된 프로젝트의 행이라 고객 화면에는 나오지 않는다. 사용량 예약은 그때 이미 반환되어 원장은 바꾸지 않는다)
--   2) 승인 기록에 고른 이미지 번호 (approvals.image_index, 기존 행은 NULL = 버전 전체 승인)
--   3) 의견 공개 범위 (draft_comments.visibility, 기존 행은 SHARED = 지금까지처럼 광고주에게 보임)
--   4) 워크스페이스별 월 한도·단가 (NULL = 서버 기본값) + 한도 임박 알림 기록 (usage_alerts)

-- AlterTable
ALTER TABLE `approvals` ADD COLUMN `image_index` INTEGER NULL;

-- AlterTable
ALTER TABLE `draft_comments` ADD COLUMN `visibility` ENUM('INTERNAL', 'SHARED') NOT NULL DEFAULT 'SHARED';

-- AlterTable
ALTER TABLE `draft_versions` MODIFY `status` ENUM('QUEUED', 'GENERATING', 'READY', 'FAILED', 'CANCELLED') NOT NULL DEFAULT 'QUEUED';

-- AlterTable
ALTER TABLE `generation_jobs` MODIFY `status` ENUM('QUEUED', 'RUNNING', 'SUCCEEDED', 'FAILED', 'CANCELLED') NOT NULL DEFAULT 'QUEUED';

-- 기존 "삭제된 프로젝트의 작업 취소" 행을 새 상태로 옮긴다 (위 1)
UPDATE `generation_jobs` SET `status` = 'CANCELLED', `error_code` = 'PROJECT_DELETED'
WHERE `status` = 'FAILED' AND `error_code` = 'CANCELLED';

-- 그 작업이 버전의 마지막 생성 작업이면 버전도 CANCELLED로 (더 나중 작업이 있으면 버전 상태는 그 작업이 정한 것)
UPDATE `draft_versions` dv
JOIN `generation_jobs` gj ON gj.`draft_version_id` = dv.`id`
SET dv.`status` = 'CANCELLED'
WHERE dv.`status` = 'FAILED'
  AND gj.`status` = 'CANCELLED'
  AND gj.`id` = (SELECT MAX(g2.`id`) FROM `generation_jobs` g2 WHERE g2.`draft_version_id` = dv.`id`);

-- AlterTable
ALTER TABLE `workspaces` ADD COLUMN `ai_image_unit_price_krw` DECIMAL(10, 2) NULL,
    ADD COLUMN `ai_monthly_image_limit` INTEGER NULL;

-- CreateTable
CREATE TABLE `usage_alerts` (
    `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    `workspace_id` BIGINT UNSIGNED NOT NULL,
    `month` CHAR(7) NOT NULL,
    `threshold` INTEGER NOT NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `usage_alerts_workspace_id_month_threshold_key`(`workspace_id`, `month`, `threshold`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `usage_alerts` ADD CONSTRAINT `usage_alerts_workspace_id_fkey` FOREIGN KEY (`workspace_id`) REFERENCES `workspaces`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
