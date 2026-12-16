-- 판 올리기 차액 청구서 표시 (billing.rules.ts upgradeCharge). null = 보통 결제
ALTER TABLE `invoices` ADD COLUMN `upgrade_to` VARCHAR(16) NULL;
