// 자동결제 구독 (PRO 월 구독, 토스페이먼츠 자동결제(빌링)). 요금제는 계정(사람) 단위라 구독도 계정에 붙는다:
// 계정 주인이 카드를 등록하고 구독하면 첫 달을 바로 결제하고, 그 뒤로는 점검(billing.sweeper.ts)이 달마다 같은 카드로 결제한다.
// 결제가 될 때마다 그 기간만큼 계정에 PRO 라이선스를 준다 (redeem-code.service.ts grantSubscriptionLicense, source SUBSCRIPTION).
// 그 계정이 대표(OWNER)인 작업실 전부가 PRO가 된다 (plans/billing-account.ts). 팀원·광고주는 결제하지 않는다.
// 기간·다시 시도·일할 계산 없음 같은 규칙은 billing.rules.ts 상단 주석.
//
// [흐름]
//   1) 화면: GET /me/billing → { provider, clientKey, customerKey, proPriceKrw, ... }
//      토스면 SDK 카드 등록 창(customerKey) → successUrl?authKey=…&customerKey=… / 가짜 결제면 '테스트 결제' 확인 창
//   2) POST /me/billing/subscribe { authKey, customerKey } → 빌링키 받기 → 첫 달 결제 → 구독 ACTIVE + 청구서 PAID + PRO 라이선스
//   3) 점검: 기간 끝 1시간 전에 갱신 결제 → 라이선스를 결제한 날 수만큼 이어 붙임. 실패하면 PAST_DUE → 1·3·7일 뒤 다시 → EXPIRED
//   4) 해지 = 기간 끝에 끝남(cancel_at_period_end), 끝나기 전 해지 취소. 카드 바꾸기 = 빌링키 다시 받기. 환불 = 관리자 화면만
//   5) 웹훅 POST /billing/webhooks/toss: 본문을 믿지 않고 주문 번호로 결제사에 다시 물어 청구서를 맞춘다 (같은 알림이 여러 번 와도 한 번만 바뀐다)
//   6) 안내: 결제됨·갱신 실패·만료·해지 예약·해지됨은 그 상태를 쓰는 트랜잭션에서 billing-notice.service.ts emit (한 번만, 앱 안 알림 + 메일)
//
// [결제 한 번 = 세 단계]  claim(트랜잭션) → charge(결제사 호출, 트랜잭션 밖) → settle(트랜잭션)
//   claim : 계정·구독 행을 잠그고(FOR UPDATE) 지금 결제할 때인지 다시 보고, PENDING 청구서를 만든다. PENDING이 이미 있으면 하지 않는다
//           → 서버 여러 대의 점검·같은 사람의 두 번 누르기가 겹쳐도 한 기간에 청구서는 하나다
//   charge: 청구서 id를 주문 번호이자 Idempotency-Key로 보낸다 → 같은 청구서를 다시 보내도 결제사가 한 번만 결제한다
//   settle: 다시 잠그고 청구서가 아직 PENDING일 때만 결과를 쓴다 (PAID면 구독 기간·라이선스, 거절이면 FAILED·다시 시도 예약)
//           → 웹훅·점검·응답이 같은 결과를 여러 번 들고 와도 한 번만 반영된다
//   결제사 호출을 트랜잭션 안에 두지 않는 이유: 결제사가 느리면(최대 20초) 그동안 계정 행이 잠겨 그 계정의 다른 일(시안 예약 등)이 모두 멈춘다.
//   응답이 끊기면(결과 모름) 청구서는 PENDING으로 남고, 점검이 10분 뒤부터 결제사에 주문 번호로 물어 정리한다.
//
// [잠금 순서]  늘 계정 행 → 구독 행. 라이선스 쓰기(grantLicense)도 계정 행을 먼저 잠그므로 같은 순서라 서로 기다리다 막히지 않는다.
//
// [빌링키]  BILLING_SECRET_KEY로 암호화해 둔다(sealed-secret.ts). 로그·응답·감사 기록에 빌링키·authKey를 넣지 않는다.
import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  Invoice,
  InvoiceStatus,
  Prisma,
  Subscription,
  SubscriptionStatus,
} from '../../generated/prisma/client';
import { newPublicId } from '../../core/common/utils/crypto';
import { openSecret, sealSecret } from '../../core/common/utils/sealed-secret';
import { maskEmail } from '../../core/common/utils/mask-email';
import { Env } from '../../core/config/env.validation';
import { AppException } from '../../core/errors';
import {
  ChargeResult,
  PAYMENT_PROVIDER,
  PaymentDeclinedError,
  PaymentProvider,
  PaymentUnavailableError,
} from '../../core/infra/payments/payment-provider';
import { PrismaService } from '../../core/infra/prisma/prisma.service';
import { PlanService } from '../plans/plan.service';
import { createLimitsByEdition } from '../plans/billing-account';
import { currentLicense } from '../redeem-codes/license.rules';
import { RedeemCodeService } from '../redeem-codes/redeem-code.service';
import {
  afterFailure,
  customerKeyOf,
  fromLookup,
  nextPeriod,
  orderName,
  Outcome,
  paidDays,
  RENEW_LEAD_MS,
  STALE_PENDING_MS,
  upgradeCharge,
} from './billing.rules';
import { BillingNoticeService } from './billing-notice.service';
import { BillingAuthDto } from './billing.schema';
import {
  CreateLimits,
  PLAN_EDITION_LABEL,
  PLAN_EDITIONS,
  SelfServeEdition,
} from '../plans/plan.rules';
import type { Edition } from '../redeem-codes/benefit.rules';

type Tx = Prisma.TransactionClient;
/** manual = 계정 주인이 카드를 바꿔 바로 다시 시도 (다시 시도 횟수에 세지 않는다) */
type Trigger = { manual: boolean };

/** 사용자 화면의 구독 (INCOMPLETE는 구독이 아니라 null로 보인다) */
export interface SubscriptionView {
  id: string;
  edition: string;
  status: SubscriptionStatus;
  priceKrw: number;
  currentPeriodStart: string | null;
  currentPeriodEnd: string | null; // 다음 결제일 (해지 예약이면 끝나는 날)
  cancelAtPeriodEnd: boolean;
  canceledAt: string | null;
  nextRetryAt: string | null; // PAST_DUE일 때 다음 다시 시도
  retryCount: number;
  card: { company: string | null; last4: string | null };
  createdAt: string;
}

export interface InvoiceView {
  id: string;
  periodStart: string;
  periodEnd: string;
  amountKrw: number;
  status: InvoiceStatus;
  paidAt: string | null;
  failureReason: string | null;
  receiptUrl: string | null;
  refundedAt: string | null;
  refundedKrw: number; // 돌려준 금액. PAID인데 0보다 크면 일부 환불
  /** 판 올리기 차액 결제면 올린 판(MAX)과 차액을 낸 날 수 ('PRO→MAX 업그레이드 (N일 차액)'). 보통 결제면 null */
  upgrade: { to: string; days: number } | null;
  createdAt: string;
}

/** 구독을 시작할 수 없는 이유 (화면이 단추 대신 보일 안내). null = 시작할 수 있음 */
export type SubscribeBlock =
  | 'UNAVAILABLE' // 운영 서버에 결제사 키가 없음 (결제 준비 중)
  | 'NOT_FOR_SALE' // PRO·MAX 모두 가격이 정해지지 않음 ('준비 중')
  | 'HIGHER_EDITION' // 구독으로 살 수 있는 판(PRO·MAX)보다 높은 판(ENTERPRISE)을 키·운영자로 쓰는 중
  | 'SUBSCRIBED'; // 이미 구독 중 (ACTIVE·PAST_DUE)

