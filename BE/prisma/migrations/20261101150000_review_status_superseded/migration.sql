-- 시안 버전 검토 상태에 SUPERSEDED(검토 끝남)를 추가한다.
-- 같은 묶음의 다른 버전이 승인됐거나 묶음이 보관되면, 그 묶음에서 아직 검토 중(IN_REVIEW)이던 버전을 SUPERSEDED로 바꾼다
-- (draft-review.service.ts approve, draft.service.ts archive). 그래야 승인할 수 없는 버전이 광고주 화면에 "검토 중"으로 남지 않는다.
-- MySQL은 ENUM 끝에 값을 더하는 변경이라 기존 행의 값은 그대로다.
ALTER TABLE `draft_versions` MODIFY `review_status` ENUM('INTERNAL', 'IN_REVIEW', 'CHANGES_REQUESTED', 'APPROVED', 'SUPERSEDED') NOT NULL DEFAULT 'INTERNAL';
