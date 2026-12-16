// 요금제: 판(FREE·PRO·MAX·ENTERPRISE)마다 월 구독 가격·기본 제공 크레딧·만들기 한도 (plan_entitlements). 관리자 화면 '요금제'만 읽고 바꾼다.
// 장당 단가는 판마다 두지 않는다: 계정 계약 단가 → 모델 단가 → 모델 기준 단가 (ai-model.rules.ts). 월 한도도 없다 (크레딧으로만 조절).
import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PlanEntitlement } from '../../generated/prisma/client';
import { Env } from '../../core/config/env.validation';
import { AppException } from '../../core/errors';
import { PrismaService } from '../../core/infra/prisma/prisma.service';
import {
  CreateLimits,
  monthlyPriceError,
  PLAN_EDITION_LABEL,
  PLAN_EDITIONS,
  PlanEdition,
} from './plan.rules';
import { AdminPutPlanPriceDto } from './plan.schema';

/** 판 한 줄. null = 정하지 않음 (서버 기본값을 따름) */
export interface PlanView {
  edition: PlanEdition;
  label: string; // 'FREE' · 'PRO' · 'MAX' · 'ENTERPRISE'
  monthlyPriceKrw: number | null; // 월 구독 가격(원). null = 팔지 않음 (PRO만 정할 수 있다)
  weeklyCreditKrw: number | null; // 기본 제공 크레딧(원/주). null = 없음 (FREE만 서버 기본값 defaults.freeWeeklyCreditKrw)
  maxWorkspaces: number | null; // 계정이 대표인 작업실 수 한도. null = 제한 없음 (plan.rules.ts [만들기 한도])
  maxProjectsPerWorkspace: number | null; // 작업실마다 프로젝트 수 한도(보관 포함). null = 제한 없음
  maxFilesPerProject: number | null; // 프로젝트마다 올린 자료 수 한도(휴지통 제외). null = 제한 없음
  updatedAt: string | null;
  updatedBy: string | null;
}

/** GET /api/plans */
export interface PlansView {
  // freeWeeklyCreditKrw: FREE 주간 무료 크레딧 (.env FREE_WEEKLY_CREDIT_KRW, 매주 수요일 12시 KST 초기화)
  defaults: { freeWeeklyCreditKrw: number };
  plans: PlanView[]; // FREE · PRO · MAX · ENTERPRISE 순서
}