/** GET /me/billing */
export interface BillingView {
  provider: 'toss' | 'mock' | null; // null = 결제 꺼짐
  clientKey: string | null; // 토스 카드 등록 창을 열 공개 키 (가짜 결제는 null)
  customerKey: string; // 카드 등록 창에 넣을 구매자 키 (계정마다 같은 값)
  proPriceKrw: number | null; // PRO 월 가격 (null = 준비 중)
  maxPriceKrw: number | null; // MAX 월 가격 (null = 준비 중)
  // 판마다 기본 제공 크레딧(원/주, 0 = 없음). 요금제 카드가 "매주 크레딧 N원"을 보인다 (plan.service.ts weeklyCredits)
  weeklyCreditKrw: Record<'FREE' | 'PRO' | 'MAX' | 'ENTERPRISE', number>;
  // 판마다 만들기 한도 (null = 제한 없음, 관리자 '요금제'에서 정함). 요금제 카드가 "작업실 N개 · 프로젝트 N개"를 보인다
  createLimits: Record<'FREE' | 'PRO' | 'MAX' | 'ENTERPRISE', CreateLimits>;
  blocked: SubscribeBlock | null;
  /** 구독이 아닌 길(제품 키·운영자 켜기)로 지금 쓰는 판. 이 판보다 낮은 판은 구독할 수 없다 (화면이 그 카드 단추를 잠근다) */
  heldEdition: Edition | null;
  /** 구독 중 더 높은 판으로 지금 올리면 받을 차액 (확인 창 '남은 N일만큼 할인돼서 지금 X원'). 올릴 판이 없거나 팔지 않으면 null */
  upgradeQuote: {
    edition: SelfServeEdition;
    amountKrw: number;
    days: number;
    monthlyKrw: number;
  } | null;
  subscription: SubscriptionView | null;
  invoices: InvoiceView[]; // 최근 24건
}

const LIVE: SubscriptionStatus[] = ['ACTIVE', 'PAST_DUE'];
const USER_INVOICE_LIMIT = 24;
// 점검 한 번에 처리하는 구독·청구서 수 (남은 것은 다음 점검에서)
const SWEEP_BATCH = 100;

/** a가 b보다 높은 판인지 (순서는 plan.rules.ts PLAN_EDITIONS: FREE → PRO → MAX → ENTERPRISE) */
const outranks = (a: Edition, b: Edition): boolean =>
  PLAN_EDITIONS.indexOf(a) > PLAN_EDITIONS.indexOf(b);

@Injectable()
export class BillingService {
  private readonly logger = new Logger('Billing');
  private readonly secret: string;
  // 오래 남은 PENDING 정리가 지난번에 멈춘 청구서 id (sweep). 서버마다 따로 갖는다: 겹쳐 봐도 settle이 한 번만 반영한다
  // shortcut: 서버를 다시 켜면 처음부터 다시 본다, 그래도 한 바퀴 돌면 모두 차례가 오므로 DB에 둘 필요는 없다
  private staleAfter = 0n;

  constructor(
    private readonly prisma: PrismaService,
    private readonly plans: PlanService,
    private readonly codes: RedeemCodeService,
    private readonly notices: BillingNoticeService,
    @Inject(PAYMENT_PROVIDER) private readonly pay: PaymentProvider | null,
    config: ConfigService<Env, true>,
  ) {
    // 빈 값('BILLING_SECRET_KEY=')은 없는 것으로 본다. 토스 키가 있으면 env.validation.ts가 이 값을 꼭 요구한다
    this.secret =
      config.get('BILLING_SECRET_KEY', { infer: true }) ||
      `billing:${config.get('JWT_ACCESS_SECRET', { infer: true })}`;
  }

  // ---------- 사용자 API (/me/billing) ----------

