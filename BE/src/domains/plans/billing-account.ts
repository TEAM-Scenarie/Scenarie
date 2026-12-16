// 작업실의 청구 계정: 요금제(라이선스·구독·코드 혜택·AI 사용량 한도)는 계정(사람) 단위이고,
// 작업실에서 쓰는 것은 그 작업실의 대표(OWNER) 계정의 요금제로 센다. 팀원·광고주는 따로 결제하지 않는다.
//
// [대표가 여럿이면]  대표 넘기기는 넘긴 뒤 원래 대표를 관리자·팀원으로 내리므로 보통 한 명이다. 예전 데이터처럼 여럿이 남아 있어도
//   늘 같은 사람을 고르도록 가장 먼저 대표가 된 사람(멤버 행이 가장 오래된 사람)으로 정한다.
// [대표가 바뀌면]  작업실의 판·한도는 그 순간부터 새 대표의 것이다. 지난 사용량 행은 예약 때의 청구 계정(usage_ledger.user_id) 그대로다.
import { AppException } from '../../core/errors';
import { Db } from '../../core/infra/prisma/prisma.service';
import { createLimitError, CreateLimits, PLAN_EDITIONS, PlanEdition } from './plan.rules';

/** 작업실의 청구 계정(대표) id. 대표가 없으면(있을 수 없는 상태) 404 */
export async function billingAccountOf(db: Db, workspaceId: bigint): Promise<bigint> {
  const owner = await db.workspaceMember.findFirst({
    where: { workspaceId, role: 'OWNER' },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: { userId: true },
  });
  if (!owner) throw new AppException('NOT_FOUND', '작업실의 대표를 찾을 수 없어요.');
  return owner.userId;
}

/** 계정의 지금 판: 효과 있는 라이선스의 판, 없으면 FREE (usage.service.ts editionPlan과 같은 고르기) */
export async function accountEdition(
  db: Db,
  userId: bigint,
  at = new Date(),
): Promise<PlanEdition> {
  const live = await db.accountLicense.findFirst({
    where: { userId, revokedAt: null, startsAt: { lte: at }, endsAt: { gt: at } },
    select: { edition: true },
  });
  return live?.edition ?? 'FREE';
}

/** 판마다 만들기 한도 표 (plan_entitlements). 행이 없는 판은 제한 없음 */
export async function createLimitsByEdition(db: Db): Promise<Record<PlanEdition, CreateLimits>> {
  const rows = await db.planEntitlement.findMany({
    select: {
      edition: true,
      maxWorkspaces: true,
      maxProjectsPerWorkspace: true,
      maxFilesPerProject: true,
    },
  });
  const byEdition = new Map(rows.map((r) => [r.edition, r]));
  return Object.fromEntries(
    PLAN_EDITIONS.map((e) => [
      e,
      {
        maxWorkspaces: byEdition.get(e)?.maxWorkspaces ?? null,
        maxProjectsPerWorkspace: byEdition.get(e)?.maxProjectsPerWorkspace ?? null,
        maxFilesPerProject: byEdition.get(e)?.maxFilesPerProject ?? null,
      },
    ]),
  ) as Record<PlanEdition, CreateLimits>;
}

/**
 * 판별 만들기 한도 (plan.rules.ts [만들기 한도], 관리자 '요금제'에서 판마다 정함). 작업실·프로젝트를 만드는 트랜잭션 안에서,
 * 만들기 직전에 부른다. enforced = .env PLAN_CREATE_LIMITS가 on일 때 (e2e는 끈다, env.validation.ts)
 *   작업실: 그 계정이 대표(OWNER)인 살아 있는 작업실 수. 초대받은 작업실은 그 작업실 대표의 판을 따르므로 세지 않는다
 *   프로젝트: 그 작업실의 지우지 않은 프로젝트 수 (보관한 것도 센다). 판은 그 작업실 대표(청구 계정)의 것
 * 이미 한도보다 많이 가진 데이터는 그대로 둔다: 새로 만드는 것만 막는다 (403 PLAN_LIMIT_REACHED)
 * [동시성]  작업실은 만드는 사람 행을 FOR UPDATE로 잡은 뒤(workspace.service.ts create), 프로젝트는 작업실 행을 FOR UPDATE로 잡은 뒤에 센다
 *   (project.service.ts create). 그래서 같은 작업실에 정확히 동시에 만들어도 한도를 넘지 않는다
 */
