-- 프로필 사진: 128x128 WebP 몇 KB (domains/workspaces/workspace-icon.ts makeIcon)
ALTER TABLE `users` ADD COLUMN `avatar` BLOB NULL;
