-- 청구서에 돌려준 금액(refunded_krw)을 둔다. 결제사 화면에서 일부만 환불하면 상태(PAID)만으로는 얼마를 돌려줬는지 알 수 없어서다.
ALTER TABLE `invoices` ADD COLUMN `refunded_krw` INTEGER UNSIGNED NOT NULL DEFAULT 0;

-- 이미 전액 환불(REFUNDED)된 청구서는 결제한 금액 전부를 돌려준 것으로 채운다
UPDATE `invoices` SET `refunded_krw` = `amount_krw` WHERE `status` = 'REFUNDED';
