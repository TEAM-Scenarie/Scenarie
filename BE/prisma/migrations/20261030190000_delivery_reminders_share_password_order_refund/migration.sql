-- 건별 결제·납품·공유 링크 묶음
--   1) 납품 수령 확인 리마인더·자동 수령 확정 (deliveries.reminder_count, auto_accept_at, auto_accepted)
--      기존 SENT 회차는 auto_accept_at이 NULL이라 자동 확정되지 않는다. 납품할 때 광고주에게 기한을 알린 회차만
--      자동 확정한다 (delivery.service.ts send). 리마인더는 기존 회차에도 간다 (reminder_count 0부터).
--   2) 준비 중 회차 폐기: 상태 DISCARDED + discarded_at
--   3) 공유 링크 비밀번호(password_hash)와 자동 취소 이유(revoked_reason)
--      이미 수정 요청된 회차를 가리키는 살아 있는 링크는 지금 취소 처리한다. 이제부터는 수정 요청과 같은 트랜잭션에서
--      취소되므로(share-link.service.ts revokeForDelivery), 기존 행도 같은 상태로 맞춰 목록의 active 표시가 맞게 한다.
--      (열람 시점에도 대상 상태를 다시 보므로 이 UPDATE가 없어도 열리지는 않는다. 활동 기록은 남기지 않는다)
--   4) 주문 환불: 상태 REFUNDED + refunded_at·refund_reason, 운영자 취소·워크스페이스 삭제 정리 사유 cancel_reason

-- AlterTable
ALTER TABLE `deliveries` ADD COLUMN `auto_accept_at` DATETIME(3) NULL,
    ADD COLUMN `auto_accepted` BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN `discarded_at` DATETIME(3) NULL,
    ADD COLUMN `reminder_count` TINYINT UNSIGNED NOT NULL DEFAULT 0,
    MODIFY `status` ENUM('PREPARING', 'SENT', 'ACCEPTED', 'REVISION_REQUESTED', 'DISCARDED') NOT NULL DEFAULT 'PREPARING';

-- AlterTable
ALTER TABLE `orders` ADD COLUMN `cancel_reason` TEXT NULL,
    ADD COLUMN `refund_reason` TEXT NULL,
    ADD COLUMN `refunded_at` DATETIME(3) NULL,
    MODIFY `status` ENUM('REQUESTED', 'QUOTED', 'CONFIRMED', 'PAID', 'CANCELLED', 'REFUNDED') NOT NULL DEFAULT 'REQUESTED';

-- AlterTable
ALTER TABLE `share_links` ADD COLUMN `password_hash` VARCHAR(255) NULL,
    ADD COLUMN `revoked_reason` VARCHAR(40) NULL;

-- CreateIndex
CREATE INDEX `deliveries_status_sent_at_idx` ON `deliveries`(`status`, `sent_at`);

-- 수정 요청된 회차의 살아 있는 공유 링크 정리 (위 3)
UPDATE `share_links` sl
JOIN `deliveries` d ON d.`id` = sl.`delivery_id`
SET sl.`revoked_at` = CURRENT_TIMESTAMP(3), sl.`revoked_reason` = 'DELIVERY_REVISION_REQUESTED'
WHERE d.`status` = 'REVISION_REQUESTED' AND sl.`revoked_at` IS NULL;
