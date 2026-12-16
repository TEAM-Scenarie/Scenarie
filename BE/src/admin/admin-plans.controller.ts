// 로컬 관리자 API: 요금제(판별 단가·월 가격·기본 제공 크레딧)와 운영자 라이선스 켜기. 관리자 서버(src/admin/main.ts)에만 등록되고 공개 API 포트에는 없다.
// 로그인·역할 확인은 전역 가드(admin-auth.guard.ts). 역할: 요금제 보기 OPS·FINANCE, 단가 바꾸기·라이선스 켜기 OPS,
// 월 가격 바꾸기 FINANCE (admin-policy.ts 표)
//
//   GET   /api/plans                      판 네 줄 + 서버 기본값 { defaults, plans }. 판마다 장당 단가는 없다 (모델 단가·기준 단가, ai-model.rules.ts)
//   PUT   /api/plans/price                { edition, monthlyPriceKrw } 월 구독 가격 (null = 팔지 않음, 지금은 PRO만). 역할 FINANCE
//                                         단가와 따로 둔 이유: 가격은 돈이라 재무가, 단가는 운영이 정한다 (admin-policy.ts 표)
//   PUT   /api/plans/weekly-credit        { edition, weeklyCreditKrw } 판의 기본 제공 크레딧(원/주, null = 없음·FREE는 서버 기본값). 역할 FINANCE
//   GET   /api/ai-models                  AI 이미지 모델 목록 (꺼진 것까지, 공급사 모델 이름·단가)
//   POST  /api/ai-models                  { model, label, description?, unitPriceKrw?, listPriceKrw?, enabled?, isDefault?, sortOrder? } 모델 더하기
//   PATCH /api/ai-models/:id              보낸 칸만 바꾸기 (켜기·끄기·기본·단가·이름·순서). 역할: 단가라 월 가격과 같이 FINANCE
//   DELETE /api/ai-models/:id             모델 지우기 (기본 모델은 안 됨). 이미 만든 시안은 모델·단가를 복사해 둬서 영향 없음. 역할 FINANCE
//   POST  /api/users/:id/license     { edition: PRO|ENTERPRISE, period: { value, unit }, note? } 계정 라이선스 켜기 (영업 계약, 키 없이)
//                                         제품 키와 같은 규칙: 같은 판이면 끝에 이어 붙이고, 다른 판이면 지금부터 (이전 것은 지금 끝남)
import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Put } from '@nestjs/common';
import { AdminAiModelView, AiModelService } from '../domains/ai-models/ai-model.service';
import { AdminCreateAiModelDto, AdminUpdateAiModelDto } from '../domains/ai-models/ai-model.schema';
import { PlanService, PlansView, PlanView } from '../domains/plans/plan.service';
import { AdminPutPlanPriceDto, AdminPutPlanWeeklyCreditDto } from '../domains/plans/plan.schema';
import { AdminGrantLicenseDto } from '../domains/redeem-codes/redeem-code.schema';
import { RedeemCodeService } from '../domains/redeem-codes/redeem-code.service';
import { AdminAuditService } from './admin-audit.service';
import { Actor } from './admin-auth.guard';
import type { AdminActor } from './admin-auth.service';
import { Can, Roles } from './admin-policy';
import { changesOf } from './audit-context';

@Controller('api')
export class AdminPlansController {
  constructor(
    private readonly plans: PlanService,
    private readonly codes: RedeemCodeService,
    private readonly audit: AdminAuditService,
    private readonly aiModels: AiModelService,
  ) {}

  @Get('ai-models')
  @Roles('OPS', 'FINANCE')
  listModels(): Promise<AdminAiModelView[]> {
    return this.aiModels.adminList();
  }

  @Post('ai-models')
  @Can('planPrice')
  async createModel(
    @Actor() actor: AdminActor,
    @Body() dto: AdminCreateAiModelDto,
  ): Promise<AdminAiModelView> {
    const done = await this.aiModels.adminCreate(dto);
    await this.audit.record(actor, {
      action: 'ai_model.create',
      target: { type: 'ai_model', id: done.id },
      summary: {
        model: done.model,
        unitPriceKrw: done.unitPriceKrw,
        isDefault: done.isDefault,
      },
    });
    return done;
  }

