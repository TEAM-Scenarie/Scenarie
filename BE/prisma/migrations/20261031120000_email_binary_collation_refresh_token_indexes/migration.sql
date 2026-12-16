-- 이메일 컬럼 비교 규칙 변경 + refresh_tokens 인덱스
--   1) 이메일 컬럼을 글자 그대로 비교하는 규칙(utf8mb4_0900_bin)으로 바꾼다.
--      지금까지의 utf8mb4_unicode_ci는 악센트("í" = "i"), 전각 문자("ｖ" = "v"), 보이지 않는 글자(폭 없는 공백 등)를
--      무시하고 비교한다. 그래서 글자가 다른 두 주소가 "같은 이메일"로 취급됐다.
--        - users.email의 UNIQUE가 비슷한 주소 하나로 다른 진짜 주소의 가입을 막는다
--        - 이메일로 계정을 찾는 곳(로그인, 구글 로그인의 같은 이메일 계정 찾기 등)이 입력과 글자가 다른 계정을 찾는다
--      저장되는 값은 앱에서 이미 한 가지 표기(NFKC + 소문자, core/common/utils/account-email.ts)로 맞추므로,
--      대소문자를 무시할 필요도 없다. 그래서 대소문자까지 글자 그대로 비교하는 _bin 규칙을 쓴다.
--      utf8mb4_bin이 아니라 utf8mb4_0900_bin인 이유: utf8mb4_bin은 뒤쪽 공백을 무시하고 비교한다(PAD SPACE).
--      0900_bin은 공백까지 글자 그대로 비교한다(NO PAD).
--      이미 있는 값은 그대로 둔다. 비교가 더 엄격해지는 쪽이라 UNIQUE 위반이 새로 생기지 않는다.
--      Prisma 스키마에는 컬럼별 비교 규칙을 적는 방법이 없어 이 마이그레이션에만 있다 (schema.prisma User.email 주석).
--      바꾸는 컬럼: users.email, auth_providers.email, email_tokens.new_email(이메일 변경 대상 주소), invitations.email
--   2) refresh_tokens 인덱스 (user_id, revoked_at, expires_at), (family_id, revoked_at, expires_at)
--      요청마다 하는 세션 확인(jwt-auth.guard.ts)과 기기 목록·로그아웃 조회가 폐기된 옛 행을 하나씩 읽지 않게 한다.
--      family_id 단독 인덱스는 새 인덱스의 맨 앞 컬럼과 같아서 지운다.
--      user_id 단독 인덱스는 외래 키(refresh_tokens_user_id_fkey)가 쓰는 인덱스라 Prisma가 남겨 둔다.

-- AlterTable
ALTER TABLE `users` MODIFY `email` VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL;

-- AlterTable
ALTER TABLE `auth_providers` MODIFY `email` VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NULL;

-- AlterTable
ALTER TABLE `email_tokens` MODIFY `new_email` VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NULL;

-- AlterTable
ALTER TABLE `invitations` MODIFY `email` VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL;

-- DropIndex
DROP INDEX `refresh_tokens_family_id_idx` ON `refresh_tokens`;

-- CreateIndex
CREATE INDEX `refresh_tokens_user_id_revoked_at_expires_at_idx` ON `refresh_tokens`(`user_id`, `revoked_at`, `expires_at`);

-- CreateIndex
CREATE INDEX `refresh_tokens_family_id_revoked_at_expires_at_idx` ON `refresh_tokens`(`family_id`, `revoked_at`, `expires_at`);
