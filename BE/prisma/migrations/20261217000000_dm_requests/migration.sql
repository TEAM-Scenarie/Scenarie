-- 쪽지 요청: 같이 일하지 않는 사람이 UID로 먼저 보낸 묶음 (받는 사람 id, 거절 시각). 기존 묶음은 모두 보통 묶음(NULL)
ALTER TABLE `direct_threads`
  ADD COLUMN `request_to` BIGINT UNSIGNED NULL,
  ADD COLUMN `request_declined_at` DATETIME(3) NULL;