  /** 내 계정의 구독·최근 청구서. 요금제는 계정 단위라 계정 주인 본인만 본다 */
  async view(userId: bigint, now = new Date()): Promise<BillingView> {
    const [me, sub, invoices, price, maxPrice, edition, weekly, limits] = await Promise.all([
      this.prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { publicId: true } }),
      this.prisma.subscription.findUnique({ where: { userId } }),
      this.prisma.invoice.findMany({
        where: { userId },
        orderBy: { id: 'desc' },
        take: USER_INVOICE_LIMIT,
      }),
      this.plans.monthlyPrice('PRO'),
      this.plans.monthlyPrice('MAX'),
      this.heldEdition(this.prisma, userId, now),
      this.plans.weeklyCredits(),
      createLimitsByEdition(this.prisma),
    ]);
    let blocked: SubscribeBlock | null = null;
    if (!this.pay) blocked = 'UNAVAILABLE';
    else if (price === null && maxPrice === null) blocked = 'NOT_FOR_SALE';
    else if (edition && outranks(edition, 'MAX')) blocked = 'HIGHER_EDITION';
    else if (sub && LIVE.includes(sub.status)) blocked = 'SUBSCRIBED';
    return {
      provider: this.pay?.kind ?? null,
      clientKey: this.pay?.clientKey ?? null,
      customerKey: customerKeyOf(this.secret, me.publicId),
      proPriceKrw: price,
      maxPriceKrw: maxPrice,
      weeklyCreditKrw: weekly,
      createLimits: limits,
      blocked,
      heldEdition: edition,
      upgradeQuote: this.quoteUpgrade(sub, maxPrice, now),
      subscription: sub && sub.status !== 'INCOMPLETE' ? subscriptionView(sub) : null,
      invoices: invoices.map(invoiceView),
    };
  }

  /**
   * 구독 시작: 빌링키 받기 → 첫 달 결제 → ACTIVE + 고른 판(PRO·MAX, dto.edition 생략 = PRO)의 라이선스 (내 계정).
   * 실패: 400 VALIDATION_FAILED(다른 계정의 구매자 키) · 402 PAYMENT_FAILED(카드 등록·결제 거절) ·
   *       409 INVALID_SUBSCRIPTION_STATE(이미 구독 중) · 409 HIGHER_EDITION_ACTIVE(더 높은 판을 키·운영자로 쓰는 중) · 409 NOT_FOR_SALE ·
   *       409 PAYMENT_IN_PROGRESS(결과를 기다리는 결제가 있음, 응답이 끊김) · 503 BILLING_UNAVAILABLE
   */
  async subscribe(userId: bigint, dto: BillingAuthDto, now = new Date()): Promise<BillingView> {
    const pay = this.provider();
    await this.checkCustomerKey(userId, dto.customerKey);
    const edition: SelfServeEdition = dto.edition ?? 'PRO';
    const price = await this.plans.monthlyPrice(edition);
    if (price === null)
      throw new AppException(
        'NOT_FOR_SALE',
        `${PLAN_EDITION_LABEL[edition]}는 아직 준비 중이에요. 가격이 정해지면 시작할 수 있어요.`,
      );
    // 카드 등록(결제사 호출) 전에 한 번 거른다: 이미 구독 중인데 카드 등록부터 하면 빌링키만 쓸데없이 생긴다. 확정은 아래 잠금 안에서
    await this.assertCanSubscribe(this.prisma, userId, now, edition);
    const issued = await this.issue(pay, dto);
    const inv = await this.prisma.$transaction(async (tx) => {
      const sub = await this.lock(tx, userId);
      await this.assertCanSubscribe(tx, userId, now, edition);
      if (sub && (await this.pendingOf(tx, sub.id))) throw inProgress();
      const p = nextPeriod(null, null, now);
      // 계정마다 한 행: 해지·만료·첫 결제 실패 뒤 다시 구독하면 같은 행을 새 값으로 (지난 결제는 청구서에 남는다)
      const fresh = {
        edition,
        status: 'INCOMPLETE' as const,
        priceKrw: price,
        anchorAt: null,
        currentPeriodStart: null,
        currentPeriodEnd: null,
        cancelAtPeriodEnd: false,
        canceledAt: null,
        pastDueSince: null,
        retryCount: 0,
        nextRetryAt: null,
        ...this.cardFields(issued, dto),
      };
      const saved = sub
        ? await tx.subscription.update({ where: { id: sub.id }, data: fresh })
        : await tx.subscription.create({ data: { ...fresh, publicId: newPublicId(), userId } });
      return this.newInvoice(tx, saved, p.start, p.end);
    });
    const outcome = await this.charge(
      pay,
      inv,
      issued.billingKey,
      dto.customerKey,
      orderName(edition),
    );
    await this.settle(inv.id, outcome, { manual: false }, now);
    this.throwIfNotPaid(outcome, '');
    return this.view(userId, now);
  }

  /**
   * 구독 중인 판 바꾸기 (PRO ↔ MAX).
   * - 올리기(PRO → MAX, 쓰는 중 ACTIVE): 바로 올린다. 남은 기간만큼 두 판 가격 차이를 지금 결제하고(billing.rules.ts upgradeCharge),
   *   결제되면 구독 판·가격과 라이선스를 MAX로 바꾼다. 결제일은 그대로라 다음 결제부터 MAX 월 가격 전부를 낸다.
   *   차액이 최소 금액보다 작으면 결제 없이 바로 올린다. 결제가 거절되면 PRO 그대로(구독 상태도 그대로) 두고 402.
   * - 내리기(MAX → PRO)·결제가 밀린 중(PAST_DUE): 다음 결제일부터 새 판·새 가격 (이미 낸 기간은 그대로, 환불 없음).
   * 같은 판으로 바꾸면 그대로 돌려준다.
   * 실패: 409 INVALID_SUBSCRIPTION_STATE(구독 없음) · 409 NOT_FOR_SALE(그 판 가격이 없음) · 409 PAYMENT_IN_PROGRESS · 402 PAYMENT_FAILED
   */
  async changePlan(
    userId: bigint,
    edition: SelfServeEdition,
    now = new Date(),
  ): Promise<BillingView> {
    const price = await this.plans.monthlyPrice(edition);
    if (price === null)
      throw new AppException(
        'NOT_FOR_SALE',
        `${PLAN_EDITION_LABEL[edition]}는 아직 준비 중이에요.`,
      );
    const claimed = await this.prisma.$transaction(async (tx) => {
      const s = await this.lock(tx, userId);
      if (!s || !LIVE.includes(s.status)) throw noSubscription();
      // 키·운영자로 더 높은 판을 쓰는 중이면 낮은 판으로 바꿔 두지 못하게 한다: 다음 결제가 낮은 판 라이선스를 주며 높은 판을 끝내 버린다
      await this.assertNotOutranked(tx, userId, now, edition);
      // 지금 라이선스가 이미 그 판 이상이면(MAX→PRO로 내려 두었다가 다시 MAX로) 결제 없이 예약만 되돌린다: 이번 기간은 이미 MAX 값을 냈다
      const paidEdition = await this.subscriptionEdition(tx, userId, now);
      const start = s.currentPeriodStart;
      const end = s.currentPeriodEnd;
      const upgrading =
        s.status === 'ACTIVE' && !!start && !!end && outranks(edition, paidEdition ?? s.edition);
      if (!upgrading || !start || !end) {
        if (s.edition !== edition)
          await tx.subscription.update({ where: { id: s.id }, data: { edition, priceKrw: price } });
        return null;
      }
      if (await this.pendingOf(tx, s.id)) throw inProgress();
      const q = upgradeCharge(s.priceKrw, price, start, end, now);
      if (q.amountKrw === 0) {
        // 남은 기간이 아주 짧아 받을 차액이 없다: 결제 없이 바로 올린다
        await tx.subscription.update({ where: { id: s.id }, data: { edition, priceKrw: price } });
        await this.codes.grantSubscriptionLicense(tx, {
          userId,
          edition,
          days: paidDays(now, end),
          now,
        });
        return null;
      }
      const inv = await tx.invoice.create({
        data: {
          publicId: newPublicId(),
          subscriptionId: s.id,
          userId,
          periodStart: now,
          periodEnd: end,
          amountKrw: q.amountKrw,
          status: 'PENDING',
          upgradeTo: edition,
        },
      });
      return { sub: s, inv };
    });
    if (claimed) {
      const pay = this.provider();
      let outcome: Outcome;
      try {
        if (!claimed.sub.billingKeyEnc) throw new Error('no billing key');
        const billingKey = openSecret(claimed.sub.billingKeyEnc, this.secret).toString();
        outcome = await this.charge(
          pay,
          claimed.inv,
          billingKey,
          claimed.sub.customerKey,
          `Scenarié ${edition} 업그레이드 (남은 기간 차액)`,
        );
      } catch {
        outcome = {
          kind: 'failed',
          code: 'BILLING_KEY_UNREADABLE',
          message: '등록된 카드를 쓸 수 없어요. 카드를 다시 등록해 주세요.',
        };
      }
      await this.settle(claimed.inv.id, outcome, { manual: true }, now);
      this.throwIfNotPaid(outcome, '');
    }
    return this.view(userId, now);
  }

  /**
   * 카드 바꾸기: 새 카드의 빌링키로 바꾼다. 결제가 밀린(PAST_DUE) 구독이면 그 자리에서 새 카드로 한 번 더 결제한다
   * (이 시도는 다시 시도 횟수에 세지 않는다, billing.rules.ts).
   * 실패: 402 PAYMENT_FAILED(새 카드 등록 거절, 또는 바꾼 뒤 결제 거절 — 카드는 바뀐 채) · 409 INVALID_SUBSCRIPTION_STATE(구독 없음) · 503
   */
  async changeCard(userId: bigint, dto: BillingAuthDto, now = new Date()): Promise<BillingView> {
    const pay = this.provider();
    await this.checkCustomerKey(userId, dto.customerKey);
    const before = await this.prisma.subscription.findUnique({ where: { userId } });
    if (!before || !LIVE.includes(before.status)) throw noSubscription();
    const issued = await this.issue(pay, dto);
    const sub = await this.prisma.$transaction(async (tx) => {
      const s = await this.lock(tx, userId);
      if (!s || !LIVE.includes(s.status)) throw noSubscription();
      return tx.subscription.update({ where: { id: s.id }, data: this.cardFields(issued, dto) });
    });
    if (sub.status === 'PAST_DUE') {
      const outcome = await this.renew(sub.id, now, { manual: true });
      if (outcome) this.throwIfNotPaid(outcome, '카드는 바꿨어요. 하지만 ');
    }
    return this.view(userId, now);
  }

  /**
   * 해지. 쓰는 중(ACTIVE)이면 이번 기간 끝에 끝나게 예약한다(라이선스는 그날까지, 남은 날 환불 없음).
   * 결제가 밀린 중(PAST_DUE)이면 다시 시도를 멈추고 지금 끝낸다 (이미 낸 기간의 라이선스는 그대로 끝까지).
   */
  async cancel(userId: bigint, now = new Date()): Promise<BillingView> {
    await this.prisma.$transaction(async (tx) => {
      const s = await this.lock(tx, userId);
      if (!s || !LIVE.includes(s.status)) throw noSubscription();
      await tx.subscription.update({
        where: { id: s.id },
        data:
          s.status === 'ACTIVE'
            ? { cancelAtPeriodEnd: true }
            : { status: 'CANCELED', canceledAt: now, nextRetryAt: null, billingKeyEnc: null },
      });
      // 안내: 해지 예약 확인(언제까지 쓰는지) / 결제가 밀린 중 해지면 바로 해지됨 (billing-notice.rules.ts)
      if (s.status === 'ACTIVE' && s.currentPeriodEnd) {
        const end = s.currentPeriodEnd.toISOString();
        await this.notices.emit(tx, s.userId, 'cancel_scheduled', `${s.publicId}:${end}`, {
          endsAt: end,
        });
      } else if (s.status === 'PAST_DUE') {
        await this.notices.emit(
          tx,
          s.userId,
          'subscription_canceled',
          `${s.publicId}:${now.toISOString()}`,
          {},
        );
      }
    });
    return this.view(userId, now);
  }

  /** 해지 취소: 기간이 끝나기 전에만 (끝나면 새로 구독). 실패: 409 INVALID_SUBSCRIPTION_STATE */
  async resume(userId: bigint, now = new Date()): Promise<BillingView> {
    await this.prisma.$transaction(async (tx) => {
      const s = await this.lock(tx, userId);
      if (!s || s.status !== 'ACTIVE' || !s.cancelAtPeriodEnd) {
        throw new AppException('INVALID_SUBSCRIPTION_STATE', '해지를 예약한 구독이 없어요.');
      }
      // 기간이 이미 끝났으면 되돌리지 않는다: 점검(10분마다)이 아직 CANCELED로 정리하지 못한 사이에 되돌리면
      // '만료됐고 해지 예약 없음'이 되어 점검이 지난 가격·카드로 갱신 결제를 해 버린다. 끝난 뒤에는 새로 구독한다
      if (!s.currentPeriodEnd || s.currentPeriodEnd <= now) {
        throw new AppException(
          'INVALID_SUBSCRIPTION_STATE',
          '구독 기간이 이미 끝났어요. 새로 구독해 주세요.',
        );
      }
      await tx.subscription.update({ where: { id: s.id }, data: { cancelAtPeriodEnd: false } });
    });
    return this.view(userId, now);
  }

  /**
   * POST /billing/webhooks/toss  결제사 알림. 본문은 주문 번호(data.orderId)를 찾는 데만 쓰고, 상태는 결제사에 다시 물어 확인한다
   * (누가 가짜 알림을 보내도 결제사 기록과 다르게 바뀌지 않는다). 모르는 주문·이미 반영한 결과는 그냥 200.
   * 결제사 조회(getPayment)·DB가 실패하면 예외를 그대로 올려 500으로 답한다: 200으로 삼키면 결제사가 다시 보내지 않아
   * 그 알림이 사라진다 (특히 결제사 화면에서 한 환불은 이 웹훅으로만 맞춘다). 같은 알림이 다시 와도 settle·조건부 쓰기라 한 번만 바뀐다.
   */
  async webhook(body: unknown): Promise<{ ok: true }> {
    const data = (body && typeof body === 'object' ? (body as { data?: unknown }).data : null) as
      { orderId?: unknown } | null | undefined;
    const orderId = typeof data?.orderId === 'string' ? data.orderId : null;
    if (!orderId || !this.pay || orderId.length > 64) return { ok: true };
    const inv = await this.prisma.invoice.findUnique({ where: { publicId: orderId } });
    if (!inv) return { ok: true };
    const found = await this.pay.getPayment(orderId);
    const outcome = fromLookup(found);
    // 결제가 아직 진행 중일 수 있다 (charge가 결제사 답을 기다리는 사이 알림이 오면 조회는 아직 NOT_FOUND):
    //   갓 만든 청구서의 '결제 없음'은 증거가 아니다. 여기서 CANCELED로 닫으면 늦게 온 성공이 버려지고 다음 점검이 두 번 결제한다.
    //   void 판정은 오래된 청구서만 다루는 점검(STALE_PENDING_MS)에 맡긴다
    const tooFresh =
      outcome.kind === 'void' && inv.createdAt.getTime() > Date.now() - STALE_PENDING_MS;
    if (inv.status === 'PENDING' && !tooFresh) {
      await this.settle(inv.id, outcome, { manual: false }, new Date());
    }
    // 결제사 화면에서 직접 취소(환불)한 경우: 우리 기록도 맞춘다 (라이선스는 운영자가 판단해 따로 끝낸다).
    //   전액 → REFUNDED, 일부 → PAID 그대로 두고 돌려준 금액(refunded_krw)만 올린다.
    //   PENDING이던 청구서는 위 settle이 PAID로 만든 경우에만 아래 조건(status PAID)에 걸린다
    const full = found.status === 'CANCELED';
    if (inv.status !== 'REFUNDED' && (full || (found.status === 'DONE' && found.canceledKrw > 0))) {
      const refundedKrw = full ? inv.amountKrw : Math.min(found.canceledKrw, inv.amountKrw);
      // refundedKrw lt 조건: 같은 알림이 다시 오거나 늦은 알림이 와도 금액이 줄거나 두 번 쓰이지 않는다
      const done = await this.prisma.invoice.updateMany({
        where: { id: inv.id, status: 'PAID', refundedKrw: { lt: refundedKrw } },
        data: {
          ...(full ? { status: 'REFUNDED' as const } : {}),
          refundedKrw,
          refundedAt: new Date(),
          refundReason: full ? '결제사에서 취소됨' : '결제사에서 일부 환불됨',
        },
      });
      if (done.count > 0) {
        this.logger.warn(
          `청구서 ${inv.publicId}: 결제사에서 ${full ? '전액' : `${refundedKrw}원`} 환불돼 기록했어요`,
        );
      }
    }
    return { ok: true };
  }

  // ---------- 점검 (billing.sweeper.ts가 10분마다) ----------

  /**
   * 1) 해지 예약 구독 중 기간이 끝난 것 → CANCELED  2) 갱신·다시 시도할 구독 → 결제  3) 오래 남은 PENDING 청구서 → 결제사에 물어 정리.
   * 여러 서버가 동시에 돌려도 claim의 잠금·PENDING 확인 때문에 한 기간에 한 번만 결제한다.
   * @returns 처리한 수 (로그·테스트용)
   */
  async sweep(now = new Date()): Promise<{ ended: number; charged: number; reconciled: number }> {
    // 해지 예약이 끝난 구독: 하나씩 조건부로 끝내고(한 곳만 성공) 그 트랜잭션에서 '해지됨' 안내를 남긴다
    const ending = await this.prisma.subscription.findMany({
      where: { status: 'ACTIVE', cancelAtPeriodEnd: true, currentPeriodEnd: { lte: now } },
      select: { id: true, publicId: true, userId: true },
      take: SWEEP_BATCH,
    });
    let ended = 0;
    for (const s of ending) {
      try {
        const done = await this.prisma.$transaction(async (tx) => {
          const r = await tx.subscription.updateMany({
            // 조회한 뒤 늦게 도착한 갱신 결제(settle)가 기간을 늘렸으면 끝내지 않는다: 그 조건도 실제 UPDATE에서 다시 본다
            where: {
              id: s.id,
              status: 'ACTIVE',
              cancelAtPeriodEnd: true,
              currentPeriodEnd: { lte: now },
            },
            // 끝난 구독의 결제 수단은 비운다 (schema.prisma billingKeyEnc)
            data: { status: 'CANCELED', canceledAt: now, billingKeyEnc: null },
          });
          if (r.count === 0) return false;
          await this.notices.emit(
            tx,
            s.userId,
            'subscription_canceled',
            `${s.publicId}:${now.toISOString()}`,
            {},
          );
          return true;
        });
        if (done) ended++;
      } catch (e) {
        this.logger.error(`해지 예약 정리 실패 (sub ${s.publicId}): ${String(e)}`);
      }
    }
    const due = await this.prisma.subscription.findMany({
      where: {
        OR: [
          {
            status: 'ACTIVE',
            cancelAtPeriodEnd: false,
            currentPeriodEnd: { lte: new Date(now.getTime() + RENEW_LEAD_MS) },
          },
          { status: 'PAST_DUE', nextRetryAt: { lte: now } },
        ],
        // 결과를 기다리는 청구서가 있는 구독은 claim이 어차피 건너뛴다: 미리 빼야 그런 구독이 한 번의 몫(SWEEP_BATCH)을 채워
        // 다른 구독의 갱신을 막지 않고, 쓸데없는 잠금 트랜잭션도 줄어든다 (claim은 잠금 안에서 다시 본다)
        invoices: { none: { status: 'PENDING' } },
      },
      select: { id: true },
      take: SWEEP_BATCH,
    });
    let charged = 0;
    for (const s of due) {
      try {
        if (await this.renew(s.id, now, { manual: false })) charged++;
      } catch (e) {
        // 한 구독의 실패(빌링키를 풀 수 없음 등)가 다른 구독의 갱신을 막지 않게 하나씩 잡는다
        this.logger.error(`구독 갱신 실패 (sub ${s.id}): ${String(e)}`);
      }
    }
    // 결제사가 없으면 물어볼 곳이 없다 (그때 stale은 비어 있어 아래 provider()가 던지지 않는다)
    // id 순으로 지난 점검이 멈춘 다음부터 본다: 늘 가장 오래된 100건부터 보면 결제사도 아직 모르는(unknown) 청구서가
    // 100건 쌓였을 때 그 뒤의 청구서는 영영 차례가 오지 않는다. 끝까지 보면(한 번의 몫보다 적게 나오면) 다시 처음부터
    const stale = this.pay
      ? await this.prisma.invoice.findMany({
          where: {
            status: 'PENDING',
            createdAt: { lte: new Date(now.getTime() - STALE_PENDING_MS) },
            id: { gt: this.staleAfter },
          },
          orderBy: { id: 'asc' },
          select: { id: true, publicId: true },
          take: SWEEP_BATCH,
        })
      : [];
    this.staleAfter = stale.length < SWEEP_BATCH ? 0n : stale[stale.length - 1].id;
    let reconciled = 0;
    for (const inv of stale) {
      try {
        const outcome = fromLookup(await this.provider().getPayment(inv.publicId));
        if (await this.settle(inv.id, outcome, { manual: false }, now)) {
          reconciled++;
        }
      } catch (e) {
        this.logger.warn(`청구서 ${inv.publicId} 정리 실패: ${String(e)}`);
      }
    }
    return { ended, charged, reconciled };
  }

  // ---------- 관리자 (src/admin/admin-billing.controller.ts) ----------

  /**
   * 관리자 환불: 결제사 결제 취소(남은 금액 전부) → 청구서 REFUNDED, refunded_krw = 결제 금액. endLicense면 이 계정의 구독(SUBSCRIPTION) 라이선스만 지금 끝내고 구독도 끝낸다 (운영자가 준 기업용 계약 등 ADMIN·KEY 행은 그대로).
   * 결제사 취소는 청구서마다 같은 Idempotency-Key라 두 운영자가 동시에 눌러도 한 번만 취소되고, 기록은 PAID일 때만 바꾼다.
   * 실패: 404 · 409 INVALID_SUBSCRIPTION_STATE(PAID가 아님) · 402 PAYMENT_FAILED(결제사가 취소 거절) · 503 BILLING_UNAVAILABLE
   */
  async adminRefund(invoiceId: string, reason: string, endLicense: boolean, now = new Date()) {
    const pay = this.provider();
    const inv = await this.prisma.invoice.findUnique({ where: { publicId: invoiceId } });
    if (!inv) throw new AppException('NOT_FOUND', '청구서를 찾을 수 없어요.');
    if (inv.status !== 'PAID' || !inv.paymentKey) {
      throw new AppException(
        'INVALID_SUBSCRIPTION_STATE',
        '결제가 끝난 청구서만 환불할 수 있어요.',
      );
    }
    try {
      await pay.cancel(inv.paymentKey, reason.slice(0, 200), undefined, `refund-${inv.publicId}`);
    } catch (e) {
      throw paymentError(e, '환불하지 못했어요: ');
    }
    await this.prisma.$transaction(async (tx) => {
      const sub = await this.lock(tx, inv.userId);
      await tx.invoice.updateMany({
        where: { id: inv.id, status: 'PAID' },
        data: {
          status: 'REFUNDED',
          refundedAt: now,
          refundReason: reason,
          refundedKrw: inv.amountKrw,
        },
      });
      // 결제사 취소는 이미 성공했다(남은 금액 전부): 웹훅·다른 환불이 먼저 REFUNDED로 바꿨어도(count 0) 운영자의 endLicense는 적용한다
      if (!endLicense) return;
      // 라이선스 끝내기: 구독(SUBSCRIPTION) 라이선스만 revoked_at = 지금. 환불은 결제가 준 것만 되돌린다:
      //   늦은 PRO 결제를 환불하다 운영자가 켠 기업용 계약까지 끝내면 안 된다 (그런 행은 관리자 '라이선스 끝내기'로 따로)
      await tx.accountLicense.updateMany({
        where: { userId: inv.userId, source: 'SUBSCRIPTION', revokedAt: null, endsAt: { gt: now } },
        data: { revokedAt: now },
      });
      if (sub && (LIVE.includes(sub.status) || sub.status === 'INCOMPLETE')) {
        await tx.subscription.update({
          where: { id: sub.id },
          data: {
            status: 'CANCELED',
            canceledAt: now,
            cancelAtPeriodEnd: false,
            billingKeyEnc: null,
            nextRetryAt: null,
          },
        });
      }
    });
    return adminInvoiceView(
      await this.prisma.invoice.findUniqueOrThrow({
        where: { id: inv.id },
        include: ADMIN_INCLUDE,
      }),
    );
  }

  async adminSubscriptions(q: {
    status?: SubscriptionStatus;
    q?: string;
    page: number;
    size: number;
  }) {
    const where: Prisma.SubscriptionWhereInput = {
      ...(q.status ? { status: q.status } : {}),
      ...(q.q ? { user: accountSearch(q.q) } : {}),
    };
    const [rows, total] = await Promise.all([
      this.prisma.subscription.findMany({
        where,
        orderBy: { id: 'desc' },
        skip: (q.page - 1) * q.size,
        take: q.size,
        include: ADMIN_INCLUDE,
      }),
      this.prisma.subscription.count({ where }),
    ]);
    return { items: rows.map(adminSubscriptionView), page: q.page, size: q.size, total };
  }

  async adminInvoices(q: { status?: InvoiceStatus; q?: string; page: number; size: number }) {
    const where: Prisma.InvoiceWhereInput = {
      ...(q.status ? { status: q.status } : {}),
      ...(q.q ? { user: accountSearch(q.q) } : {}),
    };
    const [rows, total] = await Promise.all([
      this.prisma.invoice.findMany({
        where,
        orderBy: { id: 'desc' },
        skip: (q.page - 1) * q.size,
        take: q.size,
        include: ADMIN_INCLUDE,
      }),
      this.prisma.invoice.count({ where }),
    ]);
    return { items: rows.map(adminInvoiceView), page: q.page, size: q.size, total };
  }

  /** 관리자 사용자 상세의 결제 칸: 구독(INCOMPLETE 포함) + 최근 청구서 12건 */
  async adminAccountBilling(userId: bigint) {
    const [sub, invoices] = await Promise.all([
      this.prisma.subscription.findUnique({ where: { userId }, include: ADMIN_INCLUDE }),
      this.prisma.invoice.findMany({
        where: { userId },
        orderBy: { id: 'desc' },
        take: 12,
        include: ADMIN_INCLUDE,
      }),
    ]);
    return {
      subscription: sub && adminSubscriptionView(sub),
      invoices: invoices.map(adminInvoiceView),
    };
  }

  // ---------- 안쪽 ----------

  /**
   * 갱신 결제 한 번 (claim → charge → settle). 지금 결제할 때가 아니거나 이미 결과를 기다리는 청구서가 있으면 null.
   * 탈퇴한 계정·기업용을 쓰게 된 계정의 구독은 결제하지 않고 끝낸다 (기업용 위에 PRO를 결제하면 기업용이 PRO로 바뀌어 버린다).
   */
  private async renew(subId: bigint, now: Date, by: Trigger): Promise<Outcome | null> {
    const pay = this.pay;
    if (!pay) return null;
    const head = await this.prisma.subscription.findUnique({
      where: { id: subId },
      select: { userId: true },
    });
    if (!head) return null;
    const claimed = await this.prisma.$transaction(async (tx) => {
      const sub = await this.lock(tx, head.userId);
      if (!sub || !isDue(sub, now, by.manual) || (await this.pendingOf(tx, sub.id))) return null;
      const owner = await tx.user.findUniqueOrThrow({
        where: { id: sub.userId },
        select: { deletedAt: true },
      });
      // 키·운영자로 구독 판보다 높은 판(구독 PRO 위 MAX 키, ENTERPRISE 등)을 쓰는 중이면 결제하지 않고 끝낸다:
      // 결제하면 settle이 구독 판 라이선스를 주면서 높은 판을 지금 끝내 버린다 (grantLicense 판 바뀜)
      const held = await this.heldEdition(tx, sub.userId, now);
      if (owner.deletedAt || (held && outranks(held, sub.edition))) {
        await tx.subscription.update({
          where: { id: sub.id },
          data: { status: 'CANCELED', canceledAt: now, nextRetryAt: null, billingKeyEnc: null },
        });
        this.logger.log(
          `구독 ${sub.publicId}: ${owner.deletedAt ? '탈퇴한 계정' : `${held} 사용 중`}이라 결제하지 않고 끝냈어요`,
        );
        return null;
      }
      const p = nextPeriod(sub.anchorAt, sub.currentPeriodEnd, now);
      return { sub, inv: await this.newInvoice(tx, sub, p.start, p.end) };
    });
    if (!claimed) return null;
    let billingKey: string;
    try {
      // 비어 있으면(끝난 구독의 결제 수단을 비운 뒤 다시 결제하려는 경우) 풀 수 없는 키와 같이 실패로 기록한다
      if (!claimed.sub.billingKeyEnc) throw new Error('no billing key');
      billingKey = openSecret(claimed.sub.billingKeyEnc, this.secret).toString();
    } catch {
      // BILLING_SECRET_KEY가 바뀌었다: 결제하지 못한 것으로 기록해 다시 시도 → 계정 주인이 카드를 다시 등록하면 풀린다
      this.logger.error(
        `구독 ${claimed.sub.publicId}: 빌링키를 풀 수 없어요 (BILLING_SECRET_KEY가 바뀌었나요?)`,
      );
      const out: Outcome = {
        kind: 'failed',
        code: 'BILLING_KEY_UNREADABLE',
        message: '등록된 카드를 쓸 수 없어요. 카드를 다시 등록해 주세요.',
      };
      await this.settle(claimed.inv.id, out, by, now);
      return out;
    }
    const outcome = await this.charge(
      pay,
      claimed.inv,
      billingKey,
      claimed.sub.customerKey,
      orderName(claimed.sub.edition),
    );
    await this.settle(claimed.inv.id, outcome, by, now);
    return outcome;
  }

  /** 청구서 하나의 결과를 반영한다 (파일 상단 settle). 이미 반영됐으면(PENDING이 아님) 아무것도 하지 않고 false */
  private async settle(
    invoiceId: bigint,
    outcome: Outcome,
    by: Trigger,
    now: Date,
  ): Promise<boolean> {
    if (outcome.kind === 'unknown') return false;
    const head = await this.prisma.invoice.findUniqueOrThrow({
      where: { id: invoiceId },
      select: { userId: true },
    });
    return this.prisma.$transaction(async (tx) => {
      const sub = await this.lock(tx, head.userId);
      const inv = await tx.invoice.findUniqueOrThrow({ where: { id: invoiceId } });
      if (inv.status !== 'PENDING' || !sub) return false;
      if (outcome.kind === 'void') {
        // 결제사에 닿지 않았다 (돈이 나가지 않음). 구독 상태는 그대로 → 갱신이면 다음 점검이 새 청구서로 다시 결제한다
        await tx.invoice.update({
          where: { id: inv.id },
          data: { status: 'CANCELED', failureReason: '결제가 이뤄지지 않았어요.' },
        });
        return true;
      }
      if (outcome.kind === 'failed') {
        await tx.invoice.update({
          where: { id: inv.id },
          data: {
            status: 'FAILED',
            failureCode: outcome.code.slice(0, 64),
            failureReason: outcome.message.slice(0, 500),
          },
        });
        // 판 올리기 차액이 거절됐다: 지금 판으로 계속 쓰는 중이라 구독을 결제 밀림(PAST_DUE)으로 바꾸지 않는다 (화면이 바로 오류를 본다)
        if (inv.upgradeTo) return true;
        const after = await tx.subscription.update({
          where: { id: sub.id },
          data: afterFailure(sub, by.manual, now),
        });
        // 안내: 갱신 결제가 거절됐을 때만 (첫 결제 실패·카드를 바꿔 바로 한 시도는 화면에서 바로 오류를 본다).
        // 해지를 예약한 구독은 다시 시도하지 않고 기간 끝에 끝나므로(afterFailure) '다시 시도할게요' 안내를 보내지 않는다
        if (LIVE.includes(sub.status) && !by.manual && !sub.cancelAtPeriodEnd) {
          if (after.status === 'EXPIRED') {
            await this.notices.emit(
              tx,
              sub.userId,
              'subscription_expired',
              `${sub.publicId}:${(after.pastDueSince ?? now).toISOString()}`,
              { amountKrw: inv.amountKrw },
            );
          } else {
            await this.notices.emit(tx, sub.userId, 'payment_failed', inv.publicId, {
              amountKrw: inv.amountKrw,
              reason: outcome.message.slice(0, 200),
              ...(after.nextRetryAt ? { nextRetryAt: after.nextRetryAt.toISOString() } : {}),
            });
          }
        }
        return true;
      }
      await tx.invoice.update({
        where: { id: inv.id },
        data: {
          status: 'PAID',
          paymentKey: outcome.paymentKey,
          paidAt: outcome.approvedAt,
          receiptUrl: outcome.receiptUrl?.slice(0, 500) ?? null,
        },
      });
      const held = await this.heldEdition(tx, sub.userId, now);
      if (held && outranks(held, sub.edition)) {
        // 결과를 기다리는 사이 더 높은 판(키·운영자)이 켜졌다: 구독 판을 얹으면 높은 판이 지금 끝나니(grantLicense 판 바뀜) 주지 않고 구독을 끝낸다. 결제분은 운영자가 환불
        await tx.subscription.update({
          where: { id: sub.id },
          data: {
            status: 'CANCELED',
            canceledAt: sub.canceledAt ?? now,
            cancelAtPeriodEnd: false,
            nextRetryAt: null,
            pastDueSince: null,
            retryCount: 0,
          },
        });
        this.logger.error(
          `청구서 ${inv.publicId}: ${held} 계정에 늦게 결제됨, 라이선스 미지급, 환불 필요`,
        );
        return true;
      }
      if (inv.upgradeTo && !LIVE.includes(sub.status)) {
        // 차액 결과를 기다리는 사이 구독이 끝났다(운영자 환불 endLicense 등): 끝낸 구독에 새 판 라이선스를 되살리지 않는다. 결제분은 운영자가 환불
        this.logger.error(
          `청구서 ${inv.publicId}: 구독이 ${sub.status} 상태라 판 올리기 미반영, 라이선스 미지급, 환불 필요`,
        );
        return true;
      }
      if (inv.upgradeTo) {
        // 판 올리기 차액이 결제됐다: 구독 기간·결제일은 그대로 두고 판·가격만 올린다 (다음 결제부터 새 판 월 가격 전부).
        // 라이선스는 지금부터 기간 끝까지 새 판으로 (grantLicense가 판이 바뀌면 지금 판을 끝내고 새 판으로 잇는다)
        const to = inv.upgradeTo as SelfServeEdition;
        const toPrice = await this.plans.monthlyPrice(to);
        await tx.subscription.update({
          where: { id: sub.id },
          data: { edition: to, priceKrw: toPrice ?? sub.priceKrw },
        });
        await this.codes.grantSubscriptionLicense(tx, {
          userId: sub.userId,
          edition: to,
          days: paidDays(now, inv.periodEnd),
          now,
        });
        await this.notices.emit(tx, sub.userId, 'payment_succeeded', inv.publicId, {
          amountKrw: inv.amountKrw,
          periodStart: inv.periodStart.toISOString(),
          periodEnd: inv.periodEnd.toISOString(),
          ...(outcome.receiptUrl ? { receiptUrl: outcome.receiptUrl.slice(0, 500) } : {}),
        });
        return true;
      }
      // 앞 기간에 바로 이어지면 결제일 기준을 그대로, 아니면(첫 결제·끊겼다가 다시) 이 기간 시작이 새 기준 (billing.rules.ts)
      const continues = sub.currentPeriodEnd?.getTime() === inv.periodStart.getTime();
      await tx.subscription.update({
        where: { id: sub.id },
        data: {
          status: 'ACTIVE',
          // 결과를 기다리는 사이 해지됐으면(결제가 밀린 중 해지·관리자 환불로 끝냄) 돈은 이미 나갔으니 이번 기간은 주되,
          // 해지한 뜻대로 다음 결제는 하지 않게 기간 끝 해지 예약으로 둔다 (그냥 ACTIVE로 되살리면 달마다 다시 결제된다)
          cancelAtPeriodEnd: sub.status === 'CANCELED' || sub.cancelAtPeriodEnd,
          anchorAt: continues ? sub.anchorAt : inv.periodStart,
          currentPeriodStart: inv.periodStart,
          currentPeriodEnd: inv.periodEnd,
          canceledAt: null,
          pastDueSince: null,
          retryCount: 0,
          nextRetryAt: null,
        },
      });
      await this.codes.grantSubscriptionLicense(tx, {
        userId: sub.userId,
        edition: sub.edition as SelfServeEdition,
        days: paidDays(inv.periodStart, inv.periodEnd),
        now,
      });
      // 안내: 결제됨 + 영수증 주소 (첫 결제·갱신 모두. 영수증은 돈이 나간 증빙이라 끌 수 없다)
      await this.notices.emit(tx, sub.userId, 'payment_succeeded', inv.publicId, {
        amountKrw: inv.amountKrw,
        periodStart: inv.periodStart.toISOString(),
        periodEnd: inv.periodEnd.toISOString(),
        ...(outcome.receiptUrl ? { receiptUrl: outcome.receiptUrl.slice(0, 500) } : {}),
      });
      return true;
    });
  }

  /** 결제사 호출. 거절은 failed, 결과를 모르면(끊김·5xx) unknown → 청구서는 PENDING으로 남아 점검·웹훅이 정리한다 */
  private async charge(
    pay: PaymentProvider,
    inv: Invoice,
    billingKey: string,
    customerKey: string,
    name: string, // 결제 내역에 보이는 이름 (billing.rules.ts orderName)
  ): Promise<Outcome> {
    let r: ChargeResult;
    try {
      r = await pay.charge(
        billingKey,
        {
          orderId: inv.publicId,
          amount: inv.amountKrw,
          orderName: name,
          customerKey,
        },
        inv.publicId,
      );
    } catch (e) {
      if (!(e instanceof PaymentUnavailableError))
        this.logger.error(`청구서 ${inv.publicId} 결제 중 예외: ${String(e)}`);
      return { kind: 'unknown' };
    }
    return r.ok
      ? {
          kind: 'paid',
          paymentKey: r.paymentKey,
          approvedAt: r.approvedAt,
          receiptUrl: r.receiptUrl,
        }
      : { kind: 'failed', code: r.code, message: r.message };
  }

  /** 첫 문장으로 계정 행, 다음 구독 행을 잠그고 구독을 읽는다 (파일 상단 [잠금 순서]) */
  private async lock(tx: Tx, userId: bigint): Promise<Subscription | null> {
    await tx.$queryRaw`SELECT id FROM users WHERE id = ${userId} FOR UPDATE`;
    await tx.$queryRaw`SELECT id FROM subscriptions WHERE user_id = ${userId} FOR UPDATE`;
    return tx.subscription.findUnique({ where: { userId } });
  }

  private pendingOf(tx: Tx, subscriptionId: bigint) {
    return tx.invoice.findFirst({
      where: { subscriptionId, status: 'PENDING' },
      select: { id: true },
    });
  }

  private newInvoice(tx: Tx, sub: Subscription, start: Date, end: Date): Promise<Invoice> {
    return tx.invoice.create({
      data: {
        publicId: newPublicId(),
        subscriptionId: sub.id,
        userId: sub.userId,
        periodStart: start,
        periodEnd: end,
        amountKrw: sub.priceKrw,
        status: 'PENDING',
      },
    });
  }

  /** 구독이 준 라이선스(source=SUBSCRIPTION)로 지금 쓰는 판 = 이번 기간에 실제로 값을 낸 판 (구독 행의 판은 다음 결제 판일 수 있다) */
  private async subscriptionEdition(db: Tx, userId: bigint, now: Date): Promise<Edition | null> {
    const rows = await db.accountLicense.findMany({ where: { userId, source: 'SUBSCRIPTION' } });
    const cur = currentLicense(rows, now);
    return cur?.active ? cur.edition : null;
  }

  /** 화면의 'MAX로 올리기' 확인 창에 보일 차액 (view). 구독 중(ACTIVE)인 PRO이고 MAX를 팔 때만 */
  private quoteUpgrade(
    sub: Subscription | null,
    maxPrice: number | null,
    now: Date,
  ): BillingView['upgradeQuote'] {
    if (!sub || sub.status !== 'ACTIVE' || sub.edition !== 'PRO' || maxPrice === null) return null;
    if (!sub.currentPeriodStart || !sub.currentPeriodEnd) return null;
    const q = upgradeCharge(
      sub.priceKrw,
      maxPrice,
      sub.currentPeriodStart,
      sub.currentPeriodEnd,
      now,
    );
    return { edition: 'MAX', amountKrw: q.amountKrw, days: q.days, monthlyKrw: maxPrice };
  }

  /**
   * 구독이 아닌 길(제품 키·운영자 켜기)로 지금 효과 있는 판 (없으면 null).
   * 구독 자신이 준 라이선스(source=SUBSCRIPTION)는 빼고 본다: 구독 중 MAX→PRO로 바꿔 둔 경우 지금 MAX 라이선스는 구독이 준 것이라
   * "더 높은 판을 쓰는 중"으로 보면 바꾼 판으로 갱신하지 못한다
   */
  private async heldEdition(db: Tx, userId: bigint, now: Date): Promise<Edition | null> {
    const rows = await db.accountLicense.findMany({
      where: { userId, source: { not: 'SUBSCRIPTION' } },
    });
    const cur = currentLicense(rows, now);
    return cur?.active ? cur.edition : null;
  }

  /** 키·운영자로 쓰는 판이 구독하려는 판보다 높으면 409 (같거나 낮으면 구독이 그 위로 이어 붙거나 올려 준다) */
  private async assertNotOutranked(
    db: Tx,
    userId: bigint,
    now: Date,
    edition: SelfServeEdition,
  ): Promise<void> {
    const held = await this.heldEdition(db, userId, now);
    if (held && outranks(held, edition)) {
      throw new AppException(
        'HIGHER_EDITION_ACTIVE',
        held === 'ENTERPRISE'
          ? 'ENTERPRISE를 쓰는 중이에요. 요금제는 담당 매니저에게 문의해 주세요.'
          : `${PLAN_EDITION_LABEL[held]}를 쓰는 중이라 ${PLAN_EDITION_LABEL[edition]}로 구독할 수 없어요.`,
      );
    }
  }

  private async assertCanSubscribe(
    db: Tx,
    userId: bigint,
    now: Date,
    edition: SelfServeEdition,
  ): Promise<void> {
    const sub = await db.subscription.findUnique({
      where: { userId },
      select: { status: true },
    });
    if (sub && LIVE.includes(sub.status)) {
      throw new AppException('INVALID_SUBSCRIPTION_STATE', '이미 구독 중이에요.');
    }
    await this.assertNotOutranked(db, userId, now, edition);
  }

  /** 카드 등록 창에 넣었던 구매자 키가 내 계정의 것인지 (다른 계정의 키로 등록한 카드를 받지 않는다) */
  private async checkCustomerKey(userId: bigint, customerKey: string): Promise<void> {
    const me = await this.prisma.user.findUniqueOrThrow({
      where: { id: userId },
      select: { publicId: true },
    });
    if (customerKey !== customerKeyOf(this.secret, me.publicId)) {
      throw new AppException(
        'VALIDATION_FAILED',
        '이 계정의 결제 정보가 아니에요. 카드를 다시 등록해 주세요.',
      );
    }
  }

  private async issue(pay: PaymentProvider, dto: BillingAuthDto) {
    try {
      return await pay.issueBillingKey(dto.authKey, dto.customerKey);
    } catch (e) {
      throw paymentError(e, '카드를 등록하지 못했어요: ');
    }
  }

  /** 새 카드(빌링키)로 바꿀 구독 칸. 구독 시작·카드 바꾸기가 같이 쓴다 */
  private cardFields(
    issued: Awaited<ReturnType<PaymentProvider['issueBillingKey']>>,
    dto: BillingAuthDto,
  ) {
    return {
      billingKeyEnc: sealSecret(Buffer.from(issued.billingKey), this.secret),
      customerKey: dto.customerKey,
      cardCompany: issued.card.company?.slice(0, 40) ?? null,
      cardLast4: issued.card.last4?.slice(-4) ?? null,
    };
  }

  private provider(): PaymentProvider {
    if (!this.pay) throw new AppException('BILLING_UNAVAILABLE', '결제는 아직 준비 중이에요.');
    return this.pay;
  }

  private throwIfNotPaid(outcome: Outcome, prefix: string): void {
    if (outcome.kind === 'failed')
      throw new AppException('PAYMENT_FAILED', `${prefix}${outcome.message}`);
    if (outcome.kind === 'unknown') {
      throw new AppException(
        'PAYMENT_IN_PROGRESS',
        `${prefix}결제 결과를 확인하고 있어요. 잠시 뒤 다시 열어 주세요.`,
      );
    }
    if (outcome.kind === 'void')
      throw new AppException(
        'PAYMENT_FAILED',
        `${prefix}결제가 이뤄지지 않았어요. 다시 시도해 주세요.`,
      );
  }
}

