-- 작업실 배너 기능을 없앤다 (사용자 프로필 배너 users.banner는 그대로). 이미 적용된 20261221000000은 고치지 않는다
ALTER TABLE `workspaces` DROP COLUMN `banner`;
