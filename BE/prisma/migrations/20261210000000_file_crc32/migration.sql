-- 납품 파일 CRC-32 (#18): 업로드 때 해시와 함께 계산해 두고, 회차 ZIP 이어받기가 앞 파일을 다시 읽지 않게 한다
ALTER TABLE `files` ADD COLUMN `crc32` INTEGER UNSIGNED NULL;
