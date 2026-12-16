// 로컬 관리자 API: 개요·사용자·작업실·오류 보고. 관리자 서버(src/admin/main.ts)에만 등록되고 공개 API 포트에는 없다.
// 약속(요청·응답 모양)은 API 문서가 아니라 FE2 관리자 화면과 맞춘 문서를 따른다 (아래 목록이 그 요약).
//
//   GET   /api/overview                       숫자 요약 (사용자·작업실·프로젝트·이번 달 시안 이미지·코드·오류·운영 스위치)
//   GET   /api/overview/series?days=7|30|90    하루별 숫자 (개요 그래프)
//   POST  /api/users/:id/message { title, body }  운영팀 쪽지 (사용자 알림으로)
//   GET   /api/users?q=&status=&page=&size=     사용자 목록 (q: 이메일·이름·별명 일부, UID·ID는 정확히)
//   GET   /api/users/:id                       사용자 상세 (작업실·광고주 프로젝트 수·살아 있는 세션 수·로그인 방법)
//   POST  /api/users/:id/suspend   { reason }  정지 + 모든 기기 로그아웃
//   POST  /api/users/:id/unsuspend             정지 해제
//   POST  /api/users/:id/sessions/revoke       모든 기기 로그아웃
//   GET   /api/workspaces?q=&deleted=&plan=&sort=&page=&size=
//   GET   /api/workspaces/:id                  작업실 상세 (멤버·이번 달 사용량)
//   PATCH /api/users/:id/usage { unitPriceKrw? }   계정 AI 장당 단가 (CLI usage:price, 요금제는 계정 단위)
//   POST  /api/users/:id/license/revoke     계정 라이선스 끝내기 (효과 있는 라이선스를 지금 끝낸다)
//   GET   /api/users/:id/credits             계정 크레딧 잔액·최근 내역
//   POST  /api/users/:id/credits { amountKrw, reason }  크레딧 넣기(+)·빼기(-) (재무·소유자)
//   PUT   /api/users/:id/weekly-credit { weeklyCreditKrw }  이 계정만의 한 주 무료 크레딧 (null = 지금 판 값, 재무·소유자)
//   (라이선스 켜기·요금제 GET/PUT /api/plans는 admin-plans.controller.ts)
//   GET   /api/errors?page=&size=                      수집된 오류 (최근에 다시 난 순)
//   GET   /api/share-links?active=&q=&page=&size=     공유 링크 목록 (토큰·비밀번호 없이)
//   POST  /api/share-links/:id/revoke                  공유 링크 거두기 (새어 나간 링크·신고)
//
// [감사 기록]  쓰기마다 감사 기록 표(admin_audit_logs)와 서버 로그 'Admin' 한 줄: 누가(로그인한 관리자) 무엇을 어느 대상에.
//   도메인 서비스가 끝난 바로 뒤에 남긴다 (admin-audit.service.ts). 정지 사유도 남긴다: 정지 사유는 DB에 칸이 없어 여기가 유일한 기록이다.
// [역할]  메서드마다 @Roles. OWNER는 늘 된다 (admin-policy.ts 표)
import { Body, Controller, Get, HttpCode, Param, Patch, Post, Put, Query } from '@nestjs/common';
import { AdminWeeklyCreditDto } from '../domains/plans/plan.schema';
import { AdminAuditService } from './admin-audit.service';
import { Actor } from './admin-auth.guard';
import type { AdminActor } from './admin-auth.service';
import { Can, Roles } from './admin-policy';
import {
  AdminListShareLinksQuery,
  AdminListUsersQuery,
  AdminListWorkspacesQuery,
  AdminPageQuery,
  AdminReasonDto,
  AdminUsagePlanDto,
  AdminCreditDto,
  AdminMessageDto,
  AdminSeriesQuery,
} from './admin.schema';
import { AdminService } from './admin.service';
import { changesOf } from './audit-context';

@Controller('api')
export class AdminController {
  constructor(
    private readonly admin: AdminService,
    private readonly audit: AdminAuditService,
  ) {}

  @Get('overview')
  @Roles('OPS', 'SUPPORT', 'FINANCE')
  overview(@Actor() actor: AdminActor) {
    // 돈 숫자(결제)는 역할에 따라 null로 가린다 (admin.service.ts overview)
    return this.admin.overview(actor.role);
  }

  @Get('overview/series')
  @Roles('OPS', 'SUPPORT', 'FINANCE')
  series(@Actor() actor: AdminActor, @Query() q: AdminSeriesQuery) {
    return this.admin.series(q.days, actor.role);
  }

  // ---------- 사용자 ----------

  // 재무도 본다: 요금제·구독·청구서가 계정 단위라 사용자 상세에 있다
  @Get('users')
  @Roles('OPS', 'SUPPORT', 'FINANCE')
  users(@Query() q: AdminListUsersQuery) {
    return this.admin.listUsers(q);
  }

  @Get('users/:id')
  @Roles('OPS', 'SUPPORT', 'FINANCE')
  user(@Actor() actor: AdminActor, @Param('id') id: string) {
    return this.admin.userDetail(id, actor.role);
  }

  @Post('users/:id/suspend')
  @Can('userSuspend')
  @HttpCode(200)
  async suspend(@Actor() actor: AdminActor, @Param('id') id: string, @Body() dto: AdminReasonDto) {
    // 감사 기록은 정지와 같은 트랜잭션에서 남긴다 (admin.service.ts suspend [사유])
    return this.admin.suspend(actor, id, dto.reason);
  }

