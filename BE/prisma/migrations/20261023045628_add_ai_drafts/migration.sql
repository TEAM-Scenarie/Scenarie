-- AlterTable
ALTER TABLE `files` ADD COLUMN `draft_version_id` BIGINT UNSIGNED NULL,
    ADD COLUMN `sort_order` INTEGER NULL,
    MODIFY `kind` ENUM('PRODUCT_PHOTO', 'REFERENCE', 'ETC', 'DRAFT_IMAGE') NOT NULL;

-- CreateTable
CREATE TABLE `drafts` (
    `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    `public_id` CHAR(26) NOT NULL,
    `project_id` BIGINT UNSIGNED NOT NULL,
    `title` VARCHAR(100) NOT NULL,
    `status` ENUM('OPEN', 'APPROVED', 'ARCHIVED') NOT NULL DEFAULT 'OPEN',
    `created_by` BIGINT UNSIGNED NOT NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updated_at` DATETIME(3) NOT NULL,

    UNIQUE INDEX `drafts_public_id_key`(`public_id`),
    INDEX `drafts_project_id_status_idx`(`project_id`, `status`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `draft_versions` (
    `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    `public_id` CHAR(26) NOT NULL,
    `draft_id` BIGINT UNSIGNED NOT NULL,
    `version` INTEGER NOT NULL,
    `status` ENUM('QUEUED', 'GENERATING', 'READY', 'FAILED') NOT NULL DEFAULT 'QUEUED',
    `review_status` ENUM('INTERNAL', 'IN_REVIEW', 'CHANGES_REQUESTED', 'APPROVED') NOT NULL DEFAULT 'INTERNAL',
    `instructions` TEXT NULL,
    `prompt` TEXT NOT NULL,
    `brief_version` INTEGER NULL,
    `reference_file_ids` JSON NOT NULL,
    `image_count` INTEGER NOT NULL,
    `source_version_id` BIGINT UNSIGNED NULL,
    `requested_by` BIGINT UNSIGNED NOT NULL,
    `review_requested_at` DATETIME(3) NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updated_at` DATETIME(3) NOT NULL,

    UNIQUE INDEX `draft_versions_public_id_key`(`public_id`),
    UNIQUE INDEX `draft_versions_draft_id_version_key`(`draft_id`, `version`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `generation_jobs` (
    `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    `public_id` CHAR(26) NOT NULL,
    `draft_version_id` BIGINT UNSIGNED NOT NULL,
    `provider` VARCHAR(30) NOT NULL,
    `model` VARCHAR(100) NULL,
    `status` ENUM('QUEUED', 'RUNNING', 'SUCCEEDED', 'FAILED') NOT NULL DEFAULT 'QUEUED',
    `attempts` INTEGER NOT NULL DEFAULT 0,
    `error_code` VARCHAR(50) NULL,
    `error_message` VARCHAR(500) NULL,
    `cost_krw` DECIMAL(12, 2) NULL,
    `usage` JSON NULL,
    `requested_by` BIGINT UNSIGNED NOT NULL,
    `started_at` DATETIME(3) NULL,
    `finished_at` DATETIME(3) NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updated_at` DATETIME(3) NOT NULL,

    UNIQUE INDEX `generation_jobs_public_id_key`(`public_id`),
    INDEX `generation_jobs_draft_version_id_idx`(`draft_version_id`),
    INDEX `generation_jobs_status_created_at_idx`(`status`, `created_at`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `draft_comments` (
    `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    `public_id` CHAR(26) NOT NULL,
    `draft_version_id` BIGINT UNSIGNED NOT NULL,
    `author_id` BIGINT UNSIGNED NOT NULL,
    `body` TEXT NOT NULL,
    `image_index` INTEGER NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `deleted_at` DATETIME(3) NULL,

    UNIQUE INDEX `draft_comments_public_id_key`(`public_id`),
    INDEX `draft_comments_draft_version_id_created_at_idx`(`draft_version_id`, `created_at`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `approvals` (
    `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    `public_id` CHAR(26) NOT NULL,
    `draft_version_id` BIGINT UNSIGNED NOT NULL,
    `approved_by` BIGINT UNSIGNED NOT NULL,
    `note` TEXT NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `approvals_public_id_key`(`public_id`),
    UNIQUE INDEX `approvals_draft_version_id_key`(`draft_version_id`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateIndex
CREATE INDEX `files_draft_version_id_idx` ON `files`(`draft_version_id`);

-- AddForeignKey
ALTER TABLE `files` ADD CONSTRAINT `files_draft_version_id_fkey` FOREIGN KEY (`draft_version_id`) REFERENCES `draft_versions`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `drafts` ADD CONSTRAINT `drafts_project_id_fkey` FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `drafts` ADD CONSTRAINT `drafts_created_by_fkey` FOREIGN KEY (`created_by`) REFERENCES `users`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `draft_versions` ADD CONSTRAINT `draft_versions_draft_id_fkey` FOREIGN KEY (`draft_id`) REFERENCES `drafts`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `draft_versions` ADD CONSTRAINT `draft_versions_source_version_id_fkey` FOREIGN KEY (`source_version_id`) REFERENCES `draft_versions`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `draft_versions` ADD CONSTRAINT `draft_versions_requested_by_fkey` FOREIGN KEY (`requested_by`) REFERENCES `users`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `generation_jobs` ADD CONSTRAINT `generation_jobs_draft_version_id_fkey` FOREIGN KEY (`draft_version_id`) REFERENCES `draft_versions`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `generation_jobs` ADD CONSTRAINT `generation_jobs_requested_by_fkey` FOREIGN KEY (`requested_by`) REFERENCES `users`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `draft_comments` ADD CONSTRAINT `draft_comments_draft_version_id_fkey` FOREIGN KEY (`draft_version_id`) REFERENCES `draft_versions`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `draft_comments` ADD CONSTRAINT `draft_comments_author_id_fkey` FOREIGN KEY (`author_id`) REFERENCES `users`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `approvals` ADD CONSTRAINT `approvals_draft_version_id_fkey` FOREIGN KEY (`draft_version_id`) REFERENCES `draft_versions`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `approvals` ADD CONSTRAINT `approvals_approved_by_fkey` FOREIGN KEY (`approved_by`) REFERENCES `users`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;
