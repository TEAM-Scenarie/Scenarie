-- 의견 공개 범위(draft_comments.visibility)의 기본값을 없앤다.
--   기본값(SHARED)은 이 컬럼을 추가할 때 이미 있던 의견을 채우려고 둔 것이다. 지금은 의견을 만드는 모든 곳이 값을 정해서 넣으므로
--   (draft-review.service.ts createComment·requestChanges) 기본값이 필요 없고, 남겨 두면 값을 빠뜨린 새 코드가 조용히
--   "광고주에게 공개"로 저장된다. 기본값이 없으면 Prisma 타입 검사에서 바로 드러난다.

-- AlterTable
ALTER TABLE `draft_comments` ALTER COLUMN `visibility` DROP DEFAULT;
