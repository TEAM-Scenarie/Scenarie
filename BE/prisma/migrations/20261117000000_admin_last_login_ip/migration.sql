-- 관리자 목록에 마지막 로그인 접속 주소를 보여 주기 위한 칸 (기존 행은 NULL = 다음 로그인부터 기록)
ALTER TABLE `admin_users` ADD COLUMN `last_login_ip` VARCHAR(45) NULL;
