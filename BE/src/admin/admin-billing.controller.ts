// 로컬 관리자 API: 자동결제 구독·청구서 목록과 환불. 관리자 서버(src/admin/main.ts)에만 등록되고 공개 API 포트에는 없다.
// 역할: 보기·환불 모두 FINANCE (+OWNER, admin-policy.ts 표). 돈이 나가는 일(환불)은 감사 기록 billing.refund를 남긴다.
//
//   GET   /api/billing/subscriptions?status=&q=&page=&size=   구독 목록 (status = INCOMPLETE·ACTIVE·PAST_DUE·CANCELED·EXPIRED)
//   GET   /api/billing/invoices?status=&q=&page=&size=        청구서 목록 (status = PENDING·PAID·FAILED·CANCELED·REFUNDED)
//   GET   /api/billing/withdrawn?q=&page=&size=                 탈퇴한 사람의 결제 기록 (보관 기간 동안, 재무·소유자)
//   POST  /api/billing/invoices/:id/refund { reason, endLicense }  결제사 결제 취소(전액) → REFUNDED (+ 라이선스·구독 지금 끝내기)
import { Body, Controller, Get, HttpCode, Param, Post, Query } from '@nestjs/common';
import { BillingService } from '../domains/billing/billing.service';
import { AdminService } from './admin.service';
import { AdminAuditService } from './admin-audit.service';
import { Actor } from './admin-auth.guard';
import type { AdminActor } from './admin-auth.service';
import { Can, Roles } from './admin-policy';
import {
  AdminListInvoicesQuery,
  AdminListSubscriptionsQuery,
  AdminPageQuery,
  AdminRefundInvoiceDto,
} from './admin.schema';

@Controller('api/billing')
export class AdminBillingController {
  constructor(
    private readonly billing: BillingService,
    private readonly audit: AdminAuditService,
    private readonly admin: AdminService,
  ) {}

  @Get('withdrawn')
  @Roles('FINANCE')
  withdrawn(@Query() q: AdminPageQuery) {
    return this.admin.withdrawnRecords(q);
  }

  @Get('subscriptions')
  @Roles('FINANCE')
  subscriptions(@Query() q: AdminListSubscriptionsQuery) {
    return this.billing.adminSubscriptions(q);
  }

  @Get('invoices')
  @Roles('FINANCE')
  invoices(@Query() q: AdminListInvoicesQuery) {
    return this.billing.adminInvoices(q);
  }

  @Post('invoices/:id/refund')
  @Can('refunds')
  @HttpCode(200)
  async refund(
    @Actor() actor: AdminActor,
    @Param('id') id: string,
    @Body() dto: AdminRefundInvoiceDto,
  ) {
    const done = await this.billing.adminRefund(id, dto.reason, dto.endLicense);
    await this.audit.record(actor, {
      action: 'billing.refund',
      target: { type: 'invoice', id },
      summary: {
        userId: done.account.id,
        amountKrw: done.amountKrw,
        endLicense: dto.endLicense,
        reason: dto.reason,
      },
    });
    return done;
  }
}
