-- 프로필 카드 배경: 색(#rrggbb) 또는 사진(960x320 WebP)
ALTER TABLE `users` ADD COLUMN `banner_color` CHAR(7) NULL, ADD COLUMN `banner` MEDIUMBLOB NULL;
