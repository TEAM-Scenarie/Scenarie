// AI 사용량 조회 API. (3차)
// 사용량 기록(예약·확정·반환)은 시안 생성 흐름이 자동으로 남기고(domains/usage/usage.service.ts), 여기는 조회만 한다.
// 생성 전 예상 사용량은 시안 API의 GET /projects/:pid/drafts/estimate 에 있다.
// 요금제·사용량은 계정 단위라 /me 아래에 있다: 내가 대표인 작업실 전부의 합계를 본다 (usage.service.ts 상단 [계정별 한도·단가]).
// 계정별 한도·단가는 고객 API로 바꿀 수 없다 (운영자 명령 src/cli/admin.ts usage:*, 관리자 화면).
import { Controller, Get, Header, Query, StreamableFile } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { CurrentUser } from '../../core/common/decorators/current-user.decorator';
import { AuthUser } from '../../core/common/types/auth-user';
import { Paginated } from '../../core/common/response.interceptor';
import { UsageEntryView, UsageSummary } from './usage.model';
import { UsageEntriesQuery, UsageQuery } from './usage.schema';
import { UsageReportService } from './usage-report.service';
import { UsageService } from './usage.service';
import { PrismaService } from '../../core/infra/prisma/prisma.service';
import { creditSummary } from '../credits/credit.ledger';

// CSV 내보내기는 한 달치 원장을 모두 읽는 무거운 요청이라 같은 IP에서 분당 10회로 제한한다
const CSV_LIMIT = { default: { limit: 10, ttl: 60_000 } };

@ApiTags('usage')
@ApiBearerAuth()
@Controller('me/usage')
export class UsageController {
  constructor(
    private readonly usage: UsageService,
    private readonly report: UsageReportService,
    private readonly prisma: PrismaService,
  ) {}

  /**
   * 내 계정의 월별 AI 사용량 (?month=2026-10, 생략하면 이번 달). 내가 대표인 작업실 전부의 합계
   * 성공 200: { month, confirmed: { images, amountKrw }, released: { images }, quota, plan, byProject: [...] }
   *   plan: 지금 적용되는 한도·단가와 그 출처 (ACCOUNT = 계약 조건, EDITION = 판 기본값, DEFAULT = 서버 기본값)
   */
  @Get()
  summary(@CurrentUser() user: AuthUser, @Query() query: UsageQuery): Promise<UsageSummary> {
    return this.usage.summary(user.id, query.month);
  }

  /**
   * 내 크레딧 잔액과 최근 내역 50줄 (코드·운영자·AI 시안), FREE면 이번 주 무료 크레딧. 주간 몫을 먼저, 그다음 잔액으로 AI 시안 청구 금액을 낸다
   * 성공 200: { balanceKrw, entries: [{ source, amountKrw, balanceKrw, reason, createdAt }], weekly: { limitKrw, remainingKrw, resetsAt } | null }
   */
  @Get('credits')
  async credits(@CurrentUser() user: AuthUser) {
    return {
      ...(await creditSummary(this.prisma, user.id)),
      weekly: await this.usage.weeklyCreditOf(user.id),
    };
  }

  /**
   * 내 계정의 사용량 원장 상세 내역 (?month=2026-10&page=1&size=20, 최신부터)
   * 성공 200: { data: [{ createdAt, type, quantity, unitPriceKrw, amountKrw, workspace, project, draft, draftVersion,
   *                     generationJobId, requestedBy }], meta: { page, size, total } }
   * 실패: 400 VALIDATION_FAILED (month·page·size)
   */
  @Get('entries')
  entries(
    @CurrentUser() user: AuthUser,
    @Query() query: UsageEntriesQuery,
  ): Promise<Paginated<UsageEntryView>> {
    return this.report.entries(user.id, query);
  }

  /**
   * 내 계정의 한 달치 원장 CSV 다운로드 (?month=2026-10, 시간 순)
   * 성공 200: text/csv (UTF-8 BOM, 첫 줄 머리글). { data } 로 감싸지 않은 파일 그대로
   * 실패 (JSON): 400 VALIDATION_FAILED, 429
   */
  @Throttle(CSV_LIMIT)
  @Get('entries.csv')
  // 청구 내역이 담긴 파일이라 브라우저·프록시에 저장하지 않게 한다
  @Header('Cache-Control', 'no-store')
  csv(@CurrentUser() user: AuthUser, @Query() query: UsageQuery): Promise<StreamableFile> {
    return this.report.csv(user.id, query.month);
  }
}
