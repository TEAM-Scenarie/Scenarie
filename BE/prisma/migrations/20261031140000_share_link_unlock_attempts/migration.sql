-- 공유 링크 비밀번호 확인 실패 기록을 DB에 둔다 (share-link.service.ts unlock)
--   지금까지는 서버 메모리에 15분 단위로만 세어서, 재시작하거나 서버가 여러 대면 다시 0부터였고,
--   한 사람이 맞히면 다른 사람이 틀린 기록까지 지워졌다. 이제 링크마다 틀린 횟수를 링크가 살아 있는 동안 누적하고,
--   10번마다 막는 시간을 늘려(15분부터 두 배씩, 최대 24시간) 짧은 비밀번호도 링크 유효 기간 안에 다 대입해 볼 수 없게 한다.
--   기존 링크는 0회·막히지 않음에서 시작한다.

-- AlterTable
ALTER TABLE `share_links` ADD COLUMN `unlock_blocked_until` DATETIME(3) NULL,
    ADD COLUMN `unlock_failures` INTEGER NOT NULL DEFAULT 0;
