// 휴지통 규칙 (지운 것을 되살릴 수 있는 기간). DB를 보지 않는 순수 함수만 둔다 (단위 테스트: trash.spec.ts)
//
// [무엇이 휴지통에 들어가나]
//   - 프로젝트 자료 파일 (PRODUCT_PHOTO·REFERENCE·ETC): 업로더·MANAGER가 지운 것 (file.service.ts remove → listTrash·restore)
//   - 작업실: OWNER가 지운 것 (workspace.service.ts remove → listTrash·restore)
//   둘 다 지울 때 deleted_at·deleted_by만 채우는 소프트 삭제라, 되살리기는 그 두 칸을 비우는 일이다.
//
// [들어가지 않는 것 (되살릴 수 없음)]
//   - 납품 파일(DELIVERABLE): 준비 중 회차에서 뺀 파일은 회차 편집의 일부다. 되살리면 회차의 파일 수·납품 확인 순서와 얽힌다
//   - AI 시안 이미지(DRAFT_IMAGE): 처음부터 지울 수 없다. 사용량(청구)과 승인 기록의 근거다
//   - 의견·팀 역할·담당 배정·초대: 지우면 바로 사라지거나 다시 만들면 되는 것들이다
//
// [왜 30일인가]
//   "실수로 지웠다"를 알아채기에 충분하고, 저장소에 지운 파일을 오래 쌓아 두지 않는 기간이다.
//   지난 자료 파일은 주기 정리(trash.sweeper.ts)가 저장소 파일과 행을 함께 지운다.
//   작업실은 기간이 지나면 되살릴 수만 없고 데이터는 그대로 남는다 (사용량·주문·납품 기록과 얽혀 있어 지우지 않는다).

/** 휴지통에 남겨 두는 날 수 */
export const TRASH_RETENTION_DAYS = 30;

const DAY_MS = 24 * 60 * 60_000;

/** 이 시각 이후에 지운 것만 되살릴 수 있다 (now - 30일) */
export const trashCutoff = (now = new Date()): Date =>
  new Date(now.getTime() - TRASH_RETENTION_DAYS * DAY_MS);

/** 지운 뒤 정리되기까지 남은 날 수 (올림. 오늘 정리될 것도 1, 이미 지났으면 0) */
export function trashDaysLeft(deletedAt: Date, now = new Date()): number {
  const leftMs = deletedAt.getTime() + TRASH_RETENTION_DAYS * DAY_MS - now.getTime();
  return Math.max(0, Math.ceil(leftMs / DAY_MS));
}

/** 휴지통에 들어간 것의 공통 정보 (응답에 붙인다) */
export interface TrashInfo {
  deletedAt: string;
  // 지운 사람. 계정 행이 없어진 경우만 null (계정은 지우지 않고 표시만 하므로 실제로는 늘 있다)
  deletedBy: { userId: string; name: string } | null;
  daysLeft: number; // 0이 되면 곧 정리되어 되살릴 수 없다
}
