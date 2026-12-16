-- Scenarié는 촬영을 맡지 않는다: 작업실이 Scenarié에 촬영을 맡기던 주문(orders)을 없애고,
-- 제작팀이 광고주에게 보내는 견적서(project_quotes)를 둔다. 출시 전이라 주문 데이터는 옮기지 않는다
-- DropForeignKey
ALTER TABLE `orders` DROP FOREIGN KEY `orders_confirmed_by_fkey`;

-- DropForeignKey
ALTER TABLE `orders` DROP FOREIGN KEY `orders_project_id_fkey`;

-- DropForeignKey
ALTER TABLE `orders` DROP FOREIGN KEY `orders_requested_by_fkey`;

-- DropForeignKey
ALTER TABLE `orders` DROP FOREIGN KEY `orders_workspace_id_fkey`;

-- AlterTable
ALTER TABLE `withdrawn_billing_records` DROP COLUMN `order_ids`;

-- DropTable
DROP TABLE `orders`;

-- CreateTable
CREATE TABLE `project_quotes` (
    `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    `project_id` BIGINT UNSIGNED NOT NULL,
    `title` VARCHAR(200) NOT NULL,
    `items` JSON NOT NULL,
    `note` TEXT NULL,
    `vat_included` BOOLEAN NOT NULL DEFAULT true,
    `total_krw` DECIMAL(14, 0) NOT NULL,
    `updated_by` BIGINT UNSIGNED NULL,
    `sent_at` DATETIME(3) NULL,
    `sent_by` BIGINT UNSIGNED NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updated_at` DATETIME(3) NOT NULL,

    UNIQUE INDEX `project_quotes_project_id_key`(`project_id`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `project_quotes` ADD CONSTRAINT `project_quotes_project_id_fkey` FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

