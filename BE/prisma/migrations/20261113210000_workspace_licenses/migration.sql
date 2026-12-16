-- 제품 키 = 라이선스 (판 + 기간). 키는 더는 혜택을 주지 않고, 등록하면 작업실 라이선스(workspace_licenses)가 생긴다
-- (domains/redeem-codes/license.rules.ts, redeem-code.service.ts). 더하기만 하고 지우는 칸·표는 없다.

-- AlterTable
ALTER TABLE `redeem_codes` ADD COLUMN `period_unit` ENUM('DAY', 'MONTH') NULL,
    ADD COLUMN `period_value` INTEGER UNSIGNED NULL;

-- CreateTable
CREATE TABLE `workspace_licenses` (
    `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    `workspace_id` BIGINT UNSIGNED NOT NULL,
    `edition` ENUM('PRO', 'ENTERPRISE', 'TRIAL') NOT NULL,
    `starts_at` DATETIME(3) NOT NULL,
    `ends_at` DATETIME(3) NOT NULL,
    `code_id` BIGINT UNSIGNED NOT NULL,
    `redemption_id` BIGINT UNSIGNED NOT NULL,
    `revoked_at` DATETIME(3) NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `workspace_licenses_workspace_id_ends_at_idx`(`workspace_id`, `ends_at`),
    INDEX `workspace_licenses_code_id_idx`(`code_id`),
    INDEX `workspace_licenses_redemption_id_idx`(`redemption_id`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `workspace_licenses` ADD CONSTRAINT `workspace_licenses_workspace_id_fkey` FOREIGN KEY (`workspace_id`) REFERENCES `workspaces`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `workspace_licenses` ADD CONSTRAINT `workspace_licenses_code_id_fkey` FOREIGN KEY (`code_id`) REFERENCES `redeem_codes`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `workspace_licenses` ADD CONSTRAINT `workspace_licenses_redemption_id_fkey` FOREIGN KEY (`redemption_id`) REFERENCES `code_redemptions`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;


-- 데이터 고침: 지금 있는 제품 키에 판별 기본 기간을 넣고 혜택 목록을 비운다 (관리자 화면 editionPresets.ts의 [임시] 기본값과 같다).
-- 체험판 14일, PRO·기업용 12개월. 판이 없는 옛 키(edition NULL)는 기간도 비워 둔다: 등록하면 400 INVALID_CODE로 막힌다.
-- 이미 키로 받은 혜택(benefit_grants)은 손대지 않는다: 받은 쪽 기록이고, 거두려면 운영자가 관리자 화면에서 거둔다.
UPDATE `redeem_codes` SET `period_value` = 14, `period_unit` = 'DAY', `benefits` = JSON_ARRAY()
  WHERE `kind` = 'KEY' AND `edition` = 'TRIAL';
UPDATE `redeem_codes` SET `period_value` = 12, `period_unit` = 'MONTH', `benefits` = JSON_ARRAY()
  WHERE `kind` = 'KEY' AND `edition` IN ('PRO', 'ENTERPRISE');
UPDATE `redeem_codes` SET `benefits` = JSON_ARRAY() WHERE `kind` = 'KEY' AND `edition` IS NULL;