  @Patch('ai-models/:id')
  @Can('planPrice')
  async updateModel(
    @Actor() actor: AdminActor,
    @Param('id') id: string,
    @Body() dto: AdminUpdateAiModelDto,
  ): Promise<AdminAiModelView> {
    // 바꾸기 전 값: 감사 기록에 보낸 칸의 '전 → 후'를 남기려고 (보내지 않은 칸은 바꾸지 않은 칸)
    const before = (await this.aiModels.adminList()).find((m) => m.id === id);
    const done = await this.aiModels.adminUpdate(id, dto);
    await this.audit.record(actor, {
      action: 'ai_model.update',
      target: { type: 'ai_model', id },
      changes: changesOf(before as Record<string, unknown> | undefined, { ...dto }),
    });
    return done;
  }

  @Get('plans')
  @Roles('OPS', 'FINANCE')
  list(): Promise<PlansView> {
    return this.plans.list();
  }

  /** 모델 지우기. 기본 모델은 400. 지우기 전 값을 감사 기록에 남긴다 (단가·기준 단가를 나중에 확인할 수 있게) */
  @Delete('ai-models/:id')
  @Can('planPrice')
  async deleteModel(@Actor() actor: AdminActor, @Param('id') id: string): Promise<{ ok: true }> {
    const gone = await this.aiModels.adminDelete(id);
    await this.audit.record(actor, {
      action: 'ai_model.delete',
      target: { type: 'ai_model', id },
      summary: {
        model: gone.model,
        label: gone.label,
        unitPriceKrw: gone.unitPriceKrw,
        listPriceKrw: gone.listPriceKrw,
        enabled: gone.enabled,
      },
    });
    return { ok: true };
  }

  @Put('plans/price')
  @Can('planPrice')
  async putPrice(@Actor() actor: AdminActor, @Body() dto: AdminPutPlanPriceDto): Promise<PlanView> {
    // 바꾸기 전 가격은 그 판 한 줄만 읽는다 (판 목록 전체를 읽지 않게)
    const from = await this.plans.monthlyPrice(dto.edition);
    const done = await this.plans.putPrice(dto, actor.username);
    await this.audit.record(actor, {
      action: 'plan.price',
      target: { type: 'plan', id: dto.edition },
      // 정한 값은 늘 남긴다: 같은 값으로 다시 저장하면 changes는 비지만 '누가 언제 이 값으로 정했나'는 남아야 한다
      summary: { monthlyPriceKrw: done.monthlyPriceKrw },
      changes: changesOf({ monthlyPriceKrw: from }, { monthlyPriceKrw: done.monthlyPriceKrw }),
    });
    return done;
  }

  @Put('plans/weekly-credit')
  @Can('planPrice')
  async putWeeklyCredit(
    @Actor() actor: AdminActor,
    @Body() dto: AdminPutPlanWeeklyCreditDto,
  ): Promise<PlanView> {
    const done = await this.plans.putWeeklyCredit(dto.edition, dto.weeklyCreditKrw, actor.username);
    await this.audit.record(actor, {
      action: 'plan.weekly_credit',
      target: { type: 'plan', id: dto.edition },
      summary: { weeklyCreditKrw: dto.weeklyCreditKrw }, // 정한 값은 늘 (위 plan.price와 같은 이유)
      changes: changesOf({ weeklyCreditKrw: done.from }, { weeklyCreditKrw: dto.weeklyCreditKrw }),
    });
    return done.plan;
  }

  @Post('users/:id/license')
  @Can('licenseGrant')
  @HttpCode(200)
  async grant(
    @Actor() actor: AdminActor,
    @Param('id') id: string,
    @Body() dto: AdminGrantLicenseDto,
  ) {
    const done = await this.codes.adminGrantLicense(id, dto.edition, dto.period, dto.note ?? '');
    await this.audit.record(actor, {
      action: 'account.license.grant',
      target: { type: 'user', id },
      summary: { period: dto.period, extended: done.extended },
      changes: changesOf(
        { edition: done.before?.edition ?? 'FREE', endsAt: done.before?.endsAt ?? null },
        { edition: dto.edition, endsAt: done.endsAt },
      ),
      reason: dto.note || undefined,
    });
    return done;
  }
}
