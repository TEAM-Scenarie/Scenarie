-- 감사 기록 자세히: 대상 이름·요청 id·브라우저 요약 (admin-audit.service.ts)
ALTER TABLE `admin_audit_logs`
  ADD COLUMN `target_label` VARCHAR(200) NULL,
  ADD COLUMN `request_id` VARCHAR(64) NULL,
  ADD COLUMN `user_agent` VARCHAR(120) NULL;