@Injectable()
export class PlanService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService<Env, true>,
  ) {}

  async list(): Promise<PlansView> {
    const rows = await this.prisma.planEntitlement.findMany();
    const byEdition = new Map(rows.map((r) => [r.edition, r]));
    return {
      defaults: {
        freeWeeklyCreditKrw: this.config.get('FREE_WEEKLY_CREDIT_KRW', { infer: true }),
      },
      // 행이 없는 판도(마이그레이션이 넣지만 누가 지웠을 때) 빈 값으로 보인다
      plans: PLAN_EDITIONS.map((e) => planView(e, byEdition.get(e))),
    };
  }

  /**
   * 판 하나의 월 구독 가격 저장 (null = 팔지 않음). 실패: 400 VALIDATION_FAILED (PRO가 아닌 판에 숫자, 범위 밖).
   * 새로 시작하는 구독부터 적용된다: 이미 쓰는 구독은 시작할 때의 가격(subscriptions.price_krw)으로 계속 결제한다
   * (가격을 올릴 때 구독자에게 미리 알리고 동의를 받는 절차가 따로 필요해서, 몰래 오른 값으로 결제하지 않게)
   */
  async putPrice(dto: AdminPutPlanPriceDto, by: string, now = new Date()): Promise<PlanView> {
    if (dto.monthlyPriceKrw !== null) {
      const wrong = monthlyPriceError(dto.edition, dto.monthlyPriceKrw);
      if (wrong) throw new AppException('VALIDATION_FAILED', wrong);
    }
    const data = { monthlyPriceKrw: dto.monthlyPriceKrw, updatedAt: now, updatedBy: by };
    const row = await this.prisma.planEntitlement.upsert({
      where: { edition: dto.edition },
      update: data,
      create: { edition: dto.edition, ...data },
    });
    return planView(dto.edition, row);
  }

  /**
   * 판 하나의 기본 제공 크레딧(원/주) 저장 (null = 없음, FREE는 서버 기본값). @returns 바꾸기 전 값과 그 판 한 줄 (감사 기록용)
   * 이번 주에 이미 쓴 금액은 그대로 둔다: 낮추면 남은 금액이 0에서 멈추고(weeklyRemaining), 다음 수요일 12시부터 새 금액으로 시작한다
   */
  async putWeeklyCredit(
    edition: PlanEdition,
    weeklyCreditKrw: number | null,
    by: string,
    now = new Date(),
  ): Promise<{ from: number | null; plan: PlanView }> {
    const before = await this.prisma.planEntitlement.findUnique({ where: { edition } });
    const data = { weeklyCreditKrw, updatedAt: now, updatedBy: by };
    const row = await this.prisma.planEntitlement.upsert({
      where: { edition },
      update: data,
      create: { edition, ...data },
    });
    return { from: before?.weeklyCreditKrw ?? null, plan: planView(edition, row) };
  }

  /**
   * 판 하나의 만들기 한도 저장 (null = 제한 없음). @returns 바꾸기 전 값과 그 판 한 줄 (감사 기록의 바뀐 값)
   * 낮춰도 이미 넘긴 작업실·프로젝트는 그대로 두고 새로 만드는 것만 막는다 (plans/billing-account.ts)
   */
  async putLimits(
    edition: PlanEdition,
    // 자료 수 한도는 생략할 수 있다 (생략 = 지금 값 그대로: Prisma는 undefined 칸을 바꾸지 않는다)
    limits: Omit<CreateLimits, 'maxFilesPerProject'> & { maxFilesPerProject?: number | null },
    by: string,
    now = new Date(),
  ): Promise<{ from: CreateLimits; plan: PlanView }> {
    const before = await this.prisma.planEntitlement.findUnique({ where: { edition } });
    const data = { ...limits, updatedAt: now, updatedBy: by };
    const row = await this.prisma.planEntitlement.upsert({
      where: { edition },
      update: data,
      create: { edition, ...data },
    });
    return {
      from: {
        maxWorkspaces: before?.maxWorkspaces ?? null,
        maxProjectsPerWorkspace: before?.maxProjectsPerWorkspace ?? null,
        maxFilesPerProject: before?.maxFilesPerProject ?? null,
      },
      plan: planView(edition, row),
    };
  }

  /**
   * 판마다 기본 제공 크레딧(원/주). 정하지 않은 판은 0, FREE는 서버 기본값(.env FREE_WEEKLY_CREDIT_KRW)으로 채운다
   * (usage.service.ts weeklyLimit의 판 단계와 같은 규칙. 계정마다 따로 정한 값은 넣지 않는다 — 요금제 소개용).
   * 사용자 '요금제와 결제' 카드가 판마다 "매주 크레딧 N원"을 보이는 데 쓴다
   */
  async weeklyCredits(): Promise<Record<PlanEdition, number>> {
    const rows = await this.prisma.planEntitlement.findMany({
      select: { edition: true, weeklyCreditKrw: true },
    });
    const byEdition = new Map(rows.map((r) => [r.edition, r.weeklyCreditKrw]));
    const env = this.config.get('FREE_WEEKLY_CREDIT_KRW', { infer: true });
    return Object.fromEntries(
      PLAN_EDITIONS.map((e) => [e, byEdition.get(e) ?? (e === 'FREE' ? env : 0)]),
    ) as Record<PlanEdition, number>;
  }

  /** 그 판의 월 가격 (null = 팔지 않음). 구독 결제(domains/billing)가 읽는다 */
  async monthlyPrice(edition: PlanEdition): Promise<number | null> {
    const row = await this.prisma.planEntitlement.findUnique({ where: { edition } });
    return row?.monthlyPriceKrw ?? null;
  }
}

function planView(edition: PlanEdition, r: PlanEntitlement | undefined): PlanView {
  return {
    edition,
    label: PLAN_EDITION_LABEL[edition],
    monthlyPriceKrw: r?.monthlyPriceKrw ?? null,
    weeklyCreditKrw: r?.weeklyCreditKrw ?? null,
    maxWorkspaces: r?.maxWorkspaces ?? null,
    maxProjectsPerWorkspace: r?.maxProjectsPerWorkspace ?? null,
    maxFilesPerProject: r?.maxFilesPerProject ?? null,
    updatedAt: r?.updatedAt?.toISOString() ?? null,
    updatedBy: r?.updatedBy ?? null,
  };
}
