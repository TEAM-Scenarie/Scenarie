-- 1) 납품 회차의 팀 전용 메모(internal_note)와 납품한 사람(sent_by)
--
-- [팀 전용 메모를 설명(note)과 나누는 이유]
--   note는 광고주에게 보이는 회차 설명이다: 회차 응답(광고주)과 공유 페이지(/shared/:token)가 이 값을 그대로 보여 준다.
--   준비 중(PREPARING)에 팀끼리 적어 둔 메모("보정 2컷 남음", "광고주 통화 내용")를 note에 쓰면 납품하는 순간 광고주에게 보인다.
--   그래서 팀만 보는 메모를 따로 둔다. 광고주 응답·공유 페이지·광고주 메일에는 넣지 않는다 (delivery.model.ts toDeliveryView).
--
-- [납품한 사람을 남기는 이유]
--   광고주의 수령 확인·수정 요청 알림은 회차를 만든 사람에게만 갔다. 만든 사람이 담당자에서 해제됐거나 워크스페이스를 나갔으면
--   아무도 알림을 받지 못했다. 알림 받는 사람을 "만든 사람 + 납품한 사람 + 지금 담당자"로 넓히려고 납품한 사람을 기록한다
--   (delivery-reminder.service.ts teamRecipientIds). 사용자 행은 지우지 않으므로(탈퇴는 표시만) 외래 키는 그대로 유지된다.
ALTER TABLE `deliveries` ADD COLUMN `internal_note` TEXT NULL,
    ADD COLUMN `sent_by` BIGINT UNSIGNED NULL;

ALTER TABLE `deliveries` ADD CONSTRAINT `deliveries_sent_by_fkey` FOREIGN KEY (`sent_by`) REFERENCES `users`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- 2) 중복 요청 방지 기록 (Idempotency-Key 헤더, core/common/idempotency/idempotency.interceptor.ts)
--
-- [왜 필요한가]
--   시안 생성·새 버전·재시도는 AI 사용량을 예약·청구하고, 견적 요청은 주문을 만든다. 버튼을 두 번 누르거나 응답을 받기 전에
--   연결이 끊겨 프론트가 다시 보내면 같은 일이 두 번 일어나 두 번 청구된다. 프론트가 클릭마다 새 키를 만들어 헤더로 보내면,
--   같은 사용자·같은 키로 24시간 안에 다시 온 요청에는 처음 응답을 그대로 돌려주고 일을 다시 하지 않는다.
--
-- [키 원문 대신 해시(key_hash)를 저장하는 이유]
--   이 테이블의 기본 비교 규칙(utf8mb4_unicode_ci)은 대소문자를 가리지 않아, 원문을 그대로 넣으면 "abc"와 "ABC"가 같은 키가 된다.
--   SHA-256 16진수(소문자 64자)로 바꿔 넣으면 글자 그대로 비교되고 길이도 일정하다.
--
-- [외래 키가 없는 이유]
--   행은 비즈니스 트랜잭션 밖에서 짧게 쓰고 지우는 기록이다. 사용자 행을 가리키는 외래 키를 걸면 행을 쓸 때마다 사용자 행에
--   공유 잠금이 걸려, 사용자 행을 배타 잠금으로 잡는 계정 작업(탈퇴·정지 등)과 순서가 얽힌다. 사용자 행은 지우지 않으므로 고아 행도 생기지 않는다.
CREATE TABLE `idempotency_keys` (
    `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    `user_id` BIGINT UNSIGNED NOT NULL,
    `key_hash` CHAR(64) NOT NULL,
    `request_hash` CHAR(64) NOT NULL,
    `status` ENUM('IN_PROGRESS', 'COMPLETED') NOT NULL DEFAULT 'IN_PROGRESS',
    `response_status` SMALLINT UNSIGNED NULL,
    `response_body` JSON NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `expires_at` DATETIME(3) NOT NULL,

    INDEX `idempotency_keys_expires_at_idx`(`expires_at`),
    UNIQUE INDEX `idempotency_keys_user_id_key_hash_key`(`user_id`, `key_hash`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