// ---------- 순수 도움 ----------

const inProgress = () =>
  new AppException('PAYMENT_IN_PROGRESS', '결제 결과를 기다리고 있어요. 잠시 뒤 다시 열어 주세요.');
const noSubscription = () =>
  new AppException('INVALID_SUBSCRIPTION_STATE', '쓰는 중인 구독이 없어요.');

/** 결제사 예외 → 사용자에게 보일 오류 */
function paymentError(e: unknown, prefix: string): AppException {
  if (e instanceof PaymentDeclinedError)
    return new AppException('PAYMENT_FAILED', `${prefix}${e.message}`);
  if (e instanceof PaymentUnavailableError) {
    return new AppException(
      'BILLING_UNAVAILABLE',
      '결제사에 연결하지 못했어요. 잠시 뒤 다시 시도해 주세요.',
    );
  }
  throw e;
}

/** 지금 결제할 때인지 (claim이 잠금 안에서 다시 본다). manual = 계정 주인이 카드를 바꿔 바로 다시 시도 (PAST_DUE면 언제든) */
function isDue(s: Subscription, now: Date, manual: boolean): boolean {
  if (s.status === 'PAST_DUE') return manual || (!!s.nextRetryAt && s.nextRetryAt <= now);
  return (
    s.status === 'ACTIVE' &&
    !manual &&
    !s.cancelAtPeriodEnd &&
    !!s.currentPeriodEnd &&
    s.currentPeriodEnd.getTime() - RENEW_LEAD_MS <= now.getTime()
  );
}

