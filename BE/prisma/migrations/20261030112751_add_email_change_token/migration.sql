-- 이메일 주소 변경(새 주소로 보내는 1회용 확인 링크)을 위해 email_tokens를 확장한다.
--   purpose에 CHANGE_EMAIL 추가, 확인되면 바꿀 주소를 new_email에 저장 (다른 목적의 토큰은 NULL).
--   ENUM에 값을 더하기만 하므로 기존 행은 그대로 유효하다.

-- AlterTable
ALTER TABLE `email_tokens` ADD COLUMN `new_email` VARCHAR(255) NULL,
    MODIFY `purpose` ENUM('VERIFY_EMAIL', 'RESET_PASSWORD', 'CHANGE_EMAIL') NOT NULL;
