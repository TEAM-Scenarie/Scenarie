-- 관리자 기록 보관 규칙 (개인정보의 안전성 확보조치 기준 제5조③·제8조, 개인정보 보호법 제21조).
--   admin_access_logs          관리자 조회 기록 (누가·언제·어디서·무엇을·누구의 정보를). 2년 보관 (admin-access-log-sweeper.ts)
--   withdrawn_billing_records  탈퇴한 계정의 거래 상대 (분리 보관, 5년)
--   subscriptions.billing_key_enc NULL 허용: 끝난 구독의 결제 수단을 비운다
--   users.suspended_reason     정지 사유 (감사 기록이 유일한 사본이 되지 않게)
--   admin_audit_logs           관리자 행을 지워 '누가'가 사라지지 않게 RESTRICT.
--     고치기·지우기를 DB에서 막는 것은 트리거가 아니라 계정 권한으로 한다: 바이너리 로그가 켜진 MySQL은 SUPER 없는 앱 계정의
--     CREATE TRIGGER를 거절한다(1419). 운영 DB 권한 나누는 법은 문서 be-guide.html '관리자 기록 보호'

-- DropForeignKey
ALTER TABLE `admin_audit_logs` DROP FOREIGN KEY `admin_audit_logs_admin_id_fkey`;

-- AlterTable
ALTER TABLE `subscriptions` MODIFY `billing_key_enc` VARCHAR(512) NULL;

-- AlterTable
ALTER TABLE `users` ADD COLUMN `suspended_reason` VARCHAR(1000) NULL;

-- CreateTable
CREATE TABLE `admin_access_logs` (
    `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    `admin_id` BIGINT UNSIGNED NOT NULL,
    `action` VARCHAR(16) NOT NULL,
    `method` VARCHAR(8) NOT NULL,
    `path` VARCHAR(300) NOT NULL,
    `target_id` VARCHAR(100) NULL,
    `query` JSON NULL,
    `subjects` JSON NULL,
    `status` SMALLINT UNSIGNED NOT NULL,
    `ip` VARCHAR(45) NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `admin_access_logs_created_at_idx`(`created_at`),
    INDEX `admin_access_logs_admin_id_created_at_idx`(`admin_id`, `created_at`),
    INDEX `admin_access_logs_target_id_idx`(`target_id`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `withdrawn_billing_records` (
    `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    `user_public_id` CHAR(26) NOT NULL,
    `email` VARCHAR(255) NOT NULL,
    `name` VARCHAR(100) NOT NULL,
    `invoice_ids` JSON NOT NULL,
    `order_ids` JSON NOT NULL,
    `withdrawn_at` DATETIME(3) NOT NULL,

    INDEX `withdrawn_billing_records_withdrawn_at_idx`(`withdrawn_at`),
    INDEX `withdrawn_billing_records_user_public_id_idx`(`user_public_id`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `admin_audit_logs` ADD CONSTRAINT `admin_audit_logs_admin_id_fkey` FOREIGN KEY (`admin_id`) REFERENCES `admin_users`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `admin_access_logs` ADD CONSTRAINT `admin_access_logs_admin_id_fkey` FOREIGN KEY (`admin_id`) REFERENCES `admin_users`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;