function subscriptionView(s: Subscription): SubscriptionView {
  return {
    id: s.publicId,
    edition: s.edition,
    status: s.status,
    priceKrw: s.priceKrw,
    currentPeriodStart: s.currentPeriodStart?.toISOString() ?? null,
    currentPeriodEnd: s.currentPeriodEnd?.toISOString() ?? null,
    cancelAtPeriodEnd: s.cancelAtPeriodEnd,
    canceledAt: s.canceledAt?.toISOString() ?? null,
    nextRetryAt: s.nextRetryAt?.toISOString() ?? null,
    retryCount: s.retryCount,
    card: { company: s.cardCompany, last4: s.cardLast4 },
    createdAt: s.createdAt.toISOString(),
  };
}

function invoiceView(i: Invoice): InvoiceView {
  return {
    id: i.publicId,
    periodStart: i.periodStart.toISOString(),
    periodEnd: i.periodEnd.toISOString(),
    amountKrw: i.amountKrw,
    status: i.status,
    paidAt: i.paidAt?.toISOString() ?? null,
    failureReason: i.failureReason,
    receiptUrl: i.receiptUrl,
    refundedAt: i.refundedAt?.toISOString() ?? null,
    refundedKrw: i.refundedKrw,
    upgrade: i.upgradeTo ? { to: i.upgradeTo, days: paidDays(i.periodStart, i.periodEnd) } : null,
    createdAt: i.createdAt.toISOString(),
  };
}

