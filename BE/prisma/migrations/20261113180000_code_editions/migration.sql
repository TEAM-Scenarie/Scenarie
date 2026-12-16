-- 제품 키의 판(edition)과 코드 하나에 혜택 여러 개 (redeem-code.service.ts, benefit.rules.ts)

-- AlterTable
-- 1) 새 칸을 먼저 비워 둔 채(NULL 허용) 더하고, 2) 지금 있는 코드의 혜택 하나를 목록 한 칸짜리로 옮긴 뒤,
-- 3) 목록을 필수로 바꾸고 옛 칸을 지운다. 옮기는 동안 값을 잃지 않게 지우기는 맨 마지막에 한다
ALTER TABLE `redeem_codes` ADD COLUMN `edition` ENUM('PRO', 'ENTERPRISE', 'TRIAL') NULL,
    ADD COLUMN `benefits` JSON NULL;
UPDATE `redeem_codes` SET `benefits` = JSON_ARRAY(JSON_OBJECT('type', `benefit_type`, 'amount', `benefit_amount`, 'months', `benefit_months`));
ALTER TABLE `redeem_codes` MODIFY `benefits` JSON NOT NULL,
    DROP COLUMN `benefit_amount`,
    DROP COLUMN `benefit_months`,
    DROP COLUMN `benefit_type`;

-- 등록 1건에 혜택 여러 건: redemption_id의 UNIQUE를 일반 인덱스로 바꾼다.
-- 외래 키(benefit_grants_redemption_id_fkey)가 쓰는 인덱스라, 새 인덱스를 먼저 만들어야 UNIQUE를 지울 수 있다
-- CreateIndex
CREATE INDEX `benefit_grants_redemption_id_idx` ON `benefit_grants`(`redemption_id`);

-- DropIndex
DROP INDEX `benefit_grants_redemption_id_key` ON `benefit_grants`;
