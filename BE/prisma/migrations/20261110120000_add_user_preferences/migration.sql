-- 개인화 설정 (domains/users/preferences.ts). NULL = 모두 기본값
ALTER TABLE `users` ADD COLUMN `preferences` JSON NULL;
