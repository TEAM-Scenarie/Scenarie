-- 화면 오류의 상황 정보 (브라우저·화면 크기·직전 화면 등). 마지막으로 난 때의 값을 담는다 (error-report.service.ts [상황 정보])
ALTER TABLE `error_reports` ADD COLUMN `context` JSON NULL;
