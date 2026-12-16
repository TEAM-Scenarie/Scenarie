// AI 사용량 원장(usage_ledger) 기록과 조회. (3차, 01 개요 "AI 사용량 별도 과금")
//
// [원장 흐름]  생성 작업(generation_jobs) 1건 기준
//   1) 생성 요청 (draft.service.ts)        → RESERVE  요청한 장수만큼 예약. 무료 계정은 크레딧이 모자라면 요청 자체를 거부
//   2) 생성 성공 (generation.service.ts)   → CONFIRM  실제로 만든 장수만 확정 (= 청구 대상)
//                                            요청보다 적게 만들어졌으면 모자란 장수는 RELEASE
//   3) 최종 실패·큐 연결 실패·취소          → RELEASE  예약 전체 반환 (명세: "실패 시 차감하지 않음")
//   재시도 API는 새 생성 작업을 만들므로 새로 예약한다. 실패·취소한 작업의 예약은 이미 반환되어 있다.
//
// [왜 행을 고치지 않고 계속 추가하나?]
//   청구 근거라서 "언제 얼마가 예약·확정·반환됐는지"가 그대로 남아야 한다.
//   한 행의 상태를 바꾸는 방식이면 중간 과정이 사라지고, 잘못 고쳐도 알아챌 수 없다.
//   (generation_job_id, type)이 UNIQUE라 같은 작업이 두 번 확정·반환되는 일도 DB가 막는다.
//
// [단가]
//   예약할 때의 단가를 행에 저장하고, 확정·반환도 그 단가를 쓴다.
//   생성 도중 단가를 바꿔도 요청 시점에 보여준 예상 금액과 청구 금액이 달라지지 않는다.
//   공급사 원가(cost_krw)는 확정 행에 내부용으로만 남긴다. 고객 API에는 내보내지 않는다.
//
// [계정별 단가] (계약·플랜별 과금)
//   요금제는 계정(사람) 단위다. 작업실에서 생성하면 그 작업실의 대표(OWNER) 계정이 청구 계정이 되고(plans/billing-account.ts),
//   원장 행에 그 계정(user_id)을 남긴다. 이번 달 사용량·무료 장수·크레딧은 모두 청구 계정의 합계(대표인 작업실 전부)로 센다.
//   계정 설정(users.ai_image_unit_price_krw) ?? 지금 판의 기본값(plan_entitlements, 라이선스가 없으면 FREE)
//   ?? 서버 기본값(AI_IMAGE_UNIT_PRICE_KRW) 순서로 고른다 (domains/plans/plan.rules.ts).
//   바꾸는 것은 운영자(명령 src/cli/admin.ts usage:price, 관리자 화면의 계정 설정·요금제)뿐이다.
//   바꾼 단가는 다음 예약 행부터 적용된다 (이미 예약된 작업의 금액은 그대로).
//
// [월 한도는 없다]  생성은 크레딧으로만 조절한다: 주간 크레딧 → 프로모션·운영자 크레딧 → (유료 판) 일반 청구.
//   무료(FREE) 계정은 크레딧이 모자라면 예약을 거절한다 (reserve [크레딧]). 유료 판은 크레딧을 다 써도 청구로 계속 만든다.
//
// [코드 혜택]  (domains/redeem-codes/benefit.rules.ts, benefit_grants)
//   단가 할인(PRICE_DISCOUNT): planFor()가 지금 기간 안의 가장 큰 할인을 단가에 반영한다.
//     할인은 예약 행의 단가 칸에 그대로 들어간다 → 확정·반환도 그 단가를 쓰고, 지난 행은 고치지 않는다.
//   무료 장수(FREE_IMAGES): 확정할 때(settle) 남은 무료 장수에서 먼저 빼고, 그 장수는 CONFIRM 행의 free_quantity에 적는다.
//     CONFIRM 행의 금액(amount_krw)은 유료 장수만큼이라 청구 합계가 그대로 맞는다.
//
// 원장 상세 내역·CSV 조회는 usage-report.service.ts에 있다.
import { SystemSettingsService } from '../system-settings/system-settings.service';
import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma, User } from '../../generated/prisma/client';
import { currentKstDate, currentKstMonth, kstMonthRange } from '../../core/common/utils/month';
import { Env, hasAtMostTwoDecimals, MAX_UNIT_PRICE_KRW } from '../../core/config/env.validation';
import { AppException } from '../../core/errors';
import { Db, PrismaService } from '../../core/infra/prisma/prisma.service';
import { applyCredit } from '../credits/credit.ledger';
import { nextReset, weekStart, weeklyRemaining, weeklyUsed } from '../credits/weekly-credit.rules';
import {
  DailyUsage,
  MonthlyQuota,
  UsageEstimate,
  UsagePlan,
  UsageSummary,
  WeeklyCredit,
} from './usage.model';
import { ProjectAccess } from '../workspaces/access.service';
import { billingAccountOf } from '../plans/billing-account';
import { ModelChoice, modelUnitPrice } from '../ai-models/ai-model.rules';
import { discountedUnitPrice, splitFree } from '../redeem-codes/benefit.rules';
import { PlanEdition, resolveSetting, upgradeHint, UpgradeHint } from '../plans/plan.rules';

/**
 * 사용량을 예약(reserve)하는 트랜잭션의 옵션. 예약을 부르는 트랜잭션은 반드시 이 옵션으로 연다.
 *   this.prisma.$transaction(async (tx) => { ...; await usage.reserve(tx, ...) }, RESERVE_TX_OPTIONS)
 *
 * [왜 READ COMMITTED인가?]
 *   MySQL 기본 격리 수준(REPEATABLE READ)에서는 트랜잭션의 첫 일반 읽기 시점에 "읽기 스냅샷"이 고정되고,
 *   그 뒤의 일반 SELECT는 다른 트랜잭션이 나중에 커밋한 행을 보지 못한다.
 *   예약 트랜잭션은 워크스페이스 행을 잠그기 전에 일반 읽기를 한다: 잠금 종류를 정하려고 판을 먼저 읽고
 *   (lockWorkspaceForReserve), 경로에 따라 묶음·버전 행도 읽는다. 그때 스냅샷이 고정된다. 그러면 잠금을 기다렸다가 받아도,
 *   잠금을 먼저 잡고 있던 요청이 커밋한 예약을 합계에 넣지 못해 둘 다 크레딧이 넉넉하다고 판단하게 된다.
 *   READ COMMITTED는 문장마다 그 시점에 커밋된 값을 읽으므로, 잠금을 받은 뒤의 합계에 앞선 예약이 포함된다.
 *   (같은 트랜잭션의 다른 작업은 조건부 update·행 잠금으로 동시 요청을 막고 있어 이 격리 수준에서도 그대로 동작한다)
 *   잠금을 받은 뒤 다시 읽는 단가도 같은 이유로 가장 최근 값이다.
 */
export const RESERVE_TX_OPTIONS = {
  isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
} as const;

/**
 * 예약 트랜잭션이 첫머리에서 잡은 잠금(워크스페이스 행 → 청구 계정 행)과, 잠근 시점의 청구 계정·단가 (lockWorkspaceForReserve의 결과).
 * reserve()는 단가를 다시 읽지 않고 이 값을 쓴다 → 잠금 종류(공유·배타)와 크레딧 판단이 늘 같은 값에서 나온다.
 */
export interface ReserveLock {
  workspaceId: bigint;
  userId: bigint; // 청구 계정 (잠근 시점의 대표)
  plan: UsagePlan;
}

