-- 성능 인덱스 보강 (#21, #19). 모두 읽기 경로 인덱스라 데이터는 바뀌지 않는다.
-- 안 읽은 알림 인덱스는 created_at을 더한 새 인덱스를 먼저 만들고 예전 것을 지운다
-- (user_id 외래 키가 기댈 인덱스가 잠깐이라도 비지 않게).

-- CreateIndex
CREATE INDEX `notifications_user_id_read_at_created_at_idx` ON `notifications`(`user_id`, `read_at`, `created_at`);

-- DropIndex
DROP INDEX `notifications_user_id_read_at_idx` ON `notifications`;

-- CreateIndex
CREATE INDEX `activity_logs_target_type_target_id_idx` ON `activity_logs`(`target_type`, `target_id`);

-- CreateIndex
CREATE INDEX `email_tokens_expires_at_user_id_idx` ON `email_tokens`(`expires_at`, `user_id`);

-- CreateIndex
CREATE INDEX `error_reports_first_at_idx` ON `error_reports`(`first_at`);

-- CreateIndex
CREATE INDEX `files_kind_deleted_at_idx` ON `files`(`kind`, `deleted_at`);

-- CreateIndex
CREATE INDEX `invitations_workspace_id_created_at_idx` ON `invitations`(`workspace_id`, `created_at`);

-- CreateIndex
CREATE INDEX `invitations_invited_by_created_at_idx` ON `invitations`(`invited_by`, `created_at`);

-- CreateIndex
CREATE INDEX `projects_created_at_idx` ON `projects`(`created_at`);

-- CreateIndex
CREATE INDEX `usage_ledger_type_created_at_idx` ON `usage_ledger`(`type`, `created_at`);

-- CreateIndex
CREATE INDEX `users_created_at_idx` ON `users`(`created_at`);

-- CreateIndex
CREATE INDEX `workspaces_created_at_idx` ON `workspaces`(`created_at`);
