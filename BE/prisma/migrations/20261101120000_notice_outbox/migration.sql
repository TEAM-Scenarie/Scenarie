-- 알림 대기열(outbox) 테이블. 납품 알림(납품·광고주의 결정·리마인더·자동 확정 안내)과 시안 검토 요청 알림을
-- 상태를 바꾸는 트랜잭션과 함께 기록하고, 커밋된 뒤에 작업 큐(Redis)로 넘긴다 (core/infra/queue/notice-outbox.service.ts).
--
-- [왜 필요한가]
--   예전에는 상태를 바꾸는 트랜잭션 안에서, 커밋 전에 회차·종류·받는 사람으로 고정한 작업 ID로 큐에 넣고 30초 뒤에 실행되게 했다.
--   그런데 그 트랜잭션이 큐에 넣은 뒤 커밋에 실패하면 작업만 남는다. 그 사이 다시 시도한 요청이 같은 작업 ID로 넣으면
--   BullMQ가 남은 작업과 합쳐 처음 지연 시각을 그대로 두므로, 남은 작업이 다시 시도한 요청의 커밋보다 먼저 실행되어
--   "아직 바뀌지 않음"을 보고 끝나고(작업 삭제), 뒤이어 커밋된 상태에는 보낼 작업이 없어 알림이 빠졌다.
--   검토 요청 알림은 요청 안에서 바로 보내고 실패하면 로그만 남겨, 다시 보낼 방법이 없었다.
--   이제는 행이 커밋된 경우에만 큐에 들어가고(롤백된 시도는 아무것도 남기지 않는다), 작업 ID가 행마다 달라 다른 시도와 합쳐지지 않는다.
--   큐에 넣지 못했거나(Redis 장애) 넣은 작업이 사라져도 행이 남아 있으므로 주기 점검이 다시 넣는다.
--
-- [외래 키가 없는 이유]
--   행은 알림을 보내고 나면 바로 지우는 짧은 대기열이다. 무엇에 대한 알림인지는 payload의 공개 ID로 가리키고,
--   워커가 보낼 때 그 대상(회차·시안 버전)이 지워졌거나 상태가 바뀌었으면 보내지 않고 행만 지운다.
--   외래 키를 걸면 행을 쓸 때 그 대상 행에 공유 잠금이 걸려, 상태를 바꾸는 트랜잭션의 잠금 순서에 새 행이 끼어든다.
CREATE TABLE `notice_outbox` (
    `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    `public_id` CHAR(26) NOT NULL,
    `queue` VARCHAR(40) NOT NULL,
    `job_name` VARCHAR(40) NOT NULL,
    `payload` JSON NOT NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `notice_outbox_public_id_key`(`public_id`),
    INDEX `notice_outbox_created_at_idx`(`created_at`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
