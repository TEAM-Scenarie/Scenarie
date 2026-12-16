-- 화면 오류 새 행 수 상한을 세는 인덱스 (error-report.service.ts [화면 오류 상한])
CREATE INDEX `error_reports_source_first_at_idx` ON `error_reports`(`source`, `first_at`);
