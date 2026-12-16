// 로컬 관리자 API: 코드(프로모션 코드·제품 키) 관리. 관리자 서버(src/admin/main.ts)에만 등록되고 공개 API 포트에는 없다.
// 로직은 사용자 API와 같은 RedeemCodeService(domains/redeem-codes)에 있다. 여기서는 요청 받기 → 서비스 호출만 한다.
//
//   GET   /api/codes                       목록 (?kind=promo|key &edition=PRO|MAX|ENTERPRISE &status=active|disabled|expired|used_up &q=검색어, 최근 500개)
//   GET   /api/codes/counts                종류별 코드 수 { promo, key } (화면 탭 옆 숫자)
//   GET   /api/codes.csv                   같은 조건의 CSV (UTF-8 BOM)
//   POST  /api/codes                       만들기 → 만든 코드 목록 (제품 키는 이 응답에서 바로 복사·CSV로 받는다)
//   PATCH /api/codes/:code                 { disabled } 사용 중지·다시 켜기
//   DELETE /api/codes/:code                지우기 (등록 안 된 코드, 또는 혜택·라이선스를 모두 거둔 코드. 효과가 남았으면 409 CODE_IN_USE)
//   POST  /api/codes/delete                { codes } 여러 개 지우기 (하나라도 막히면 아무것도 안 지운다)
//   GET   /api/codes/:code/redemptions     이 코드를 등록한 사람과 혜택을 받은 작업실
//   POST  /api/grants/:id/revoke           혜택 거두기 (이후 효과 없음, 지난 사용량은 그대로)
import {
  Body,
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  Param,
  Patch,
  Post,
  Query,
  StreamableFile,
} from '@nestjs/common';
import { normalizeCode } from '../domains/redeem-codes/redeem-code.rules';
import {
  AdminCreateCodesDto,
  AdminDeleteCodesDto,
  AdminListCodesQuery,
  AdminToggleCodeDto,
} from '../domains/redeem-codes/redeem-code.schema';
import {
  AdminCodeView,
  AdminRedemptionView,
  GrantView,
  RedeemCodeService,
} from '../domains/redeem-codes/redeem-code.service';
import { AdminAuditService } from './admin-audit.service';
import { Actor } from './admin-auth.guard';
import type { AdminActor } from './admin-auth.service';
import { Can, Roles } from './admin-policy';

// 역할: 보기(목록·CSV·등록한 사람)는 OPS·SUPPORT, 만들기·막기·혜택 거두기는 OPS (OWNER는 늘, admin-policy.ts 표)
@Controller('api')
export class AdminCodesController {
  constructor(
    private readonly codes: RedeemCodeService,
    private readonly audit: AdminAuditService,
  ) {}

  @Get('codes')
  @Roles('OPS', 'SUPPORT')
  list(@Query() query: AdminListCodesQuery): Promise<AdminCodeView[]> {
    return this.codes.adminList(query);
  }

  @Get('codes/counts')
  @Roles('OPS', 'SUPPORT')
  counts(): Promise<{ promo: number; key: number }> {
    return this.codes.adminCounts();
  }

  @Get('codes.csv')
  @Roles('OPS', 'SUPPORT')
  @Header('Cache-Control', 'no-store')
  async csv(@Query() query: AdminListCodesQuery): Promise<StreamableFile> {
    const body = await this.codes.adminCsv(query);
    return new StreamableFile(Buffer.from(body, 'utf8'), {
      type: 'text/csv; charset=utf-8',
      disposition: 'attachment; filename="scenarie-codes.csv"',
    });
  }

  @Post('codes')
  @Can('codesWrite')
  async create(
    @Actor() actor: AdminActor,
    @Body() dto: AdminCreateCodesDto,
  ): Promise<AdminCodeView[]> {
    const made = await this.codes.adminCreate(dto);
    // 제품 키 글자는 기록에 남기지 않는다 (기록을 볼 수 있는 사람이 키를 그대로 쓸 수 있다). 몇 개를 만들었는지만.
    // 프로모션 코드는 여러 사람에게 알리는 글자라 대상 id로 남긴다 (나중에 '이 코드 누가 만들었지'를 찾으려고)
    await this.audit.record(actor, {
      action: 'code.create',
      target: {
        type: 'code',
        id: dto.kind === 'promo' && made.length === 1 ? made[0].code : dto.kind,
      },
      summary: {
        kind: dto.kind,
        count: made.length,
        edition: made[0]?.edition ?? null,
        period: made[0]?.period ?? null,
        benefits: made[0]?.benefits.map((b) => b.label).join(' + '),
        note: dto.note,
      },
    });
    return made;
  }

  @Patch('codes/:code')
  @Can('codesWrite')
  async toggle(
    @Actor() actor: AdminActor,
    @Param('code') code: string,
    @Body() dto: AdminToggleCodeDto,
  ): Promise<AdminCodeView> {
    const done = await this.codes.adminSetDisabled(normalizeCode(code), dto.disabled);
    // 제품 키는 앞 5자만 (위 code.create와 같은 이유)
    await this.audit.record(actor, {
      action: dto.disabled ? 'code.disable' : 'code.enable',
      target: { type: 'code', id: done.kind === 'key' ? `${done.code.slice(0, 5)}…` : done.code },
      summary: { kind: done.kind, disabled: dto.disabled },
    });
    return done;
  }

  @Delete('codes/:code')
  @Can('codesWrite')
  async remove(@Actor() actor: AdminActor, @Param('code') code: string) {
    return this.removeMany(actor, [normalizeCode(code)]);
  }

  @Post('codes/delete')
  @Can('codesWrite')
  @HttpCode(200)
  async removeBulk(@Actor() actor: AdminActor, @Body() dto: AdminDeleteCodesDto) {
    return this.removeMany(actor, dto.codes.map(normalizeCode));
  }

  /** 지우고 코드마다 감사 기록. 제품 키는 앞 5자·뒤 4자만 남긴다 (code.create와 같은 이유: 기록을 보는 사람이 키를 쓸 수 없게) */
  private async removeMany(actor: AdminActor, codes: string[]) {
    const done = await this.codes.adminDelete(codes);
    for (const d of done.deleted) {
      await this.audit.record(actor, {
        action: 'code.delete',
        target: {
          type: 'code',
          id: d.kind === 'KEY' ? `${d.code.slice(0, 5)}…${d.code.slice(-4)}` : d.code,
        },
        summary: { kind: d.kind },
      });
    }
    return { deleted: done.deleted.length };
  }

  @Get('codes/:code/redemptions')
  @Roles('OPS', 'SUPPORT')
  redemptions(@Param('code') code: string): Promise<AdminRedemptionView[]> {
    return this.codes.adminRedemptions(normalizeCode(code));
  }

  @Post('grants/:id/revoke')
  @Can('grantsRevoke')
  @HttpCode(200)
  async revoke(@Actor() actor: AdminActor, @Param('id') id: string): Promise<GrantView> {
    const g = await this.codes.adminRevokeGrant(id);
    await this.audit.record(actor, {
      action: 'grant.revoke',
      target: { type: 'grant', id },
      summary: { label: g.label },
    });
    return g;
  }
}
