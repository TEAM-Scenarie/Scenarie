-- 개인정보 칸 암호화 (core/common/utils/pii.ts). 칸을 암호문이 들어갈 만큼 넓히고, 탈퇴자 결제 기록에 이메일 색인을 더한다.
-- 기존 행의 값은 서버가 시작할 때 암호화한다 (core/infra/pii-backfill.ts). 색인은 그때 채우므로 여기서는 빈 값으로 둔다
ALTER TABLE `users` MODIFY `phone` VARCHAR(255) NULL;

ALTER TABLE `withdrawn_billing_records`
  MODIFY `email` VARCHAR(512) NOT NULL,
  MODIFY `name` VARCHAR(512) NOT NULL,
  ADD COLUMN `email_index` CHAR(64) NOT NULL DEFAULT '';

ALTER TABLE `withdrawn_billing_records` ALTER COLUMN `email_index` DROP DEFAULT;

CREATE INDEX `withdrawn_billing_records_email_index_idx` ON `withdrawn_billing_records`(`email_index`);
