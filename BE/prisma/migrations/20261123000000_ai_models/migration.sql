-- AI 이미지 모델 목록 (운영자가 관리자 웹에서 정하고, 팀원이 시안을 만들 때 고른다). 모델마다 장당 단가·월 한도 배수를 둔다
CREATE TABLE `ai_models` (
    `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    `public_id` CHAR(26) NOT NULL,
    `model` VARCHAR(100) NOT NULL,
    `label` VARCHAR(40) NOT NULL,
    `description` VARCHAR(200) NULL,
    `unit_price_krw` DECIMAL(10, 2) NULL,
    `limit_weight` INTEGER UNSIGNED NOT NULL DEFAULT 1,
    `enabled` BOOLEAN NOT NULL DEFAULT true,
    `is_default` BOOLEAN NOT NULL DEFAULT false,
    `sort_order` INTEGER NOT NULL DEFAULT 0,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updated_at` DATETIME(3) NOT NULL,

    UNIQUE INDEX `ai_models_public_id_key`(`public_id`),
    UNIQUE INDEX `ai_models_model_key`(`model`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci;

-- 버전마다 만들 때 고른 모델·단가·한도 배수를 적어 둔다 (재시도·고쳐서 새로 만들기는 원래 버전 값을 쓴다)
ALTER TABLE `draft_versions`
    ADD COLUMN `image_model` VARCHAR(100) NULL,
    ADD COLUMN `model_label` VARCHAR(40) NULL,
    ADD COLUMN `model_unit_price_krw` DECIMAL(10, 2) NULL,
    ADD COLUMN `limit_weight` INTEGER UNSIGNED NOT NULL DEFAULT 1;

-- 원장에 한도 배수를 남긴다 (한도 합계 = 장수 × 배수). 이번 달 합계를 인덱스만으로 읽게 덮는 인덱스에도 넣는다
ALTER TABLE `usage_ledger` ADD COLUMN `limit_weight` INTEGER UNSIGNED NOT NULL DEFAULT 1;
DROP INDEX `usage_ledger_user_type_created_sum_idx` ON `usage_ledger`;
CREATE INDEX `usage_ledger_user_type_created_sum_idx` ON `usage_ledger`(`user_id`, `type`, `created_at`, `project_id`, `quantity`, `free_quantity`, `amount_krw`, `limit_weight`);
