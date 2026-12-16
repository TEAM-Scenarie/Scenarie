-- 성능 점검(대용량 시드: 사용자 2천·작업실 300·프로젝트 2만·원장 30만 행)에서 찾은 느린 조회에 인덱스를 더한다. 추가만 하고 지우지 않는다.

-- 프로젝트 목록 기본 화면 (project.service.ts list): 작업실 + 삭제·보관 안 됨 + 최신순으로 한 쪽만 읽고 멈추고, 총 개수도 인덱스만 읽어 센다
-- CreateIndex
CREATE INDEX `projects_workspace_id_deleted_at_archived_at_created_at_idx` ON `projects`(`workspace_id`, `deleted_at`, `archived_at`, `created_at`);

-- 이번 달 확정 장수(usage.service.ts quota)·월별 프로젝트별 합계(summary)를 원장 행을 읽지 않고 이 인덱스만으로 계산한다 (covering)
-- 기본 이름은 MySQL 식별자 길이(64자)를 넘어서 schema.prisma에서 이름을 직접 정했다
-- CreateIndex
CREATE INDEX `usage_ledger_ws_type_created_sum_idx` ON `usage_ledger`(`workspace_id`, `type`, `created_at`, `project_id`, `quantity`, `free_quantity`, `amount_krw`);
