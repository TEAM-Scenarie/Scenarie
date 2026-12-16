-- UID: 게임처럼 남에게 알려 주고 초대받는 9자리 숫자 (domains/users/uid.ts)
-- 1) 빈 칸으로 먼저 추가한다. 기본값(RAND)을 붙인 채 추가하면 기존 행마다 무작위 값이 들어가 서로 겹칠 수 있어,
--    겹치면 아래 UNIQUE 추가가 실패한다.
ALTER TABLE `users` ADD COLUMN `uid` CHAR(9) NULL;

-- 2) 기존 행 채우기: 100000000 + (id × 1000003 + 271828183) mod 900000000.
--    1000003은 900000000(= 2^8 × 3^2 × 5^8)과 서로소인 소수라, id가 9억보다 작으면 행마다 반드시 다른 값이 나온다 (겹침 없음).
--    값이 id 순서대로 늘어나지 않게 큰 수를 곱해 흩어 둔다. 새 계정은 앱이 crypto 난수로 뽑는다.
UPDATE `users` SET `uid` = CAST(100000000 + MOD(`id` * 1000003 + 271828183, 900000000) AS CHAR(9));

-- 3) NOT NULL + 기본값 + UNIQUE. 기본값은 앱을 거치지 않고 넣는 행(테스트 준비 데이터 등)을 위한 것이다 (schema.prisma User.uid)
ALTER TABLE `users`
    MODIFY `uid` CHAR(9) NOT NULL DEFAULT (cast(floor(100000000 + rand() * 900000000) as char(9)));
CREATE UNIQUE INDEX `users_uid_key` ON `users`(`uid`);

-- UID로 보낸 초대의 받는 사람 (이메일 초대는 NULL). 계정 행은 지우지 않고 탈퇴 처리하므로 SET NULL은 안전장치다
ALTER TABLE `invitations` ADD COLUMN `invitee_user_id` BIGINT UNSIGNED NULL;
ALTER TABLE `invitations` ADD CONSTRAINT `invitations_invitee_user_id_fkey` FOREIGN KEY (`invitee_user_id`) REFERENCES `users`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;
