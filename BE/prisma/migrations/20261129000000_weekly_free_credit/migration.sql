-- 가입 크레딧(계정마다 한 번 2,500원)을 FREE 주간 무료 크레딧(매주 수요일 12시 KST 초기화)으로 바꾼다.
-- 출시 전이라 옛 가입 크레딧은 남기지 않는다: 남은 잔액에서 받은 만큼 빼고(0 아래로는 내리지 않음) 원장 줄을 지운다.
UPDATE `users` u
  JOIN (SELECT `user_id`, SUM(`amount_krw`) AS amt FROM `credit_ledger` WHERE `source` = 'SIGNUP' GROUP BY `user_id`) s
    ON s.`user_id` = u.`id`
  SET u.`credit_krw` = GREATEST(0, u.`credit_krw` - s.amt);
DELETE FROM `credit_ledger` WHERE `source` = 'SIGNUP';

ALTER TABLE `credit_ledger` MODIFY `source` ENUM('PROMO', 'ADMIN', 'GENERATION') NOT NULL;

ALTER TABLE `users`
  DROP COLUMN `signup_credit_at`,
  ADD COLUMN `weekly_credit_start` DATETIME(3) NULL,
  ADD COLUMN `weekly_credit_used` DECIMAL(12, 2) NOT NULL DEFAULT 0;
