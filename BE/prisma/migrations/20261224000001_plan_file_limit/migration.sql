-- 판별 '프로젝트마다 자료 수' 한도 (NULL = 제한 없음). 처음 값: FREE 10 · PRO 30 · MAX 50 · ENTERPRISE 제한 없음
ALTER TABLE `plan_entitlements` ADD COLUMN `max_files_per_project` INTEGER UNSIGNED NULL;
UPDATE `plan_entitlements` SET `max_files_per_project` = 10 WHERE `edition` = 'FREE';
UPDATE `plan_entitlements` SET `max_files_per_project` = 30 WHERE `edition` = 'PRO';
UPDATE `plan_entitlements` SET `max_files_per_project` = 50 WHERE `edition` = 'MAX';
