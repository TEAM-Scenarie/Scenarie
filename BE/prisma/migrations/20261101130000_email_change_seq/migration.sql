-- 이메일 변경 요청의 세대 번호 (auth.service.ts requestEmailChange·deliverChangeEmail)
--   새 변경 요청과 진행 중인 변경을 취소하는 정리(기기 로그아웃, 비밀번호 변경·설정·재설정, 이메일 변경 확인, 탈퇴)에서 1 올린다.
--   확인 메일 작업에 요청할 때의 값을 담고, 워커는 값이 그대로일 때만 링크를 만든다. 그래서 메일 발송이 실패해 다시 시도하는 사이
--   다른 기기에서 로그아웃하면, 다시 시도한 작업이 취소된 요청의 링크를 새로 만들지 않는다.
--   기존 계정은 0에서 시작한다. 이 값이 없는 채로 큐에 남아 있던 작업은 워커가 보내지 않는다 (다시 요청하면 된다).

-- AlterTable
ALTER TABLE `users` ADD COLUMN `email_change_seq` INTEGER NOT NULL DEFAULT 0;