export async function assertWorkspaceAllowed(
  db: Db,
  userId: bigint,
  enforced: boolean,
  /** 대표 넘기기로 받는 경우 (workspace.service.ts transferOwnership): 받는 분 기준 문구 */
  receiving = false,
): Promise<void> {
  if (!enforced) return;
  const [edition, table] = await Promise.all([
    accountEdition(db, userId),
    createLimitsByEdition(db),
  ]);
  if (table[edition].maxWorkspaces === null) return; // 제한 없음이면 세지 않는다
  // 잠금 읽기(FOR SHARE)로 센다: 보통 읽기는 트랜잭션의 첫 읽기 때 찍은 스냅샷을 봐서, 대표 넘기기처럼 사용자 행을 잠그기 전에
  // 다른 읽기를 한 트랜잭션은 그 사이 커밋된 다른 넘기기를 못 보고 '0개'로 셌다 (동시 넘기기 둘 다 통과). 잠금 읽기는 늘 최신 커밋 값을 본다
  const [{ n }] = await db.$queryRaw<{ n: bigint }[]>`
    SELECT COUNT(*) AS n FROM workspace_members m JOIN workspaces w ON w.id = m.workspace_id
    WHERE m.user_id = ${userId} AND m.role = 'OWNER' AND w.deleted_at IS NULL FOR SHARE`;
  const owned = Number(n);
  const wrong = createLimitError(edition, 'maxWorkspaces', owned, table, receiving);
  if (wrong) throw new AppException('PLAN_LIMIT_REACHED', wrong);
}

export async function assertProjectAllowed(
  db: Db,
  workspaceId: bigint,
  enforced: boolean,
): Promise<void> {
  if (!enforced) return;
  const owner = await billingAccountOf(db, workspaceId);
  const [edition, table] = await Promise.all([
    accountEdition(db, owner),
    createLimitsByEdition(db),
  ]);
  if (table[edition].maxProjectsPerWorkspace === null) return;
  const count = await db.project.count({ where: { workspaceId, deletedAt: null } });
  const wrong = createLimitError(edition, 'maxProjectsPerWorkspace', count, table);
  if (wrong) throw new AppException('PLAN_LIMIT_REACHED', wrong);
}

/**
 * 판별 '프로젝트마다 자료 수' 한도. 자료 올리기 트랜잭션 안에서, 새 행을 넣기 직전에 부른다 (file.service.ts upload).
 * 세는 것: 그 프로젝트의 지우지 않은 올린 자료(제품·참고 사진, 문서). 휴지통·AI 시안·납품 파일은 빼고 센다
 * shortcut: 프로젝트 행을 배타 잠금하지 않아(업로드는 공유 잠금만 잡는다) 정확히 동시에 올리면 한도를 몇 개 넘길 수 있다. 문제가 되면 프로젝트 행 FOR UPDATE로 줄 세운다
 */
export async function assertFileAllowed(
  db: Db,
  workspaceId: bigint,
  projectId: bigint,
  enforced: boolean,
): Promise<void> {
  if (!enforced) return;
  const owner = await billingAccountOf(db, workspaceId);
  const [edition, table] = await Promise.all([
    accountEdition(db, owner),
    createLimitsByEdition(db),
  ]);
  if (table[edition].maxFilesPerProject === null) return;
  const count = await db.file.count({
    where: { projectId, deletedAt: null, kind: { in: ['PRODUCT_PHOTO', 'REFERENCE', 'ETC'] } },
  });
  const wrong = createLimitError(edition, 'maxFilesPerProject', count, table);
  if (wrong) throw new AppException('PLAN_LIMIT_REACHED', wrong);
}
