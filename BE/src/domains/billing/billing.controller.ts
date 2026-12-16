// 자동결제 구독 API. 요금제는 계정 단위라 /me 아래에 있다 (내 설정 > '요금제와 결제' 화면, FE2 settings).
// 흐름은 billing.service.ts 상단 주석.
//
//   GET  /me/billing             지금 구독·최근 청구서·PRO 가격·카드 등록 창에 넣을 값
//   POST /me/billing/subscribe   { authKey, customerKey, edition? } 카드 등록 결과로 구독 시작 (첫 달 결제, edition PRO|MAX 생략 = PRO)
//   POST /me/billing/plan        { edition } 구독 중인 판 바꾸기 (올리기는 바로 + 남은 기간 차액 결제, 내리기는 다음 결제일부터)
//   POST /me/billing/card        { authKey, customerKey } 카드 바꾸기 (결제가 밀렸으면 바로 다시 결제)
//   POST /me/billing/cancel      해지 (기간 끝에 끝남. 결제가 밀린 중이면 지금 끝남)
//   POST /me/billing/resume      해지 취소 (기간이 끝나기 전에만)
//   POST /billing/webhooks/toss  [공개] 결제사 알림 (본문을 믿지 않고 결제사에 다시 물어 확인)
// 환불·구독 목록은 로컬 관리자 서버(src/admin/admin-billing.controller.ts)에만 있다.
import { Body, Controller, Get, HttpCode, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { CurrentUser } from '../../core/common/decorators/current-user.decorator';
import { Public } from '../../core/common/decorators/public.decorator';
import { Idempotent } from '../../core/common/idempotency/idempotent.decorator';
import { AuthUser } from '../../core/common/types/auth-user';
import { BillingAuthDto, BillingPlanDto } from './billing.schema';
import { BillingService, BillingView } from './billing.service';

@ApiTags('billing')
@ApiBearerAuth()
@Controller('me/billing')
export class BillingController {
  constructor(private readonly billing: BillingService) {}

  @Get()
  view(@CurrentUser() user: AuthUser): Promise<BillingView> {
    return this.billing.view(user.id);
  }

  /**
   * 성공 200: BillingView (subscription.status ACTIVE). 결제 실패는 402 PAYMENT_FAILED (구독은 시작되지 않음, 청구서 FAILED가 남는다)
   * Idempotency-Key를 받는다: 응답 전에 끊겨 다시 보낸 같은 클릭이 두 번 결제되지 않게 (서버도 잠금·PENDING 확인으로 한 번 더 막는다)
   */
  @Post('subscribe')
  @HttpCode(200)
  @Idempotent()
  subscribe(@CurrentUser() user: AuthUser, @Body() dto: BillingAuthDto): Promise<BillingView> {
    return this.billing.subscribe(user.id, dto);
  }

  /** 구독 중인 판 바꾸기 (PRO ↔ MAX, 다음 결제일부터). 성공 200: BillingView */
  @Post('plan')
  @HttpCode(200)
  plan(@CurrentUser() user: AuthUser, @Body() dto: BillingPlanDto): Promise<BillingView> {
    return this.billing.changePlan(user.id, dto.edition);
  }

  @Post('card')
  @HttpCode(200)
  @Idempotent()
  card(@CurrentUser() user: AuthUser, @Body() dto: BillingAuthDto): Promise<BillingView> {
    return this.billing.changeCard(user.id, dto);
  }

  @Post('cancel')
  @HttpCode(200)
  cancel(@CurrentUser() user: AuthUser): Promise<BillingView> {
    return this.billing.cancel(user.id);
  }

  @Post('resume')
  @HttpCode(200)
  resume(@CurrentUser() user: AuthUser): Promise<BillingView> {
    return this.billing.resume(user.id);
  }
}

/**
 * 결제사 웹훅. 로그인 없이 결제사가 부른다 (@Public). 누구나 부를 수 있으므로 본문의 상태를 믿지 않는다:
 * 주문 번호로 우리 청구서를 찾고, 결제사 API에 다시 물어 본 결과만 반영한다. 처리했거나 처리할 것이 없으면(모르는 주문·이미 반영함) 200
 * (결제사가 같은 알림을 계속 다시 보내지 않게). 결제사 조회·DB가 실패하면 500: 결제사가 나중에 다시 보내 알림이 사라지지 않는다
 */
@ApiTags('billing')
@Controller('billing/webhooks')
export class BillingWebhookController {
  constructor(private readonly billing: BillingService) {}

  @Public()
  @Post('toss')
  @HttpCode(200)
  toss(@Body() body: Record<string, unknown>): Promise<{ ok: true }> {
    return this.billing.webhook(body);
  }
}
