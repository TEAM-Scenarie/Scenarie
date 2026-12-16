-- 프로필: 계정 별명·직함·소개·연락처 더 두기 (domains/users/profile.ts), 작업실 별명
ALTER TABLE `users`
  ADD COLUMN `nickname` VARCHAR(30) NULL,
  ADD COLUMN `title` VARCHAR(50) NULL,
  ADD COLUMN `bio` VARCHAR(300) NULL,
  ADD COLUMN `contacts` JSON NULL;

ALTER TABLE `workspace_members` ADD COLUMN `nickname` VARCHAR(30) NULL;
