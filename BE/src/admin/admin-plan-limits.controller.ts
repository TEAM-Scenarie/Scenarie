// 로컬 관리자 API: 판별 만들기 한도 (계정이 대표인 작업실 수 · 작업실마다 프로젝트 수). 관리자 서버에만 등록된다.
//   PUT /api/plans/limits   { edition, maxWorkspaces, maxProjectsPerWorkspace } (null = 제한 없음). 역할 FINANCE·소유자 (월 가격과 같은 표 planPrice)
// 요금제 다른 칸(월 가격·크레딧)과 컨트롤러를 나눈 이유: 같은 화면의 다른 줄이지만 바꾸는 값·검사가 따로라 파일을 작게 둔다.
// 한도를 쓰는 곳은 plans/billing-account.ts (작업실 만들기·되살리기·대표 넘기기, 프로젝트 만들기)
import { Body, Controller, Put } from '@nestjs/common';
import { PlanService, PlanView } from '../domains/plans/plan.service';
import { AdminPutPlanLimitsDto } from '../domains/plans/plan.schema';
import { AdminAuditService } from './admin-audit.service';
import { Actor } from './admin-auth.guard';
import type { AdminActor } from './admin-auth.service';
import { Can } from './admin-policy';
import { changesOf } from './audit-context';

@Controller('api')
export class AdminPlanLimitsController {
  constructor(
    private readonly plans: PlanService,
    private readonly audit: AdminAuditService,
  ) {}

  @Put('plans/limits')
  @Can('planPrice')
  async putLimits(
    @Actor() actor: AdminActor,
    @Body() dto: AdminPutPlanLimitsDto,
  ): Promise<PlanView> {
    const to = {
      maxWorkspaces: dto.maxWorkspaces,
      maxProjectsPerWorkspace: dto.maxProjectsPerWorkspace,
      // 자료 수는 보냈을 때만 바꾼다 (생략 = 그대로. 감사 기록에도 보낸 칸만 남는다)
      ...(dto.maxFilesPerProject !== undefined && { maxFilesPerProject: dto.maxFilesPerProject }),
    };
    const done = await this.plans.putLimits(dto.edition, to, actor.username);
    // 바뀌기 전 → 후를 함께 남긴다: 한도를 낮춘 뒤 "왜 못 만들지?" 문의가 오면 언제 누가 얼마로 바꿨는지 바로 찾게
    await this.audit.record(actor, {
      action: 'plan.limits',
      target: { type: 'plan', id: dto.edition },
      // 다른 감사 기록과 같은 모양(changes: { 칸: { from, to } })이라 관리자 화면이 전→후 표로 그린다
      summary: { changes: changesOf({ ...done.from }, to) },
    });
    return done.plan;
  }
}