  @Post('users/:id/unsuspend')
  @Can('userSuspend')
  @HttpCode(200)
  async unsuspend(@Actor() actor: AdminActor, @Param('id') id: string) {
    const done = await this.admin.unsuspend(id);
    await this.audit.record(actor, { action: 'user.unsuspend', target: { type: 'user', id } });
    return done;
  }

  @Post('users/:id/sessions/revoke')
  @Can('userSessions')
  @HttpCode(200)
  async revokeSessions(@Actor() actor: AdminActor, @Param('id') id: string) {
    const done = await this.admin.revokeSessions(id);
    await this.audit.record(actor, {
      action: 'user.sessions.revoke',
      target: { type: 'user', id },
      summary: done,
    });
    return done;
  }

  @Post('users/:id/message')
  @Can('messages')
  @HttpCode(200)
  async message(@Actor() actor: AdminActor, @Param('id') id: string, @Body() dto: AdminMessageDto) {
    const done = await this.admin.sendMessage(id, dto.title, dto.body);
    // 내용도 남긴다: 운영팀이 사용자에게 무엇을 말했는지가 나중에 문의·분쟁의 근거가 된다
    await this.audit.record(actor, {
      action: 'user.message',
      target: { type: 'user', id },
      summary: { title: dto.title, body: dto.body },
    });
    return done;
  }

  // ---------- 작업실 ----------

  @Get('workspaces')
  @Roles('OPS', 'SUPPORT', 'FINANCE')
  workspaces(@Query() q: AdminListWorkspacesQuery) {
    return this.admin.listWorkspaces(q);
  }

  @Get('workspaces/:id')
  @Roles('OPS', 'SUPPORT', 'FINANCE')
  workspace(@Param('id') id: string) {
    return this.admin.workspaceDetail(id);
  }

  @Patch('users/:id/usage')
  @Can('workspaceUsage')
  async usage(@Actor() actor: AdminActor, @Param('id') id: string, @Body() dto: AdminUsagePlanDto) {
    const done = await this.admin.setUsagePlan(id, dto);
    await this.audit.record(actor, {
      action: 'account.usage',
      target: { type: 'user', id },
      summary: { ...dto },
    });
    return done;
  }

  @Get('users/:id/credits')
  @Roles('OPS', 'SUPPORT', 'FINANCE')
  credits(@Param('id') id: string) {
    return this.admin.credits(id);
  }

  @Post('users/:id/credits')
  @Can('credits')
  @HttpCode(200)
  async adjustCredit(
    @Actor() actor: AdminActor,
    @Param('id') id: string,
    @Body() dto: AdminCreditDto,
  ) {
    const done = await this.admin.adjustCredit(id, dto, actor.username);
    await this.audit.record(actor, {
      action: 'account.credit',
      target: { type: 'user', id },
      summary: { amountKrw: dto.amountKrw },
      // 잔액 '전 → 후': 넣고 뺀 금액만으로는 그때 잔액이 얼마였는지 기록에서 바로 안 보였다
      changes: changesOf(
        { creditKrw: done.balanceKrw - dto.amountKrw },
        { creditKrw: done.balanceKrw },
      ),
      reason: dto.reason,
    });
    return done;
  }

  @Put('users/:id/weekly-credit')
  @Can('credits')
  async weeklyCredit(
    @Actor() actor: AdminActor,
    @Param('id') id: string,
    @Body() dto: AdminWeeklyCreditDto,
  ) {
    const done = await this.admin.setWeeklyCredit(id, dto.weeklyCreditKrw);
    await this.audit.record(actor, {
      action: 'account.weekly_credit',
      target: { type: 'user', id },
      summary: { weeklyCreditKrw: dto.weeklyCreditKrw }, // 정한 값은 늘 (같은 값으로 다시 저장해도 기록에 보이게)
      changes: changesOf({ weeklyCreditKrw: done.from }, { weeklyCreditKrw: dto.weeklyCreditKrw }),
    });
    return done.view;
  }

  @Post('users/:id/license/revoke')
  @Can('licenseRevoke')
  @HttpCode(200)
  async revokeLicense(@Actor() actor: AdminActor, @Param('id') id: string) {
    const done = await this.admin.revokeLicense(id);
    await this.audit.record(actor, {
      action: 'account.license.revoke',
      target: { type: 'user', id },
      summary: { edition: done.current?.edition ?? null },
    });
    return done;
  }

  // ---------- 오류 보고 ----------

  @Get('errors')
  @Roles('OPS', 'SUPPORT')
  errors(@Query() q: AdminPageQuery) {
    return this.admin.listErrors(q);
  }

  // ---------- 공유 링크 ----------

  @Get('share-links')
  @Roles('OPS', 'SUPPORT')
  shareLinks(@Query() q: AdminListShareLinksQuery) {
    return this.admin.listShareLinks(q);
  }

  @Post('share-links/:id/revoke')
  @Can('shareLinksRevoke')
  @HttpCode(200)
  async revokeShareLink(@Actor() actor: AdminActor, @Param('id') id: string) {
    const done = await this.admin.revokeShareLink(id);
    await this.audit.record(actor, {
      action: 'share_link.revoke',
      target: { type: 'share_link', id },
      summary: done,
    });
    return done;
  }
}