/**
 * 관리자 화면에 붙이는 계정 요약. 이메일은 가린다 (구독·청구서 목록은 사람을 찾는 화면이 아니다: 최소 표시).
 * 전체 주소는 관리자 사용자 상세에서 보이고, 그 조회는 조회 기록에 남는다 (admin-access-log.interceptor.ts)
 */
const ADMIN_INCLUDE = {
  user: { select: { publicId: true, name: true, email: true, deletedAt: true } },
} as const;
type AccountRow = { publicId: string; name: string; email: string; deletedAt: Date | null };
const accountRef = (u: AccountRow) => ({
  id: u.publicId,
  name: u.name,
  email: maskEmail(u.email),
  deletedAt: u.deletedAt?.toISOString() ?? null,
});
/** 관리자 목록 검색: 이름·이메일 일부, 또는 사용자 공개 ID */
const accountSearch = (q: string): Prisma.UserWhereInput => ({
  OR: [{ name: { contains: q } }, { email: { contains: q } }, { publicId: q.toUpperCase() }],
});

/** 관리자 화면의 구독: 사용자 화면 + 계정, INCOMPLETE도 그대로 */
function adminSubscriptionView(s: Subscription & { user: AccountRow }) {
  return { ...subscriptionView(s), account: accountRef(s.user) };
}

function adminInvoiceView(i: Invoice & { user: AccountRow }) {
  return {
    ...invoiceView(i),
    account: accountRef(i.user),
    failureCode: i.failureCode,
    refundReason: i.refundReason,
    paymentKey: i.paymentKey ? `${i.paymentKey.slice(0, 6)}…` : null, // 결제사 화면에서 찾을 만큼만
  };
}
