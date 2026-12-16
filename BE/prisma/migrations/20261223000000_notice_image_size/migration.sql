-- 공지 그림의 가로·세로 (CLS 방지용으로 응답에 같이 보낸다). 예전 행은 NULL로 두고 읽을 때 채운다
ALTER TABLE `site_notice_images` ADD COLUMN `width` INTEGER NULL, ADD COLUMN `height` INTEGER NULL;