/** 예약에 필요한 값 */
export interface ReserveInput {
  workspaceId: bigint;
  projectId: bigint;
  generationJobId: bigint;
  quantity: number; // 요청한 이미지 장수
  // 버전에 적힌 AI 모델의 단가 (ai-model.rules.ts). 생략 = 요금제 단가
  model?: Pick<ModelChoice, 'unitPriceKrw'>;
}

/** 운영자 명령·관리자 화면이 보여주는 계정 사용량 설정 (src/cli/admin.ts usage:show) */
export interface OperatorUsagePlan {
  // deletedAt: 탈퇴한 계정이면 탈퇴 시각 (조회만 된다. 단가 변경은 404)
  account: { id: string; name: string; email: string; deletedAt: string | null };
  plan: UsagePlan;
  quota: MonthlyQuota; // month의 현황 (생략하면 이번 달)
  confirmed: { images: number; amountKrw: number }; // month에 확정된 장수와 청구 금액 (정산 기준: 크레딧으로 낸 몫은 뺀 값)
}

// 운영자가 넣을 수 있는 값의 범위는 환경변수 기본값과 같다 (core/config/env.validation.ts MAX_UNIT_PRICE_KRW 주석)

type PlanColumns = Pick<User, 'aiImageUnitPriceKrw'>;
const PLAN_SELECT = { aiImageUnitPriceKrw: true } as const;

/** 계정의 지금 판 (효과 있는 라이선스, 없으면 FREE) */
interface EditionPlan {
  edition: PlanEdition;
}

/** 장당 단가 값이 틀렸으면 해요체 안내, 맞으면 null (소수 셋째 자리 이하가 있으면 거절, 2진 부동소수 오차는 허용: 예 0.29 * 100 = 28.999…) */
export function unitPriceError(price: number): string | null {
  return !Number.isFinite(price) ||
    price < 0 ||
    price > MAX_UNIT_PRICE_KRW ||
    !hasAtMostTwoDecimals(price)
    ? `단가는 0~${MAX_UNIT_PRICE_KRW}원 사이, 소수 둘째 자리까지 적어 주세요.`
    : null;
}

/** 청구 계정 하나가 동시에 대기·진행시킬 수 있는 생성 작업 수 */
const MAX_ACTIVE_JOBS_PER_ACCOUNT = 10;

