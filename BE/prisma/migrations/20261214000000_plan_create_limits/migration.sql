-- 판별 만들기 한도: 계정이 대표인 작업실 수, 작업실마다 프로젝트 수 (NULL = 제한 없음).
-- 예전엔 .env FREE_MAX_WORKSPACES·FREE_MAX_PROJECTS(FREE만 1·2)였다. 같은 값을 FREE 행에 옮겨 지금 동작을 그대로 잇는다
ALTER TABLE `plan_entitlements`
  ADD COLUMN `max_workspaces` INT UNSIGNED NULL,
  ADD COLUMN `max_projects_per_workspace` INT UNSIGNED NULL;

UPDATE `plan_entitlements` SET `max_workspaces` = 1, `max_projects_per_workspace` = 2 WHERE `edition` = 'FREE';
