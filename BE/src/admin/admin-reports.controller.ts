// 쪽지 신고 처리 (관리자 화면 '신고'). 사용자 쪽 신고는 domains/messages.
//
//   GET   /api/reports?status=&page=&size=   신고 목록 (새로·처리됨·기각). 모든 역할이 본다
//   GET   /api/reports/:id/context           신고된 쪽지와 앞뒤 5개 — 운영자가 쪽지를 볼 수 있는 유일한 길이다
//   PATCH /api/reports/:id  { status, note }  처리됨·기각 (운영·지원·소유자)
//   POST  /api/reports/:id/hide               신고된 쪽지 숨기기 (양쪽 화면에서 '운영팀이 숨긴 쪽지예요')
// [개인정보]  받은편지함 전체를 보는 API는 없다. 신고가 들어온 쪽지 근처만 본다 (message.service.ts 상단).
// 쓰기는 감사 기록에 남긴다 (report.update · report.hide). 정지·운영팀 쪽지는 사용자 화면의 기존 API를 쓴다
import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { IsIn, IsOptional, IsString, MaxLength } from 'class-validator';
import { maskEmail } from '../core/common/utils/mask-email';
import { MessageReportStatus } from '../generated/prisma/client';
import { MessageService } from '../domains/messages/message.service';
import { AdminAuditService } from './admin-audit.service';
import { Actor } from './admin-auth.guard';
import type { AdminActor } from './admin-auth.service';
import { Can, Roles } from './admin-policy';
import { changesOf } from './audit-context';

// 신고된 쪽지 본문은 사용자 사이의 사적인 글이라, 처리하는 역할(운영·지원)과 소유자만 본다. 재무는 볼 이유가 없다 (OWNER는 Roles가 늘 통과시킨다)
const READERS = ['OPS', 'SUPPORT'] as const;
const STATUSES = ['NEW', 'RESOLVED', 'DISMISSED'] as const;

export class ReportStatusDto {
  @IsIn(STATUSES)
  status!: MessageReportStatus;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  note?: string;
}

@Controller('api')
export class AdminReportsController {
  constructor(
    private readonly messages: MessageService,
    private readonly audit: AdminAuditService,
  ) {}

  @Get('reports')
  @Roles(...READERS)
  async list(
    @Query('status') status?: string,
    @Query('page') page = '1',
    @Query('size') size = '50',
  ) {
    const st = (STATUSES as readonly string[]).includes(status ?? '')
      ? (status as MessageReportStatus)
      : undefined;
    const p = Math.max(1, Number(page) || 1);
    const s = Math.min(100, Math.max(1, Number(size) || 50));
    const r = await this.messages.adminReports(st, p, s);
    // 이메일은 가려서 보낸다 (사용자 목록과 같은 규칙). 상세는 사용자 화면에서 본다
    // 다른 관리자 목록과 같은 { items, page, size, total } 모양으로 돌려준다. 공통 응답 인터셉터가 이것을 { data, meta }로 바꾼다.
    // 예전엔 { data, meta }를 직접 돌려 인터셉터가 한 번 더 감싸(data.data) 관리자 화면의 목록이 배열이 아니어서 멈췄다
    return {
      items: r.data.map((x) => ({
        ...x,
        reporter: x.reporter && { ...x.reporter, email: maskEmail(x.reporter.email) },
        target: x.target && { ...x.target, email: maskEmail(x.target.email) },
      })),
      page: r.meta.page,
      size: r.meta.size,
      total: r.meta.total,
    };
  }

  @Get('reports/:id/context')
  @Roles(...READERS)
  context(@Param('id') id: string) {
    return this.messages.reportContext(id);
  }

  @Patch('reports/:id')
  @Can('reports')
  async update(@Actor() actor: AdminActor, @Param('id') id: string, @Body() dto: ReportStatusDto) {
    const note = dto.note?.trim() || null;
    const { before, after } = await this.messages.setReportStatus(id, dto.status, note, actor.id);
    await this.audit.record(actor, {
      action: 'report.update',
      target: { type: 'report', id },
      changes: changesOf(before, after),
    });
    return { ok: true };
  }

  @Post('reports/:id/hide')
  @HttpCode(HttpStatus.OK)
  @Can('reports')
  async hide(@Actor() actor: AdminActor, @Param('id') id: string) {
    await this.messages.hideReported(id);
    await this.audit.record(actor, { action: 'report.hide', target: { type: 'report', id } });
    return { hidden: true };
  }
}
