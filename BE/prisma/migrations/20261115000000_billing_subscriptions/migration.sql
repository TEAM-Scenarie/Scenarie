-- 자동결제 구독(토스페이먼츠 빌링): 판별 월 가격 칸, 라이선스 출처 SUBSCRIPTION, 구독·청구서 표.
-- 더하기만 한다 (지우는 칸·표 없음). 월 가격은 모두 NULL(= 팔지 않음)로 시작한다: 운영자가 관리자 화면 '요금제'에서 정하기 전에는
-- 아무도 결제할 수 없다 (가격을 지어내 넣지 않는다).

-- AlterTable
ALTER TABLE `plan_entitlements` ADD COLUMN `monthly_price_krw` INTEGER UNSIGNED NULL;

-- AlterTable
ALTER TABLE `workspace_licenses` MODIFY `source` ENUM('TRIAL', 'KEY', 'ADMIN', 'SUBSCRIPTION') NOT NULL DEFAULT 'KEY';

-- CreateTable
CREATE TABLE `subscriptions` (
    `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    `public_id` CHAR(26) NOT NULL,
    `workspace_id` BIGINT UNSIGNED NOT NULL,
    `edition` ENUM('PRO', 'ENTERPRISE', 'TRIAL') NOT NULL DEFAULT 'PRO',
    `status` ENUM('INCOMPLETE', 'ACTIVE', 'PAST_DUE', 'CANCELED', 'EXPIRED') NOT NULL,
    `price_krw` INTEGER UNSIGNED NOT NULL,
    `anchor_at` DATETIME(3) NULL,
    `current_period_start` DATETIME(3) NULL,
    `current_period_end` DATETIME(3) NULL,
    `cancel_at_period_end` BOOLEAN NOT NULL DEFAULT false,
    `canceled_at` DATETIME(3) NULL,
    `past_due_since` DATETIME(3) NULL,
    `retry_count` INTEGER UNSIGNED NOT NULL DEFAULT 0,
    `next_retry_at` DATETIME(3) NULL,
    `billing_key_enc` VARCHAR(512) NOT NULL,
    `customer_key` VARCHAR(64) NOT NULL,
    `card_company` VARCHAR(40) NULL,
    `card_last4` VARCHAR(4) NULL,
    `payer_id` BIGINT UNSIGNED NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updated_at` DATETIME(3) NOT NULL,

    UNIQUE INDEX `subscriptions_public_id_key`(`public_id`),
    UNIQUE INDEX `subscriptions_workspace_id_key`(`workspace_id`),
    INDEX `subscriptions_status_current_period_end_idx`(`status`, `current_period_end`),
    INDEX `subscriptions_status_next_retry_at_idx`(`status`, `next_retry_at`),
    INDEX `subscriptions_payer_id_idx`(`payer_id`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `invoices` (
    `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    `public_id` CHAR(26) NOT NULL,
    `subscription_id` BIGINT UNSIGNED NOT NULL,
    `workspace_id` BIGINT UNSIGNED NOT NULL,
    `period_start` DATETIME(3) NOT NULL,
    `period_end` DATETIME(3) NOT NULL,
    `amount_krw` INTEGER UNSIGNED NOT NULL,
    `status` ENUM('PENDING', 'PAID', 'FAILED', 'CANCELED', 'REFUNDED') NOT NULL,
    `payment_key` VARCHAR(200) NULL,
    `failure_code` VARCHAR(64) NULL,
    `failure_reason` VARCHAR(500) NULL,
    `receipt_url` VARCHAR(500) NULL,
    `paid_at` DATETIME(3) NULL,
    `refunded_at` DATETIME(3) NULL,
    `refund_reason` VARCHAR(1000) NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `invoices_public_id_key`(`public_id`),
    INDEX `invoices_subscription_id_created_at_idx`(`subscription_id`, `created_at`),
    INDEX `invoices_workspace_id_created_at_idx`(`workspace_id`, `created_at`),
    INDEX `invoices_status_created_at_idx`(`status`, `created_at`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `subscriptions` ADD CONSTRAINT `subscriptions_workspace_id_fkey` FOREIGN KEY (`workspace_id`) REFERENCES `workspaces`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `subscriptions` ADD CONSTRAINT `subscriptions_payer_id_fkey` FOREIGN KEY (`payer_id`) REFERENCES `users`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `invoices` ADD CONSTRAINT `invoices_subscription_id_fkey` FOREIGN KEY (`subscription_id`) REFERENCES `subscriptions`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `invoices` ADD CONSTRAINT `invoices_workspace_id_fkey` FOREIGN KEY (`workspace_id`) REFERENCES `workspaces`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

