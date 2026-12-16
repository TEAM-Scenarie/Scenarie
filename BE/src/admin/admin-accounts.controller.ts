// 관리자 계정 관리·감사 기록 API. 모두 OWNER만 (@Roles 없음 = OWNER만, admin-policy.ts).
//
//   GET   /api/admins                          관리자 목록 (막힌 계정은 아래로)
//   POST  /api/admins       { email, name, role }   → 201 { admin, tempPassword } 임시 비밀번호는 이 응답에만 있다
//   PATCH /api/admins/:id   { name?, role? }
//   POST  /api/admins/:id/disable              막기 + 세션 끊기 (내 계정·마지막 OWNER는 안 됨)
//   POST  /api/admins/:id/enable               풀기 (잠금도 같이 풂)
//   POST  /api/admins/:id/totp/reset           2단계 인증 초기화 + 세션 끊기 → 다음 로그인에서 다시 등록
//   POST  /api/admins/:id/sessions/revoke      모든 세션 끊기
//   GET   /api/audit?adminId=&action=&target=&page=&size=   감사 기록 (최근 순)
//   GET   /api/audit/access?adminId=&action=&target=&page=&size=   관리자 조회 기록 (최근 순, target = 경로 :id 또는 응답에 담긴 사용자 id)
import { Body, Controller, Get, HttpCode, Param, Patch, Post, Query } from '@nestjs/common';
import { AdminAccountsService } from './admin-accounts.service';
import { AdminAuditService } from './admin-audit.service';
import { Actor } from './admin-auth.guard';
import { AdminAuditQuery, AdminCreateDto, AdminUpdateDto } from './admin-auth.schema';
import type { AdminActor } from './admin-auth.service';

@Controller('api')
export class AdminAccountsController {
  constructor(
    private readonly accounts: AdminAccountsService,
    private readonly audit: AdminAuditService,
  ) {}

  @Get('admins')
  list() {
    return this.accounts.list();
  }

  @Post('admins')
  create(@Actor() actor: AdminActor, @Body() dto: AdminCreateDto) {
    return this.accounts.create(actor, dto);
  }

  @Patch('admins/:id')
  update(@Actor() actor: AdminActor, @Param('id') id: string, @Body() dto: AdminUpdateDto) {
    return this.accounts.update(actor, id, dto);
  }

  @Post('admins/:id/disable')
  @HttpCode(200)
  disable(@Actor() actor: AdminActor, @Param('id') id: string) {
    return this.accounts.disable(actor, id);
  }

  @Post('admins/:id/enable')
  @HttpCode(200)
  enable(@Actor() actor: AdminActor, @Param('id') id: string) {
    return this.accounts.enable(actor, id);
  }

  @Post('admins/:id/totp/reset')
  @HttpCode(200)
  resetTotp(@Actor() actor: AdminActor, @Param('id') id: string) {
    return this.accounts.resetTotp(actor, id);
  }

  @Post('admins/:id/sessions/revoke')
  @HttpCode(200)
  revokeSessions(@Actor() actor: AdminActor, @Param('id') id: string) {
    return this.accounts.revokeSessions(actor, id);
  }

  @Get('audit')
  auditList(@Query() q: AdminAuditQuery) {
    return this.audit.list(q);
  }

  @Get('audit/access')
  accessList(@Query() q: AdminAuditQuery) {
    return this.audit.accessList(q);
  }
}