@Injectable()
export class UsageService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService<Env, true>,
    private readonly settings: SystemSettingsService,
  ) {}

  // ---------- 원장 기록 (다른 서비스가 트랜잭션 안에서 호출) ----------

  /**
   * 예약 트랜잭션의 첫머리에서 워크스페이스 행과 청구 계정(그 작업실의 대표) 행을 잠그고, 잠근 시점의 단가를 돌려준다.
   * 예약 트랜잭션은 프로젝트 행을 잠그거나 프로젝트를 가리키는 행을 넣기 "전에" 이 함수를 부르고,
   * 그 결과를 reserve()에 넘긴다. (draft.service.ts lockForGeneration)
   *
   * [잠금 순서]  워크스페이스 행(공유) → (부르는 쪽의) 프로젝트 행 → 계정 행
   *   시안 생성은 프로젝트 행을 먼저 잡은 뒤 이 함수를 부른다 (draft.service.ts lockForGeneration [청구 계정 행은 프로젝트 행 다음]).
   *   워크스페이스 행은 늘 공유 잠금(FOR SHARE)이다: 대표 넘기기·작업실 삭제는 이 행을 FOR UPDATE로 잡으므로,
   *   잠근 동안 청구 계정(대표)이 바뀌지 않는다. 예약 기록(usage_ledger)·묶음(drafts)·활동 기록을 넣으면 외래 키 확인이
   *   워크스페이스·프로젝트 행에 공유 잠금을 거는데, 이 행을 맨 앞에서 잡아 두어야 "워크스페이스 행 → 프로젝트 행(배타)" 순서로
   *   잠그는 다른 쓰기(브리프 저장·검토 요청·상태 변경)와 순서가 엇갈리지 않는다 (access.service.ts lockWorkspaceShared [잠금 순서]).
   *
   * [계정 행 잠금 종류]
   *   크레딧으로만 만드는 무료 계정이면 배타 잠금(FOR UPDATE): 같은 계정에서 동시에 여러 요청이 오면 둘 다 "아직 크레딧이 넉넉"하다고
   *     판단하고 함께 넘칠 수 있어서, 크레딧 확인 → 예약 기록을 한 번에 하나씩 처리한다 (reserve [크레딧]).
   *     잠금을 받은 뒤 판·단가를 다시 읽는다. READ COMMITTED라 그 사이 바뀐 값까지 보인다.
   *   유료 판이면 공유 잠금(FOR SHARE): 막을 것이 없어 예약끼리 줄을 세울 필요가 없다 (같은 계정의 생성 요청이 서로 기다리지 않는다).
   */
  async lockWorkspaceForReserve(
    tx: Prisma.TransactionClient,
    workspaceId: bigint,
  ): Promise<ReserveLock> {
    await tx.$queryRaw`SELECT id FROM workspaces WHERE id = ${workspaceId} FOR SHARE`;
    const userId = await billingAccountOf(tx, workspaceId);
    // 먼저 잠그지 않고 판만 본다 (잠금 종류를 정하려고)
    const raw = await tx.user.findUniqueOrThrow({ where: { id: userId }, select: PLAN_SELECT });
    const base = this.planOf(raw, await this.editionPlan(tx, userId, new Date()));
    if (!this.creditOnly()) {
      await tx.$queryRaw`SELECT id FROM users WHERE id = ${userId} FOR SHARE`;
      // 단가 할인 혜택은 잠근 뒤에 읽는다 (앞서 커밋된 혜택까지 보인다)
      return { workspaceId, userId, plan: await this.withGrants(tx, userId, base) };
    }
    // 잠금을 받은 뒤 reserve()의 합계가 앞선 요청의 예약을 보려면 READ COMMITTED여야 한다 (RESERVE_TX_OPTIONS)
    await tx.$queryRaw`SELECT id FROM users WHERE id = ${userId} FOR UPDATE`;
    // 판·단가는 잠그기 전 값이 그 사이 바뀌었을 수 있어 다시 읽는다 (위 [계정 행 잠금 종류])
    const plan = await this.planFor(
      tx,
      userId,
      await tx.user.findUniqueOrThrow({ where: { id: userId }, select: PLAN_SELECT }),
    );
    return { workspaceId, userId, plan };
  }

  /**
   * 생성 요청 시 예약. 생성 작업 행을 만든 같은 트랜잭션(tx) 안에서 호출한다.
   * tx는 RESERVE_TX_OPTIONS(READ COMMITTED)로 연 트랜잭션이어야 하고, 그 트랜잭션의 첫머리에서
   * lockWorkspaceForReserve로 워크스페이스·계정 행을 잠가 둔 결과(lock)를 넘긴다. 단가·청구 계정은 그 결과의 값을 쓴다.
   * 실패: 409 CREDIT_INSUFFICIENT (무료 계정의 크레딧 부족) → 트랜잭션 전체가 취소되어 버전·작업도 남지 않는다
   */
  /** 'AI 시안 일시 중지'면 503. 시안 만들기 입구가 브리프 확인보다 먼저 부른다 (멈춘 동안엔 다른 안내보다 멈춤이 먼저 보이게) */
  assertAiOpen(): Promise<void> {
    return this.settings.assertAiOpen();
  }

  async reserve(tx: Prisma.TransactionClient, lock: ReserveLock, p: ReserveInput): Promise<void> {
    // 다른 워크스페이스의 잠금으로 예약하면 크레딧 판단이 잠금 없이 이뤄진다 (호출 코드의 실수를 바로 드러낸다)
    if (lock.workspaceId !== p.workspaceId) {
      throw new Error('사용량 예약의 워크스페이스와 잠근 워크스페이스가 달라요.');
    }
    // 관리자 '긴급 설정'으로 AI 시안 만들기를 멈춘 동안 (새 생성·재시도·고쳐서 새로 만들기 모두 예약을 거친다)
    await this.settings.assertAiOpen();
    const plan = lock.plan;
    // 장당 단가: 계정 계약 단가 > 모델 단가 > 판·서버 단가, 할인 혜택은 위에 (ai-model.rules.ts modelUnitPrice)
    const unit = new Prisma.Decimal(modelUnitPrice(plan, p.model?.unitPriceKrw ?? null));
    const amount = unit.mul(p.quantity);
    // [크레딧]  무료(FREE) 계정은 크레딧으로만 만든다: 주간 남은 + 잔액 - 생성 중 예약 금액 >= 이번 예약 금액이어야 한다.
    //   계정 행을 배타 잠금으로 쥐고 있어(lockWorkspaceForReserve) 같은 계정의 예약이 하나씩 이 계산을 한다.
    //   실제로 빼는 것은 확정 때(settle)라 실패한 장수는 처음부터 빠지지 않는다.
    //   shortcut: 무료 장수 혜택으로 덮일 몫도 금액으로 센다(넘치는 쪽은 아님), 무료 계정에 무료 장수를 많이 주게 되면 그 몫을 뺀다
    // [진행 중 상한]  한 계정이 생성 큐(동시 2건)를 독차지하지 못하게. 계정 행 배타 잠금을 쥔 크레딧 검사 모드에서만 정확하다
    const active = await tx.usageEntry.count({
      where: {
        userId: lock.userId,
        type: 'RESERVE',
        generationJob: { status: { in: ['QUEUED', 'RUNNING'] } },
      },
    });
    if (active >= MAX_ACTIVE_JOBS_PER_ACCOUNT) {
      throw new AppException(
        'TOO_MANY_REQUESTS',
        `동시에 만들 수 있는 시안은 ${MAX_ACTIVE_JOBS_PER_ACCOUNT}건이에요. 진행 중인 작업이 끝난 뒤 다시 요청해 주세요.`,
      );
    }
    if (this.creditOnly()) {
      const weekly = await this.weeklyLeft(tx, lock.userId, plan.edition);
      const short = await this.creditShortBy(tx, lock.userId, amount, weekly.left);
      if (short !== null) {
        const won = (n: number) => `${n.toLocaleString('ko-KR')}원`;
        throw new AppException(
          'CREDIT_INSUFFICIENT',
          `크레딧이 모자라요. 남은 크레딧은 ${won(short.available)}이고, 이번 요청에는 ${won(amount.toNumber())}이 필요해요.` +
            (plan.edition === 'FREE'
              ? ' 주간 무료 크레딧은 수요일 12시에 다시 채워져요. PRO로 올리면 계속 만들 수 있어요.'
              : ''),
          [{ availableKrw: short.available, requiredKrw: amount.toNumber() }],
        );
      }
    }
    await tx.usageEntry.create({
      data: {
        workspaceId: p.workspaceId,
        userId: lock.userId,
        projectId: p.projectId,
        generationJobId: p.generationJobId,
        type: 'RESERVE',
        quantity: p.quantity,
        unitPriceKrw: unit,
        amountKrw: amount,
      },
    });
  }

  /**
   * 생성이 끝난 작업의 예약을 정산한다. 만든 장수만큼 CONFIRM, 나머지는 RELEASE.
   * 같은 작업을 두 번 정산해도 UNIQUE + skipDuplicates로 한 번만 기록된다.
   * @param produced 실제로 저장한 이미지 장수 (실패면 0)
   * @param costKrw  공급사가 알려준 원가 (모르면 null)
   * @param promptKrw 자료 프롬프트 변환 AI(글 모델) 금액. 확정 장수가 있을 때만 청구에 더한다 (하나도 못 만들면 받지 않는다)
   */
  async settle(
    db: Db,
    generationJobId: bigint,
    produced: number,
    costKrw: number | null = null,
    promptKrw = 0,
  ): Promise<void> {
    // 모든 생성 작업은 만들어지는 트랜잭션에서 예약(RESERVE) 행을 함께 쓴다 (draft.service.ts, reserve).
    // 그래서 예약이 없으면 정산할 기준(장수·단가)이 없는 잘못된 상태이므로 조용히 넘어가지 않고 오류를 낸다
    const reserve = await db.usageEntry.findUniqueOrThrow({
      where: { generationJobId_type: { generationJobId, type: 'RESERVE' } },
    });

    const confirmed = Math.min(Math.max(produced, 0), reserve.quantity);
    const released = reserve.quantity - confirmed;
    const free =
      confirmed > 0 ? await this.drawFreeImages(db, reserve.userId, generationJobId, confirmed) : 0;
    const prompt = new Prisma.Decimal(confirmed > 0 && promptKrw > 0 ? promptKrw : 0);
    // 무료로 덮고 남은 청구 금액은 크레딧에서 먼저 낸다 (drawCredit)
    const credit =
      confirmed > 0
        ? await this.drawCredit(
            db,
            reserve,
            generationJobId,
            reserve.unitPriceKrw.mul(confirmed - free).add(prompt),
          )
        : new Prisma.Decimal(0);
    const row = (type: 'CONFIRM' | 'RELEASE', quantity: number) => {
      // 확정 행의 금액 = 유료 장수만큼 (무료로 덮은 장수는 0원). 반환 행은 장수 그대로
      const freeQuantity = type === 'CONFIRM' ? free : 0;
      return {
        workspaceId: reserve.workspaceId,
        userId: reserve.userId,
        projectId: reserve.projectId,
        generationJobId,
        type,
        quantity,
        freeQuantity,
        unitPriceKrw: reserve.unitPriceKrw,
        // 확정 행은 자료 프롬프트 변환 AI 금액까지 (promptAmountKrw로 따로도 남긴다)
        amountKrw: reserve.unitPriceKrw
          .mul(quantity - freeQuantity)
          .add(type === 'CONFIRM' ? prompt : 0),
        promptAmountKrw: type === 'CONFIRM' ? prompt : new Prisma.Decimal(0),
        costKrw: type === 'CONFIRM' && costKrw !== null ? new Prisma.Decimal(costKrw) : null,
        creditKrw: type === 'CONFIRM' ? credit : new Prisma.Decimal(0),
      };
    };
    const rows = [
      ...(confirmed > 0 ? [row('CONFIRM', confirmed)] : []),
      ...(released > 0 ? [row('RELEASE', released)] : []),
    ];
    // skipDuplicates: 이미 기록된 (작업, 종류)는 건너뛴다 (MySQL INSERT IGNORE)
    if (rows.length) await db.usageEntry.createMany({ data: rows, skipDuplicates: true });
  }

  /**
   * 예약 전체 반환 (최종 실패, 작업 큐 연결 실패, 취소).
   * 이미 정산된(확정·반환 행이 하나라도 있는) 작업이면 아무것도 기록하지 않는다.
   * @returns 이번 호출로 반환 행을 기록했으면 true
   *
   * [왜 정산 여부를 먼저 보나?]
   *   settle()은 UNIQUE + skipDuplicates로 "같은 종류"가 두 번 기록되는 것만 막는다.
   *   이미 CONFIRM 2장으로 끝난 작업에 반환을 부르면 RELEASE 행은 아직 없으므로 RELEASE 2장이 새로 들어가,
   *   원장에 확정 2장과 반환 2장이 함께 남는다 (예약보다 많이 정산됨). 그래서 반환은 정산 전인 작업에만 한다.
   *
   * [호출하는 쪽의 약속]  작업 행을 잠근 트랜잭션 안에서 부른다.
   *   작업을 끝내는 트랜잭션은 모두 작업 행을 먼저 잡고(조건부 update 또는 FOR UPDATE) 그 안에서 settle·release를 부른다
   *   (generation.service.ts run·failUnfinished·cancel, draft.service.ts 큐 등록 실패 복구).
   *   그래서 이 확인과 기록 사이에 다른 트랜잭션이 같은 작업을 정산할 수 없다.
   */
  async release(db: Db, generationJobId: bigint): Promise<boolean> {
    const settled = await db.usageEntry.count({
      where: { generationJobId, type: { in: ['CONFIRM', 'RELEASE'] } },
    });
    if (settled > 0) return false;
    await this.settle(db, generationJobId, 0);
    return true;
  }

  // ---------- 조회 API ----------

  /**
   * 모델마다 1장 단가 (시안 만들기 창의 모델 드롭다운 '약 N원/장'). 요금제를 한 번만 읽어 모든 모델에 같은 규칙을 쓴다
   * (estimateFor의 단가와 같은 값, ai-model.rules.ts modelUnitPrice). 단가를 볼 수 없는 담당자(MEMBER)에게는 null
   */
  async unitPrices(
    { project, canManage }: Pick<ProjectAccess, 'project' | 'canManage'>,
    models: { id: string; unitPriceKrw: number | null }[],
  ): Promise<{ modelId: string; unitPriceKrw: number | null }[]> {
    if (!canManage) return models.map((m) => ({ modelId: m.id, unitPriceKrw: null }));
    const userId = await billingAccountOf(this.prisma, project.workspaceId);
    const plan = await this.accountPlan(this.prisma, userId);
    return models.map((m) => ({
      modelId: m.id,
      unitPriceKrw: modelUnitPrice(plan, m.unitPriceKrw),
    }));
  }

  /**
   * 생성 전 예상 사용량. 권한 확인(requireProject … 'EDIT')을 이미 한 쪽이 그 결과를 넘긴다
   * (draft.service.ts estimate: 같은 프로젝트를 다시 읽지 않고 보관·종료 여부까지 그 결과로 본다).
   * 단가·크레딧은 이 작업실의 청구 계정(대표)의 값이다. 단가·금액·계정 합계(quota)는 MANAGER 이상에게만 준다
   * (usage.model.ts UsageEstimate [MEMBER에게 보이는 범위]).
   */
  async estimateFor(
    { project, canManage }: Pick<ProjectAccess, 'project' | 'canManage'>,
    imageCount: number,
    model?: Pick<ModelChoice, 'unitPriceKrw'>,
  ): Promise<UsageEstimate> {
    const userId = await billingAccountOf(this.prisma, project.workspaceId);
    const plan = await this.accountPlan(this.prisma, userId);
    // 예약(reserve)과 같은 단가 (고른 모델의 단가, ai-model.rules.ts)
    const unitPriceKrw = modelUnitPrice(plan, model?.unitPriceKrw ?? null);
    // 무료 계정은 크레딧을 본다 (reserve [크레딧]과 같은 계산)
    const weekly = await this.weeklyLeft(this.prisma, userId, plan.edition);
    const creditShort =
      this.creditOnly() &&
      (await this.creditShortBy(
        this.prisma,
        userId,
        new Prisma.Decimal(unitPriceKrw).mul(imageCount),
        weekly.left,
      )) !== null;
    const allowed = !creditShort;
    const upgrade = allowed ? null : await this.upgradeFor(plan);
    if (!canManage) {
      // MEMBER(담당자): 요청할 수 있는지만
      return {
        imageCount,
        allowed,
        unitPriceKrw: null,
        amountKrw: null,
        freeImages: null,
        quota: null,
        creditShort,
        creditKrw: null,
        weeklyCredit: null,
        upgrade,
      };
    }
    const quota = await this.quota(this.prisma, userId, currentKstMonth());
    // 이번 요청 중 무료로 덮일 것으로 보이는 장수: 생성 중인 작업이 먼저 쓰고 남은 무료 장수 (실제로는 확정 때 정해진다)
    const freeImages = Math.min(imageCount, Math.max(0, quota.free - quota.reserved));
    return {
      imageCount,
      allowed,
      unitPriceKrw,
      // 예약(reserve)과 같은 Decimal 계산. 단가는 소수 둘째 자리까지라(예: 0.29) JS 숫자로 곱하면
      // 0.8699999999999999처럼 원장 금액(0.87)과 어긋난 값이 나온다. 정수 단가에서는 결과가 같다
      amountKrw: new Prisma.Decimal(unitPriceKrw).mul(imageCount - freeImages).toNumber(),
      freeImages,
      quota,
      creditShort,
      creditKrw: (
        await this.prisma.user.findUniqueOrThrow({
          where: { id: userId },
          select: { creditKrw: true },
        })
      ).creditKrw.toNumber(),
      weeklyCredit: this.weeklyView(weekly),
      upgrade,
    };
  }

  /** 크레딧에 막혔을 때 PRO 안내 (plans/plan.rules.ts upgradeHint). PRO 판 행을 읽어 그 값만 그대로 넘긴다 */
  private async upgradeFor(plan: UsagePlan): Promise<UpgradeHint | null> {
    const pro = await this.prisma.planEntitlement.findUnique({
      where: { edition: 'PRO' },
      select: { monthlyPriceKrw: true },
    });
    return upgradeHint(plan, pro);
  }

  /**
   * 내 계정의 월별 AI 사용량 (GET /me/usage): 내가 대표인 작업실 전부의 확정·반환 장수와 금액, 프로젝트별, 지금 적용되는 단가.
   * 요금제·청구는 계정 단위라 계정 주인 본인만 본다. month를 생략하면 이번 달 (한국 시간)
   */
  async summary(userId: bigint, month?: string): Promise<UsageSummary> {
    const plan = await this.accountPlan(this.prisma, userId);
    const target = month ?? currentKstMonth();
    const { start, end } = kstMonthRange(target);

    // [확정·반환 합계와 장수 현황(quota)을 한 시점의 값으로 읽는다]
    //   둘을 따로 읽으면 그 사이 생성 결과 반영(작업 SUCCEEDED + CONFIRM 기록)이 커밋될 때, 같은 응답 안에서
    //   confirmed.images는 반영 전 값인데 quota.used는 반영 뒤 값이 되는 식으로 서로 맞지 않는 숫자가 나간다.
    //   REPEATABLE READ 트랜잭션에서는 첫 일반 SELECT 때 읽기 스냅샷이 정해지고, 이어지는 SELECT도 같은 스냅샷을 읽는다.
    //   그래서 아래 두 조회는 같은 순간의 원장을 본다 (그 사이 커밋된 정산은 둘 다 보지 않는다).
    //   읽기만 하는 트랜잭션이다: 잠그는 읽기(FOR UPDATE·FOR SHARE)가 없어 예약(계정 행 배타 잠금)이나
    //   정산 기록을 기다리게 하지도, 그쪽을 기다리지도 않는다. 프로젝트 이름은 숫자와 관계없어 트랜잭션 밖에서 읽는다.
    const { groups, quota, confirms } = await this.prisma.$transaction(
      async (tx) => {
        // 프로젝트 × 종류별 합계를 DB에서 한 번에 계산한다 (GROUP BY project_id, type)
        const groups = await tx.usageEntry.groupBy({
          by: ['projectId', 'type'],
          where: {
            userId,
            type: { in: ['CONFIRM', 'RELEASE'] },
            createdAt: { gte: start, lt: end },
          },
          _sum: { quantity: true, freeQuantity: true, amountKrw: true, creditKrw: true },
        });
        const quota = await this.quota(tx, userId, target);
        // 날짜별 추이: 확정 행의 시각·장수·금액만 읽어 한국 날짜로 묶는다 (같은 스냅샷이라 위 합계와 어긋나지 않는다).
        // 한 달 확정 행은 생성 1건당 1행이라 많아야 수백 행: DB에서 날짜 함수로 묶는 대신 시간대를 코드 한 곳(month.ts)에서 맞춘다
        const confirms = await tx.usageEntry.findMany({
          where: { userId, type: 'CONFIRM', createdAt: { gte: start, lt: end } },
          select: { createdAt: true, quantity: true, amountKrw: true },
        });
        return { groups, quota, confirms };
      },
      // maxWait: 연결 풀이 바쁠 때 Prisma 기본값(2초)으로는 트랜잭션을 시작하지 못하고 500이 날 수 있다.
      // 잠그는 읽기가 없는 짧은 조회라 오래 기다려도 다른 요청을 막지 않으므로 세션 트랜잭션과 같은 10초로 둔다
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, maxWait: 10_000 },
    );
    const confirmedGroups = groups.filter((g) => g.type === 'CONFIRM');
    // 날짜별 합계 (금액은 Decimal로 더하고 마지막에 숫자로: 소수 단가 합계가 원장과 어긋나지 않게)
    const byDay = new Map<string, { images: number; amount: Prisma.Decimal }>();
    for (const c of confirms) {
      const day = currentKstDate(c.createdAt);
      const cur = byDay.get(day) ?? { images: 0, amount: new Prisma.Decimal(0) };
      cur.images += c.quantity;
      cur.amount = cur.amount.add(c.amountKrw);
      byDay.set(day, cur);
    }
    const daily: DailyUsage[] = [...byDay.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([date, v]) => ({ date, images: v.images, amountKrw: v.amount.toNumber() }));
    const projects = await this.prisma.project.findMany({
      where: { id: { in: confirmedGroups.map((g) => g.projectId) } },
      select: {
        id: true,
        publicId: true,
        title: true,
        workspace: { select: { publicId: true, name: true } },
      },
    });
    const projectById = new Map(projects.map((p) => [p.id, p]));

    const sumImages = (type: 'CONFIRM' | 'RELEASE') =>
      groups.filter((g) => g.type === type).reduce((n, g) => n + (g._sum.quantity ?? 0), 0);
    const freeImages = confirmedGroups.reduce((n, g) => n + (g._sum.freeQuantity ?? 0), 0);
    // 프로젝트별 Decimal 합계를 Decimal로 더하고 마지막에 한 번만 숫자로 바꾼다.
    // 숫자로 바꾼 뒤 더하면 소수 단가(예: 0.29 + 0.58)에서 0.8699999999999999처럼 원장·CSV 합계와 어긋난다
    const confirmedAmount = confirmedGroups
      .reduce((n, g) => n.add(g._sum.amountKrw ?? 0), new Prisma.Decimal(0))
      .toNumber();
    const creditPaid = confirmedGroups
      .reduce((n, g) => n.add(g._sum.creditKrw ?? 0), new Prisma.Decimal(0))
      .toNumber();
    const { creditKrw: balance } = await this.prisma.user.findUniqueOrThrow({
      where: { id: userId },
      select: { creditKrw: true },
    });

    return {
      month: target,
      confirmed: {
        images: sumImages('CONFIRM'),
        freeImages,
        amountKrw: confirmedAmount,
        creditKrw: creditPaid,
      },
      creditBalanceKrw: balance.toNumber(),
      weeklyCredit: this.weeklyView(await this.weeklyLeft(this.prisma, userId, plan.edition)),
      released: { images: sumImages('RELEASE') },
      quota,
      plan,
      daily,
      byProject: confirmedGroups
        .map((g) => {
          const project = projectById.get(g.projectId);
          return {
            projectId: project?.publicId ?? '',
            title: project?.title ?? '',
            // 어느 작업실의 프로젝트인지 (계정 합계라 여러 작업실이 섞인다)
            workspace: project
              ? { id: project.workspace.publicId, name: project.workspace.name }
              : null,
            images: g._sum.quantity ?? 0,
            freeImages: g._sum.freeQuantity ?? 0,
            amountKrw: Number(g._sum.amountKrw ?? 0),
          };
        })
        .sort((a, b) => b.images - a.images),
    };
  }

  // ---------- 운영자 명령 (src/cli/admin.ts, 고객 API 없음) ----------

  /**
   * 계정의 단가 설정과 한 달(month, 생략하면 이번 달)의 현황·청구 금액. 실패: 404 (없는 계정)
   *
   * [탈퇴한 계정도 보여 주는 이유]
   *   탈퇴해도 그 달까지 확정된 AI 사용량은 청구 대상이다 (원장 행은 지우지 않는다). 운영자가 정산하려면
   *   탈퇴한 계정의 사용량도 볼 수 있어야 한다. 결과의 account.deletedAt으로 탈퇴했음을 표시한다.
   *   단가를 바꾸는 명령(setUnitPrice)은 탈퇴한 계정을 404로 본다: 더 생성할 수 없는 계정의
   *   설정을 바꾸는 일은 없다.
   */
  async operatorPlan(uid: string, month: string = currentKstMonth()): Promise<OperatorUsagePlan> {
    const u = await this.prisma.user.findUnique({ where: { publicId: uid } });
    if (!u) throw new AppException('USER_NOT_FOUND', '사용자를 찾을 수 없어요.');
    const plan = await this.planFor(this.prisma, u.id, u);
    const { start, end } = kstMonthRange(month);
    const confirmed = await this.prisma.usageEntry.aggregate({
      where: { userId: u.id, type: 'CONFIRM', createdAt: { gte: start, lt: end } },
      _sum: { quantity: true, amountKrw: true, creditKrw: true },
    });
    return {
      account: {
        id: u.publicId,
        name: u.name,
        email: u.email,
        deletedAt: u.deletedAt?.toISOString() ?? null,
      },
      plan,
      quota: await this.quota(this.prisma, u.id, month),
      confirmed: {
        images: confirmed._sum.quantity ?? 0,
        // Decimal 합계를 마지막에 한 번만 숫자로 바꾼다 (summary와 같은 이유: 소수 단가 합계의 오차)
        // 크레딧으로 이미 낸 몫은 빼야 운영자가 이 숫자로 정산해도 이중 청구가 안 된다 (drawCredit: 일반 청구 = amount - credit)
        amountKrw: (confirmed._sum.amountKrw ?? new Prisma.Decimal(0))
          .sub(confirmed._sum.creditKrw ?? 0)
          .toNumber(),
      },
    };
  }

  /**
   * 장당 단가 설정 (원, 소수 둘째 자리까지). null이면 판 기본값·서버 기본값으로 되돌린다.
   * 다음 예약부터 적용된다. 이미 예약된 작업은 예약 때 단가로 확정·반환한다.
   * 실패: 400 VALIDATION_FAILED, 404
   */
  async setUnitPrice(uid: string, price: number | null): Promise<OperatorUsagePlan> {
    const wrong = price === null ? null : unitPriceError(price);
    if (wrong) throw new AppException('VALIDATION_FAILED', wrong);
    const u = await this.findUserForOperator(uid);
    await this.prisma.user.update({
      where: { id: u.id },
      // 문자열로 넘겨 2진 부동소수 오차 없이 저장한다 (예: 0.1 + 0.2 같은 값이 섞이지 않게)
      data: { aiImageUnitPriceKrw: price === null ? null : new Prisma.Decimal(price.toFixed(2)) },
    });
    return this.operatorPlan(uid);
  }

  // ---------- 다른 서비스와 같이 쓰는 함수 ----------

  /**
   * 계정 계약 단가 ?? 서버 기본값 → 혜택을 더하기 전의 "계정 단가".
   * 판(요금제)마다 단가는 없다. 실제 장당 단가는 계정 계약 단가가 없으면 고른 모델의 단가·기준 단가다 (ai-model.rules.ts modelUnitPrice).
   * 서버 기본값(.env AI_IMAGE_UNIT_PRICE_KRW)은 모델 목록이 비었거나 모델에 단가가 하나도 없을 때만 쓰는 마지막 기본값
   */
  private planOf(u: PlanColumns, ed: EditionPlan): UsagePlan {
    const price = resolveSetting(
      u.aiImageUnitPriceKrw === null ? null : Number(u.aiImageUnitPriceKrw),
      null,
      this.config.get('AI_IMAGE_UNIT_PRICE_KRW', { infer: true }),
    );
    return {
      unitPriceKrw: price.value,
      unitPriceSource: price.source,
      edition: ed.edition,
      discountPercent: 0,
    };
  }

  /**
   * 그 시각(at)의 계정 판(효과 있는 라이선스, 없으면 FREE).
   * 효과 있는 행들은 늘 같은 판이라(license.rules.ts currentLicense) 아무 행이나 하나 읽으면 된다.
   */
  private async editionPlan(db: Db, userId: bigint, at: Date): Promise<EditionPlan> {
    const [row] = await db.$queryRaw<{ edition: string }[]>`
      SELECT l.edition FROM account_licenses l
       WHERE l.user_id = ${userId} AND l.revoked_at IS NULL
         AND l.starts_at <= ${at} AND l.ends_at > ${at}
       LIMIT 1`;
    return { edition: (row?.edition ?? 'FREE') as PlanEdition };
  }

  /**
   * planOf(판 기본값까지) + 그 시각(at)에 기간 안인 단가 할인 = 지금 적용되는 단가. 사용량 화면·예약은 모두 이 값을 쓴다.
   *   단가 할인: 기간이 겹치는 혜택 중 가장 큰 할인율 하나 (benefit.rules.ts discountedUnitPrice)
   *   거둔 혜택(revoked_at)은 빼므로, 거둔 다음 예약부터 효과가 없다
   */
  async planFor(db: Db, userId: bigint, cols: PlanColumns, at = new Date()): Promise<UsagePlan> {
    return this.withGrants(
      db,
      userId,
      this.planOf(cols, await this.editionPlan(db, userId, at)),
      at,
    );
  }

  /** planFor + 계정의 단가 칸 읽기 (계정 id만 아는 쪽이 부른다) */
  async accountPlan(db: Db, userId: bigint, at = new Date()): Promise<UsagePlan> {
    const cols = await db.user.findUniqueOrThrow({ where: { id: userId }, select: PLAN_SELECT });
    return this.planFor(db, userId, cols, at);
  }

  /** 혜택을 더하기 전 단가(base)에 그 시각(at)에 기간 안인 단가 할인을 반영한다 (planFor의 뒷부분) */
  private async withGrants(
    db: Db,
    userId: bigint,
    base: UsagePlan,
    at = new Date(),
  ): Promise<UsagePlan> {
    const grants = await db.benefitGrant.findMany({
      where: {
        userId,
        revokedAt: null,
        type: 'PRICE_DISCOUNT',
        startsAt: { lte: at },
        endsAt: { gt: at },
      },
      select: { amount: true },
    });
    const discount = Math.max(0, ...grants.map((g) => g.amount));
    return {
      ...base,
      unitPriceKrw: discountedUnitPrice(base.unitPriceKrw, discount),
      discountPercent: discount,
    };
  }

  /**
   * 그 달의 장수 현황.
   *   used     = 그 달에 확정된 유료 장수 (무료로 덮은 장수 제외)
   *   reserved = 아직 정산되지 않은 예약 장수 (지금 생성 중인 작업). 이번 달을 볼 때만 센다
   *   free     = 남은 무료 장수. 이번 달을 볼 때만 센다
   *
   * [왜 확정·예약 합계를 SQL 한 문장으로 읽나?]
   *   생성 결과 반영은 한 트랜잭션에서 작업을 SUCCEEDED로 바꾸고 CONFIRM을 기록한다 (generation.service.ts run).
   *   확정 합계와 예약 합계를 서로 다른 문장으로 읽으면 그 사이 이 커밋이 끼어들어, 같은 작업이 양쪽에서 빠지거나
   *   양쪽에 모두 들어갈 수 있다. InnoDB는 한 문장(하위 쿼리 포함) 안의 일반 SELECT를 모두 같은 읽기 시점(스냅샷)으로 읽으므로
   *   두 합계를 한 문장의 하위 쿼리로 함께 읽으면 정산은 늘 "둘 다 반영 전" 또는 "둘 다 반영 뒤"로만 보인다.
   *   잠그는 읽기가 아니라서 조회 API가 예약·정산을 기다리게 하지 않는다.
   */
  async quota(db: Db, userId: bigint, month: string): Promise<MonthlyQuota> {
    const { start, end } = kstMonthRange(month);
    const isCurrent = month === currentKstMonth();
    // 지난달·다음 달을 볼 때는 생성 중인 예약을 세지 않는다 (예약은 "지금" 진행 중인 작업이라 이번 달에만 의미가 있다)
    const reservedSql = isCurrent ? this.reservedSql(userId, false) : Prisma.sql`0`;
    // 남은 무료 장수도 같은 문장에서 읽는다: 확정(settle)은 무료 장수를 빼고 CONFIRM을 쓰는 것을 한 트랜잭션에서 하므로,
    // 따로 읽으면 같은 장수가 "남은 무료"와 "확정"에 함께 들어가거나 둘 다에서 빠질 수 있다 (위 주석과 같은 이유)
    const freeSql = isCurrent
      ? Prisma.sql`(SELECT COALESCE(SUM(g.remaining), 0) FROM benefit_grants g
          WHERE g.user_id = ${userId} AND g.type = 'FREE_IMAGES' AND g.revoked_at IS NULL)`
      : Prisma.sql`0`;
    // free_quantity는 UNSIGNED라 SIGNED로 바꿔 뺀다 (MySQL은 부호 없는 값이 섞인 뺄셈 결과도 부호 없는 값으로 다룬다)
    const [row] = await db.$queryRaw<{ used: unknown; reserved: unknown; free: unknown }[]>`
      SELECT
        (SELECT COALESCE(SUM(c.quantity - CAST(c.free_quantity AS SIGNED)), 0)
           FROM usage_ledger c
          WHERE c.user_id = ${userId}
            AND c.type = 'CONFIRM'
            AND c.created_at >= ${start}
            AND c.created_at < ${end}) AS used,
        ${reservedSql} AS reserved,
        ${freeSql} AS free`;
    // SUM은 DECIMAL(Prisma.Decimal)로 돌아온다. 장수라 정수 범위 안이므로 숫자로 바꾼다
    return {
      month,
      used: Number(row?.used ?? 0),
      reserved: Number(row?.reserved ?? 0),
      free: Number(row?.free ?? 0),
    };
  }

  // ---------- 내부 함수 ----------

  /**
   * 아직 정산되지 않은 예약(지금 생성 중인 작업)의 장수 또는 금액(krw)을 구하는 하위 쿼리. quota()의 reserved, creditShortBy의 생성 중 금액.
   * 부르는 쪽이 다른 합계와 같은 문장 안에서 읽도록 SQL 조각으로 돌려준다 (quota 주석).
   *
   * [왜 생성 작업(generation_jobs)의 상태에서 출발하나?]
   *   "확정·반환 행이 붙지 않은 예약"을 원장에서 바로 찾으면 그 계정이 지금까지 쓴 원장 행 전부를 읽게 된다
   *   (작업마다 2~3행, 지우지 않고 쌓인다). 예약이 정산되지 않은 작업은 곧 아직 끝나지 않은(QUEUED·RUNNING) 작업이다:
   *   작업을 성공·실패·취소로 끝내는 조건부 update는 모두 같은 트랜잭션에서 settle·release를 부른다
   *   (generation.service.ts run·failUnfinished·cancel, draft.service.ts 큐 연결 실패). 그래서 (status, created_at) 인덱스로
   *   진행 중인 작업만 먼저 찾고, 그 작업의 예약 행을 UNIQUE(generation_job_id, type)로 찾아 이 계정 것만 더한다.
   *   비용은 지금 진행 중인 작업 수에 비례한다 (이력이 쌓여도 늘지 않는다).
   *   STRAIGHT_JOIN: 옵티마이저가 원장 쪽부터 읽는 계획을 고르지 않도록 읽는 순서를 고정한다.
   */
  private reservedSql(userId: bigint, krw: boolean): Prisma.Sql {
    const amount = krw ? Prisma.sql`l.amount_krw` : Prisma.sql`l.quantity`;
    return Prisma.sql`(
      SELECT COALESCE(SUM(${amount}), 0)
      FROM generation_jobs j
      STRAIGHT_JOIN usage_ledger l
        ON l.generation_job_id = j.id AND l.type = 'RESERVE'
      WHERE j.status IN ('QUEUED', 'RUNNING')
        AND l.user_id = ${userId}
        AND NOT EXISTS (
          SELECT 1 FROM usage_ledger s
          WHERE s.generation_job_id = j.id AND s.type IN ('CONFIRM', 'RELEASE')
        ))`;
  }

  /**
   * 확정 장수를 남은 무료 장수(FREE_IMAGES 혜택)에서 먼저 뺀다. settle 안에서만 부른다. @returns 무료로 덮은 장수
   *
   * [같은 작업을 두 번 빼지 않게]  settle은 skipDuplicates로 CONFIRM 행이 두 번 들어가는 것만 막는다.
   *   무료 장수는 원장 밖(benefit_grants)에서 줄이므로, 이미 CONFIRM이 있으면 빼지 않는다.
   *   settle을 부르는 트랜잭션은 작업 행을 잡고 있어(release 주석 [호출하는 쪽의 약속]) 이 확인과 기록 사이에 끼어들 수 없다.
   * [동시성]  같은 작업실의 다른 작업이 동시에 확정되면 둘 다 같은 남은 장수를 볼 수 있다. 그래서 읽은 값으로 바로 쓰지 않고
   *   "remaining >= 뺄 장수"를 조건으로 한 UPDATE로 뺀다. UPDATE는 늘 가장 최근에 커밋된 값을 보고 그 행을 잠그므로,
   *   두 확정이 같은 장수를 함께 빼 0 아래로 내려가는 일이 없다 (잠금 순서: 작업 행 → 혜택 행, 혜택 행은 id 순).
   *   조건이 맞지 않으면(그 사이 다른 확정이 먼저 썼거나 운영자가 거둠) 한 장씩 줄여 남은 만큼만 뺀다.
   *   shortcut: 그때 모자란 장수를 다음 혜택으로 넘기지 않는다 (동시 확정이 같은 혜택을 다툴 때만, 손님에게 불리한 쪽으로 몇 장 유료가 될 수 있음).
   *   흔해지면 혜택 행을 FOR UPDATE로 잠그고 다시 읽는다. 잠그는 읽기를 SQL로 쓰지 않은 이유: 사용량 조회 시점 e2e가 원장 합계를 읽는
   *   SQL 호출을 가로채므로, 확정 트랜잭션 안의 같은 종류 호출이 그 가로채기에 걸려 서로를 기다리게 된다.
   */
  private async drawFreeImages(
    db: Db,
    userId: bigint,
    generationJobId: bigint,
    confirmed: number,
  ): Promise<number> {
    const done = await db.usageEntry.count({ where: { generationJobId, type: 'CONFIRM' } });
    if (done > 0) return 0;
    const grants = await db.benefitGrant.findMany({
      where: { userId, type: 'FREE_IMAGES', revokedAt: null, remaining: { gt: 0 } },
      orderBy: { id: 'asc' },
      select: { id: true, remaining: true },
    });
    const { draws } = splitFree(
      confirmed,
      grants.map((g) => ({ id: g.id, remaining: g.remaining ?? 0 })),
    );
    let free = 0;
    for (const d of draws) {
      for (let take = d.take; take > 0; take--) {
        const { count } = await db.benefitGrant.updateMany({
          where: { id: d.id, revokedAt: null, remaining: { gte: take } },
          data: { remaining: { decrement: take } },
        });
        if (count > 0) {
          free += take;
          break;
        }
      }
    }
    return free;
  }

  /** 계정의 이번 주 기본 제공 크레딧 (주간 크레딧이 없으면 null). 크레딧 화면(사용자·관리자)이 잔액과 함께 보인다 */
  async weeklyCreditOf(userId: bigint): Promise<WeeklyCredit | null> {
    const { edition } = await this.accountPlan(this.prisma, userId);
    return this.weeklyView(await this.weeklyLeft(this.prisma, userId, edition));
  }

  /**
   * 계정의 한 주 무료 크레딧(limit)과 이번 주 남은 금액(left). 한 주 금액이 없거나 0이면 둘 다 0.
   * 운영자가 이번 주 중간에 금액을 낮춰 이미 쓴 금액보다 작아져도 남은 금액은 0에서 멈춘다 (weeklyRemaining). 쓴 기록은 그대로 둔다
   */
  private async weeklyLeft(
    db: Db,
    userId: bigint,
    edition: PlanEdition,
  ): Promise<{ limit: number; left: number }> {
    const limit = await this.weeklyLimit(db, userId, edition);
    if (limit <= 0) return { limit: 0, left: 0 };
    const u = await db.user.findUniqueOrThrow({
      where: { id: userId },
      select: { weeklyCreditStart: true, weeklyCreditUsed: true },
    });
    const left = weeklyRemaining(
      limit,
      { weeklyCreditStart: u.weeklyCreditStart, weeklyCreditUsed: u.weeklyCreditUsed.toNumber() },
      new Date(),
    );
    return { limit, left };
  }

  /**
   * 계정의 한 주 무료 크레딧(원). 단가와 같은 순서로 고른다 (plan.rules.ts resolveSetting):
   *   계정 설정(users.weekly_credit_krw, 관리자 사용자 상세) → 지금 판의 값(plan_entitlements.weekly_credit_krw, 관리자 요금제
   *   '기본 제공 크레딧') → 서버 기본값. 서버 기본값(.env FREE_WEEKLY_CREDIT_KRW)은 FREE에만 있고, 다른 판은 정하지 않으면 0(없음)이다.
   * [왜 판마다 두나?]  유료 판에도 "매주 N원은 무료"를 줄 수 있게 (운영자 요청). 쓰는 순서는 판과 상관없이 같다:
   *   주간 크레딧 → 프로모션·운영자 크레딧 → 일반 청구 (drawCredit)
   */
  private async weeklyLimit(db: Db, userId: bigint, edition: PlanEdition): Promise<number> {
    const u = await db.user.findUniqueOrThrow({
      where: { id: userId },
      select: { weeklyCreditKrw: true },
    });
    const row = await db.planEntitlement.findUnique({
      where: { edition },
      select: { weeklyCreditKrw: true },
    });
    return resolveSetting(
      u.weeklyCreditKrw,
      row?.weeklyCreditKrw ?? null,
      edition === 'FREE' ? this.config.get('FREE_WEEKLY_CREDIT_KRW', { infer: true }) : 0,
    ).value;
  }

  /** 화면에 보일 주간 크레딧 (주간 크레딧이 없으면 null) */
  private weeklyView(w: { limit: number; left: number }): WeeklyCredit | null {
    if (w.limit <= 0) return null;
    return {
      limitKrw: w.limit,
      remainingKrw: w.left,
      resetsAt: nextReset(new Date()).toISOString(),
    };
  }

  /** 크레딧(주간 + 잔액) 안에서만 만드는지: 모든 판에 적용, .env FREE_CREDIT_ONLY=false면 끈다 */
  private creditOnly(): boolean {
    return this.config.get('FREE_CREDIT_ONLY', { infer: true }) === 'true';
  }

  /**
   * 크레딧이 amount에 모자라면 쓸 수 있는 금액(잔액 - 생성 중 예약 금액, 0 아래는 0), 넉넉하면 null. reserve·estimateFor가 쓴다.
   * 생성 중 예약 금액은 quota와 같은 하위 쿼리(reservedSql)로 원 단위 합계를 읽는다 (잔액과 한 문장이라 같은 시점)
   */
  private async creditShortBy(
    db: Db,
    userId: bigint,
    amount: Prisma.Decimal,
    weekly: number, // 이번 주 남은 주간 무료 크레딧 (weeklyLeft)
  ): Promise<{ available: number } | null> {
    const [row] = await db.$queryRaw<
      { balance: Prisma.Decimal | null; reserved: Prisma.Decimal | number | null }[]
    >`
      SELECT (SELECT credit_krw FROM users WHERE id = ${userId}) AS balance,
             ${this.reservedSql(userId, true)} AS reserved`;
    const available = new Prisma.Decimal(row?.balance ?? 0)
      .add(weekly)
      .sub(new Prisma.Decimal(row?.reserved ?? 0));
    if (available.gte(amount)) return null;
    return { available: Math.max(0, Math.floor(available.toNumber())) };
  }

  /**
   * 확정 금액(paid, 무료 장수를 뺀 청구 금액)을 크레딧 잔액에서 먼저 낸다. settle 안에서만 부른다. @returns 크레딧으로 낸 금액
   * [같은 작업을 두 번 빼지 않게]  drawFreeImages와 같다: 이미 CONFIRM이 있으면 빼지 않는다 (credit_ledger.generation_job_id UNIQUE도 막는다).
   * [동시성]  계정 행을 배타 잠금으로 읽고 뺀다: 같은 계정의 확정이 동시에 와도 하나씩 남은 잔액을 본다 (아래 [잠금 순서]).
   *   잔액보다 큰 몫은 일반 청구(amount_krw - credit_krw)로 남는다. 무료 계정은 예약 때 잔액을 확인해 두었으므로(reserve [크레딧]) 다 덮인다
   */
  private async drawCredit(
    db: Db,
    reserve: { userId: bigint; projectId: bigint },
    generationJobId: bigint,
    paid: Prisma.Decimal,
  ): Promise<Prisma.Decimal> {
    const zero = new Prisma.Decimal(0);
    if (paid.lte(0)) return zero;
    const done = await db.usageEntry.count({ where: { generationJobId, type: 'CONFIRM' } });
    if (done > 0) return zero;
    // 잠그기 전에 쓸 크레딧이 없으면 아무것도 잠그지 않는다 (크레딧이 없는 대부분의 확정은 지금까지와 같은 잠금만 쓴다)
    const peek = await db.user.findUniqueOrThrow({
      where: { id: reserve.userId },
      select: { creditKrw: true, weeklyCreditKrw: true },
    });
    // 주간 크레딧이 생길 곳이 하나도 없으면(계정 값·서버 기본값·판 값 모두 0·없음) 판을 읽지 않고 끝낸다:
    // 크레딧을 쓰지 않는 대부분의 확정이 지금까지와 같은 쿼리만 쓰게
    const maybeWeekly =
      (peek.weeklyCreditKrw ?? 0) > 0 ||
      this.config.get('FREE_WEEKLY_CREDIT_KRW', { infer: true }) > 0 ||
      (await db.planEntitlement.count({ where: { weeklyCreditKrw: { gt: 0 } } })) > 0;
    if (peek.creditKrw.lte(0) && !maybeWeekly) return zero;
    // 주간 무료 크레딧을 먼저, 남은 몫을 잔액(프로모션·운영자 크레딧)에서 (domains/credits/weekly-credit.rules.ts).
    // 한 주 금액은 계정·지금 판·서버 기본값 순서라(weeklyLimit) 판을 먼저 알아야 한다
    const wLimit = !maybeWeekly
      ? 0
      : await this.weeklyLimit(
          db,
          reserve.userId,
          (await this.accountPlan(db, reserve.userId)).edition,
        );
    if (peek.creditKrw.lte(0) && wLimit <= 0) return zero;
    // [잠금 순서]  프로젝트 행(공유) → 계정 행(배타). 예약은 프로젝트 행(배타) → 계정 행(배타) 순서라(lockWorkspaceForReserve),
    //   계정 행을 먼저 잡고 원장 INSERT(프로젝트 행 외래 키 공유 잠금)를 기다리면 예약과 서로를 기다린다. 프로젝트 행을 먼저 잡으면
    //   예약이 프로젝트 행에서 기다리고, 같은 계정의 확정끼리는 계정 행에서 차례로 줄을 선다
    await db.$queryRaw`SELECT id FROM projects WHERE id = ${reserve.projectId} FOR SHARE`;
    const [row] = await db.$queryRaw<
      { credit: Prisma.Decimal | null; ws: Date | null; wu: Prisma.Decimal | null }[]
    >`
      SELECT credit_krw AS credit, weekly_credit_start AS ws, weekly_credit_used AS wu
        FROM users WHERE id = ${reserve.userId} FOR UPDATE`;
    const now = new Date();
    const used = weeklyUsed(
      { weeklyCreditStart: row?.ws ?? null, weeklyCreditUsed: Number(row?.wu ?? 0) },
      now,
    );
    const takeW = Prisma.Decimal.min(new Prisma.Decimal(Math.max(0, wLimit - used)), paid);
    if (takeW.gt(0)) {
      // 이번 주로 다시 적는다: 지난주 기록이면 쓴 금액이 0에서 시작한다
      await db.user.update({
        where: { id: reserve.userId },
        data: { weeklyCreditStart: weekStart(now), weeklyCreditUsed: takeW.add(used) },
      });
    }
    const take = Prisma.Decimal.min(new Prisma.Decimal(row?.credit ?? 0), paid.sub(takeW));
    if (take.gt(0)) {
      // 잠근 값이라 applyCredit의 조건("잔액 >= 뺄 금액")이 늘 맞는다
      await applyCredit(db, reserve.userId, take.neg(), {
        source: 'GENERATION',
        reason: 'AI 시안',
        generationJobId,
      });
    }
    return take.gt(0) ? takeW.add(take) : takeW;
  }

  /** 운영자 명령의 대상 계정 (탈퇴한 계정은 없는 것으로 본다) */
  private async findUserForOperator(uid: string): Promise<User> {
    const u = await this.prisma.user.findFirst({ where: { publicId: uid, deletedAt: null } });
    if (!u) throw new AppException('USER_NOT_FOUND', '사용자를 찾을 수 없어요.');
    return u;
  }
}
