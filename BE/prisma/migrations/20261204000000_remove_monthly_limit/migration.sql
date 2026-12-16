-- 월 AI 한도를 없앤다: 생성은 크레딧(주간 → 프로모션·운영자 크레딧)과 청구로만 조절한다 (usage.service.ts [월 한도는 없다]).
-- 출시 전이라 옛 값을 옮기지 않고 지운다.

-- 1) 한도 늘림(LIMIT_BOOST) 혜택: 받은 혜택 행을 지우고, 코드의 혜택 목록(JSON)에서도 뺀다.
--    한도 늘림만 있던 프로모션 코드는 혜택이 비어 쓸모가 없으므로 사용 중지한다 (등록하면 아무것도 주지 않게).
DELETE FROM `benefit_grants` WHERE `type` = 'LIMIT_BOOST';
UPDATE `redeem_codes` rc
   SET rc.`benefits` = COALESCE(
         (SELECT JSON_ARRAYAGG(j.v)
            FROM JSON_TABLE(rc.`benefits`, '$[*]' COLUMNS (v JSON PATH '$')) j
           WHERE JSON_UNQUOTE(JSON_EXTRACT(j.v, '$.type')) <> 'LIMIT_BOOST'),
         JSON_ARRAY())
 WHERE JSON_SEARCH(rc.`benefits`, 'one', 'LIMIT_BOOST', NULL, '$[*].type') IS NOT NULL;
UPDATE `redeem_codes`
   SET `disabled_at` = COALESCE(`disabled_at`, CURRENT_TIMESTAMP(3))
 WHERE `kind` = 'PROMO' AND JSON_LENGTH(`benefits`) = 0;
ALTER TABLE `benefit_grants` MODIFY `type` ENUM('FREE_IMAGES', 'PRICE_DISCOUNT', 'CREDIT') NOT NULL;

-- 2) 월 한도·단위 칸 (판 기본값·계정 설정)
ALTER TABLE `plan_entitlements` DROP COLUMN `monthly_limit`, DROP COLUMN `limit_unit`;
ALTER TABLE `users` DROP COLUMN `ai_monthly_image_limit`, DROP COLUMN `ai_limit_unit`;

-- 3) 모델 한도 배수 (모델·버전·원장). 원장 합계 인덱스는 배수 칸을 빼고 다시 만든다
ALTER TABLE `ai_models` DROP COLUMN `limit_weight`;
ALTER TABLE `draft_versions` DROP COLUMN `limit_weight`;
DROP INDEX `usage_ledger_user_type_created_sum_idx` ON `usage_ledger`;
ALTER TABLE `usage_ledger` DROP COLUMN `limit_weight`;
CREATE INDEX `usage_ledger_user_type_created_sum_idx` ON `usage_ledger`(`user_id`, `type`, `created_at`, `project_id`, `quantity`, `free_quantity`, `amount_krw`);

-- 4) 한도 임박 알림 기록
DROP TABLE `usage_alerts`;
