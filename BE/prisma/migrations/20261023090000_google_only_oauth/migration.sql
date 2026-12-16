-- 소셜 로그인을 구글만 지원하도록 변경.
-- 카카오·네이버 연결 행을 먼저 지운다 (남아 있으면 ENUM에서 값을 뺄 수 없다).
-- 그 연결만 있던 소셜 전용 계정은 이메일로 비밀번호 찾기를 하거나 같은 이메일의 구글 계정으로 로그인하면 된다.
DELETE FROM `auth_providers` WHERE `provider` IN ('KAKAO', 'NAVER');

-- AlterTable
ALTER TABLE `auth_providers` MODIFY `provider` ENUM('GOOGLE') NOT NULL;
