// 자동결제 구독 e2e (가짜 결제사 MockPaymentProvider, 토스 키 없이): 구독 → PRO 라이선스, 갱신 성공 → 라이선스 이어 붙임,
// 갱신 실패 → PAST_DUE → 1·3·7일 다시 시도 → EXPIRED, 카드 바꾸면 바로 다시 결제, 해지 예약·해지 취소·기간 끝 CANCELED,
// 기업용이면 409, 첫 결제 거절 402, 웹훅(결과 모름 → 결제사에 다시 물어 정리, 같은 알림 여러 번). 구독은 계정 단위 (/me/billing).
// 관리자 환불·가격 역할은 admin-billing.e2e-spec.ts. 실행: npm run test:e2e   (MySQL 필요)
//
// [시각]  갱신·다시 시도는 점검(BillingService.sweep)에 미래 시각을 넘겨 흉내 낸다. 점검은 테스트 DB의 모든 구독을 보므로
//   이 파일이 만든 구독은 끝날 때 지운다 (지난 실행의 구독이 쌓여 점검 한 번의 처리 수(100)를 채우지 않게).
// [가격]  PRO 월 가격(plan_entitlements, 표 전체에 하나)을 E2E_PRICE로 둔다. admin-billing.e2e-spec.ts도 같은 값을 쓰고
//   되돌리지 않는다: 두 파일이 동시에 돌 때 한쪽이 되돌리면 다른 쪽이 '팔지 않음'을 받는다 (테스트 DB에만 남는 값).
import { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types';
import {
  PAYMENT_PROVIDER,
  type PaymentProvider,
} from '../src/core/infra/payments/payment-provider';
import { PrismaService } from '../src/core/infra/prisma/prisma.service';
import { AuthService } from '../src/domains/auth/auth.service';
import { BillingService } from '../src/domains/billing/billing.service';
import { DAY_MS } from '../src/domains/billing/billing.rules';
import { RedeemCodeService } from '../src/domains/redeem-codes/redeem-code.service';

const E2E_PRICE = 19_000;
// MAX 월 가격 (PRO의 윗판, 같은 카드 구독). 이 파일만 쓰는 값
const E2E_MAX_PRICE = 29_000;
const run = Date.now();
let seq = 0;
const publicId = () => `01SUB${String(run).slice(-12)}${String(++seq).padStart(9, '0')}`;

type Sub = {
  status: string;
  priceKrw: number;
  currentPeriodStart: string;
  currentPeriodEnd: string;
  cancelAtPeriodEnd: boolean;
  nextRetryAt: string | null;
  retryCount: number;
  card: { company: string | null; last4: string | null };
};
type Inv = {
  id: string;
  status: string;
  amountKrw: number;
  upgrade?: { to: string; days: number } | null;
  refundedKrw: number;
  periodStart: string;
  periodEnd: string;
};
type Billing = {
  provider: string | null;
  customerKey: string | null;
  proPriceKrw: number | null;
  maxPriceKrw: number | null;
  blocked: string | null;
  heldEdition: string | null;
  upgradeQuote: { edition: string; amountKrw: number; days: number; monthlyKrw: number } | null;
  subscription: Sub | null;
  invoices: Inv[];
};
type License = {
  current: { edition: string; endsAt: string; active: boolean } | null;
  history: { edition: string; source: string; status: string }[] | null;
};

type Person = { id: bigint; publicId: string; token: string };
type Ws = { wid: string; id: bigint; owner: Person };

describe('자동결제 구독 (e2e, 가짜 결제사)', () => {
  let app: NestExpressApplication;
  let http: App;
  let prisma: PrismaService;
  let billing: BillingService;
  let codes: RedeemCodeService;
  let auth: AuthService;
  const made: bigint[] = [];

  const as = (who: Person) => ({
    get: (path: string) =>
      request(http).get(`/api/v1${path}`).set('Authorization', `Bearer ${who.token}`),
    post: (path: string, body?: object) =>
      request(http).post(`/api/v1${path}`).set('Authorization', `Bearer ${who.token}`).send(body),
  });
  const data = <T>(res: request.Response) => (res.body as { data: T }).data;
  const code = (res: request.Response) => (res.body as { error: { code: string } }).error.code;
  // 구독·요금제는 계정 단위라 작업실의 대표 계정으로 /me 아래를 본다
  const view = async (ws: Ws) => data<Billing>(await as(ws.owner).get('/me/billing').expect(200));
  const license = async (ws: Ws) =>
    data<License>(await as(ws.owner).get('/me/license').expect(200));
  /** 대표가 카드 등록 → 구독 (authKey가 가짜 카드를 고른다: 'decline' 거절, 'unknown' 응답 끊김) */
  const subscribe = async (ws: Ws, authKey: string, status: number) => {
    const { customerKey } = await view(ws);
    return as(ws.owner).post('/me/billing/subscribe', { authKey, customerKey }).expect(status);
  };
  /** 대표가 카드 바꾸기 (결제가 밀린 중이면 그 자리에서 다시 결제한다) */
  const changeCard = (ws: Ws, authKey: string, customerKey: string | null) =>
    as(ws.owner).post('/me/billing/card', { authKey, customerKey });
  /** 결제사 웹훅 (로그인 없음) */
  const webhook = (body: object) => request(http).post('/api/v1/billing/webhooks/toss').send(body);
  const subRow = (ws: Ws) =>
    prisma.subscription.findUniqueOrThrow({ where: { userId: ws.owner.id } });

  /** 새 계정 하나 */
  async function person(name: string): Promise<Person> {
    const u = await prisma.user.create({
      data: {
        publicId: publicId(),
        email: `sub-${name}.${run}.${seq}@example.com`,
        name,
        emailVerifiedAt: new Date(),
      },
    });
    made.push(u.id);
    return { id: u.id, publicId: u.publicId, token: (await auth.startSession(u, {})).accessToken };
  }

  /** 새 대표 계정 + 작업실 하나 (API로 만든다, 라이선스 없음 = 무료). 요금제는 계정 단위라 테스트마다 계정을 따로 둔다 */
  async function newWorkspace(name: string): Promise<Ws> {
    const owner = await person('owner');
    const ws = data<{ id: string }>(
      await as(owner).post('/workspaces', { name, businessType: 'STUDIO' }).expect(201),
    );
    const row = await prisma.workspace.findUniqueOrThrow({ where: { publicId: ws.id } });
    return { wid: ws.id, id: row.id, owner };
  }

  beforeAll(async () => {
    const { AppModule } = await import('../src/app.module');
    const { setupApp } = await import('../src/app.setup');
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication<NestExpressApplication>();
    setupApp(app);
    await app.init();
    http = app.getHttpServer();
    prisma = app.get(PrismaService);
    billing = app.get(BillingService);
    codes = app.get(RedeemCodeService);
    auth = app.get(AuthService);
    await prisma.planEntitlement.upsert({
      where: { edition: 'PRO' },
      update: { monthlyPriceKrw: E2E_PRICE },
      create: { edition: 'PRO', monthlyPriceKrw: E2E_PRICE },
    });
    await prisma.planEntitlement.upsert({
      where: { edition: 'MAX' },
      update: { monthlyPriceKrw: E2E_MAX_PRICE },
      create: { edition: 'MAX', monthlyPriceKrw: E2E_MAX_PRICE },
    });
  });

  afterAll(async () => {
    if (made.length) await prisma?.subscription.deleteMany({ where: { userId: { in: made } } });
    await app?.close();
  });

  it('구독은 내 계정 것만: 구매자 키는 계정마다 다르고, 다른 계정의 구매자 키로는 시작할 수 없다(400). 로그인하지 않으면 401', async () => {
    const ws = await newWorkspace('권한 스튜디오');
    const mine = await view(ws);
    expect(mine).toMatchObject({ provider: 'mock', proPriceKrw: E2E_PRICE, blocked: null });
    expect(mine.customerKey).toMatch(/^u_[0-9a-f]{40}$/);
    // 작업실 멤버여도 남의 구독은 볼 수 없다: 각자 자기 계정의 /me/billing만 있다
    const other = await person('other');
    const theirs = data<Billing>(await as(other).get('/me/billing').expect(200));
    expect(theirs.customerKey).not.toBe(mine.customerKey);
    const res = await as(other)
      .post('/me/billing/subscribe', { authKey: 'mock-ok', customerKey: mine.customerKey })
      .expect(400);
    expect(code(res)).toBe('VALIDATION_FAILED');
    await request(http).get('/api/v1/me/billing').expect(401);
  });

  it('웹훅: 응답이 끊긴 결제는 PENDING(409) → 웹훅이 결제사에 다시 물어 PAID·PRO로. 같은 알림이 또 와도 한 번만', async () => {
    const ws = await newWorkspace('웹훅 스튜디오');
    expect(code(await subscribe(ws, 'mock-unknown-1', 409))).toBe('PAYMENT_IN_PROGRESS');
    const pending = await view(ws);
    expect(pending.subscription).toBeNull(); // 아직 구독이 아니다 (INCOMPLETE)
    expect(pending.invoices[0]).toMatchObject({ status: 'PENDING', amountKrw: E2E_PRICE });
    // 결과를 기다리는 동안 다시 구독을 눌러도 두 번째 결제는 만들지 않는다
    expect(code(await subscribe(ws, 'mock-ok-again', 409))).toBe('PAYMENT_IN_PROGRESS');

    const hook = {
      eventType: 'PAYMENT_STATUS_CHANGED',
      data: { orderId: pending.invoices[0].id, status: 'DONE' },
    };
    await webhook(hook).expect(200);
    const after = await view(ws);
    expect(after.subscription).toMatchObject({ status: 'ACTIVE', priceKrw: E2E_PRICE });
    expect(after.invoices.map((i) => i.status)).toEqual(['PAID']);
    expect((await license(ws)).current).toMatchObject({ edition: 'PRO', active: true });
    const rows = await prisma.accountLicense.count({ where: { userId: ws.owner.id } });

    await webhook(hook).expect(200);
    expect(await prisma.accountLicense.count({ where: { userId: ws.owner.id } })).toBe(rows);
    expect((await view(ws)).invoices).toHaveLength(1);
    // 모르는 주문·이상한 본문도 200 (결제사가 계속 다시 보내지 않게), 아무것도 바뀌지 않는다
    await webhook({ data: { orderId: 'NOPE' } }).expect(200);
    await webhook({ hello: 1 }).expect(200);
  });

  it('웹훅: 결제사 화면에서 일부 환불 → PAID 그대로 + refundedKrw, 같은 알림 다시 와도 그대로, 나머지까지 취소 → REFUNDED(전액)', async () => {
    const ws = await newWorkspace('부분 환불 스튜디오');
    await subscribe(ws, 'mock-ok-partial', 200);
    const [inv] = (await view(ws)).invoices;
    expect(inv).toMatchObject({ status: 'PAID', refundedKrw: 0 });
    const pay = app.get<PaymentProvider>(PAYMENT_PROVIDER);
    const { paymentKey } = await prisma.invoice.findUniqueOrThrow({ where: { publicId: inv.id } });
    const hook = { eventType: 'PAYMENT_STATUS_CHANGED', data: { orderId: inv.id } };

    await pay.cancel(paymentKey!, '일부 환불', 4_000);
    await webhook(hook).expect(200);
    await webhook(hook).expect(200);
    expect((await view(ws)).invoices[0]).toMatchObject({ status: 'PAID', refundedKrw: 4_000 });

    await pay.cancel(paymentKey!, '나머지');
    await webhook(hook).expect(200);
    expect((await view(ws)).invoices[0]).toMatchObject({
      status: 'REFUNDED',
      refundedKrw: E2E_PRICE,
    });
  });

  it('구독: 무료에서 PRO가 지금부터 → 갱신 성공이면 라이선스를 결제 기간만큼 이어 붙인다. 이미 구독 중이면 409', async () => {
    const ws = await newWorkspace('구독 스튜디오');
    expect((await license(ws)).current).toBeNull();

    const started = data<Billing>(await subscribe(ws, 'mock-ok-1', 200));
    const sub = started.subscription!;
    expect(sub).toMatchObject({
      status: 'ACTIVE',
      priceKrw: E2E_PRICE,
      cancelAtPeriodEnd: false,
      card: { company: '테스트카드', last4: '4242' },
    });
    expect(started.blocked).toBe('SUBSCRIBED');
    expect(started.invoices).toEqual([
      expect.objectContaining({
        status: 'PAID',
        amountKrw: E2E_PRICE,
        periodEnd: sub.currentPeriodEnd,
      }),
    ]);
    const lic = await license(ws);
    expect(lic.current).toMatchObject({
      edition: 'PRO',
      active: true,
      endsAt: sub.currentPeriodEnd,
    });
    expect(lic.history?.map((h) => `${h.edition}:${h.source}:${h.status}`)).toEqual([
      'PRO:subscription:active',
    ]);

    expect(code(await subscribe(ws, 'mock-ok-2', 409))).toBe('INVALID_SUBSCRIPTION_STATE');

    // 갱신: 기간 끝 30분 전 점검 → 다음 기간 결제, 라이선스 끝 = 새 기간 끝
    const end = new Date(sub.currentPeriodEnd);
    await billing.sweep(new Date(end.getTime() - 30 * 60_000));
    const renewed = await view(ws);
    expect(renewed.subscription).toMatchObject({
      status: 'ACTIVE',
      currentPeriodStart: sub.currentPeriodEnd,
    });
    const nextEnd = renewed.subscription!.currentPeriodEnd;
    expect(new Date(nextEnd).getTime()).toBeGreaterThan(end.getTime() + 27 * DAY_MS);
    expect(renewed.invoices.map((i) => i.status)).toEqual(['PAID', 'PAID']);
    const lic2 = await prisma.accountLicense.findMany({
      where: { userId: ws.owner.id, source: 'SUBSCRIPTION' },
      orderBy: { id: 'desc' },
    });
    expect(lic2[0].endsAt.toISOString()).toBe(nextEnd);
    // 같은 시각에 점검이 또 돌아도 두 번 결제하지 않는다 (이미 다음 기간)
    await billing.sweep(new Date(end.getTime() - 20 * 60_000));
    expect((await view(ws)).invoices).toHaveLength(2);
  });

  it('MAX 구독: 고른 판으로 결제·라이선스. 판 바꾸기(MAX → PRO)는 다음 결제부터 새 가격·새 판, 이번 기간은 MAX 그대로', async () => {
    const ws = await newWorkspace('MAX 스튜디오');
    expect((await view(ws)).maxPriceKrw).toBe(E2E_MAX_PRICE);
    const { customerKey } = await view(ws);
    const started = data<Billing>(
      await as(ws.owner)
        .post('/me/billing/subscribe', { authKey: 'mock-ok-max', customerKey, edition: 'MAX' })
        .expect(200),
    );
    const sub = started.subscription!;
    expect(sub).toMatchObject({ edition: 'MAX', status: 'ACTIVE', priceKrw: E2E_MAX_PRICE });
    expect(started.invoices[0]).toMatchObject({ status: 'PAID', amountKrw: E2E_MAX_PRICE });
    expect((await license(ws)).current).toMatchObject({ edition: 'MAX', active: true });

    // 다음 결제부터 PRO: 구독 행은 바로 PRO·PRO 가격, 라이선스는 이번 기간 끝까지 MAX
    const changed = data<Billing>(
      await as(ws.owner).post('/me/billing/plan', { edition: 'PRO' }).expect(200),
    );
    expect(changed.subscription).toMatchObject({ edition: 'PRO', priceKrw: E2E_PRICE });
    expect((await license(ws)).current).toMatchObject({ edition: 'MAX', active: true });
    await as(ws.owner).post('/me/billing/plan', { edition: 'GOLD' }).expect(400);

    // 갱신 결제: PRO 가격으로 결제되고 라이선스가 PRO로 바뀐다
    const end = new Date(sub.currentPeriodEnd);
    await billing.sweep(new Date(end.getTime() - 30 * 60_000));
    const renewed = await view(ws);
    expect(renewed.invoices.map((i) => i.amountKrw)).toEqual([E2E_PRICE, E2E_MAX_PRICE]);
    // 갱신 결제 시각(기간 끝 30분 전)부터 PRO 라이선스: 새로 생긴 구독 라이선스가 PRO (지금 시각에는 아직 MAX 기간)
    const newest = await prisma.accountLicense.findFirstOrThrow({
      where: { userId: ws.owner.id, source: 'SUBSCRIPTION' },
      orderBy: { id: 'desc' },
    });
    expect(newest.edition).toBe('PRO');
  });

  it('PRO → MAX 올리기: 남은 기간 차액을 바로 결제하고 바로 MAX, 결제일은 그대로. 거절되면 PRO 그대로·구독 상태도 그대로', async () => {
    const ws = await newWorkspace('올리기 스튜디오');
    const sub = data<Billing>(await subscribe(ws, 'mock-ok-up', 200)).subscription!;
    // 확인 창용 견적: 막 구독해서 거의 한 달이 남았다 → 차액(29,000 − 19,000)의 거의 전부
    const quote = (await view(ws)).upgradeQuote!;
    expect(quote).toMatchObject({ edition: 'MAX', monthlyKrw: E2E_MAX_PRICE });
    expect(quote.amountKrw).toBeGreaterThanOrEqual(E2E_MAX_PRICE - E2E_PRICE - 1);
    expect(quote.amountKrw).toBeLessThanOrEqual(E2E_MAX_PRICE - E2E_PRICE);

    const up = data<Billing>(
      await as(ws.owner).post('/me/billing/plan', { edition: 'MAX' }).expect(200),
    );
    expect(up.subscription).toMatchObject({
      edition: 'MAX',
      priceKrw: E2E_MAX_PRICE,
      status: 'ACTIVE',
      currentPeriodEnd: sub.currentPeriodEnd, // 결제일은 그대로
    });
    expect(up.invoices[0]).toMatchObject({ status: 'PAID', upgrade: { to: 'MAX' } });
    expect(up.invoices[0].amountKrw).toBeLessThanOrEqual(E2E_MAX_PRICE - E2E_PRICE);
    expect((await license(ws)).current).toMatchObject({ edition: 'MAX', active: true });
    expect(up.upgradeQuote).toBeNull(); // 이미 MAX

    // 거절: 카드를 거절되는 카드로 바꾼 다른 계정은 올리기가 402, PRO·ACTIVE 그대로, 청구서는 FAILED
    const ws2 = await newWorkspace('올리기 거절');
    await subscribe(ws2, 'mock-ok-up2', 200);
    await changeCard(ws2, 'mock-decline-up2', (await view(ws2)).customerKey).expect(200);
    expect(code(await as(ws2.owner).post('/me/billing/plan', { edition: 'MAX' }).expect(402))).toBe(
      'PAYMENT_FAILED',
    );
    const after = await view(ws2);
    expect(after.subscription).toMatchObject({ edition: 'PRO', status: 'ACTIVE' });
    expect(after.invoices[0]).toMatchObject({ status: 'FAILED', upgrade: { to: 'MAX' } });
    expect((await license(ws2)).current).toMatchObject({ edition: 'PRO', active: true });
  });

  it('구독이 없으면 판 바꾸기는 409', async () => {
    const ws = await newWorkspace('판 바꾸기 없음');
    expect(code(await as(ws.owner).post('/me/billing/plan', { edition: 'MAX' }).expect(409))).toBe(
      'INVALID_SUBSCRIPTION_STATE',
    );
  });

  it('해지 예약 → 해지 취소 → 다시 해지 → 기간이 끝나면 CANCELED (라이선스는 그날까지, 늘지 않음). 끝난 뒤 해지 취소는 409', async () => {
    const ws = await newWorkspace('해지 스튜디오');
    const sub = data<Billing>(await subscribe(ws, 'mock-ok-c', 200)).subscription!;
    const c1 = data<Billing>(await as(ws.owner).post('/me/billing/cancel').expect(200));
    expect(c1.subscription).toMatchObject({ status: 'ACTIVE', cancelAtPeriodEnd: true });
    const r = data<Billing>(await as(ws.owner).post('/me/billing/resume').expect(200));
    expect(r.subscription?.cancelAtPeriodEnd).toBe(false);
    await as(ws.owner).post('/me/billing/cancel').expect(200);

    const end = new Date(sub.currentPeriodEnd);
    await billing.sweep(new Date(end.getTime() - 30 * 60_000)); // 해지 예약이라 갱신 결제를 하지 않는다
    expect((await view(ws)).invoices).toHaveLength(1);
    await billing.sweep(new Date(end.getTime() + 60_000));
    const done = await view(ws);
    expect(done.subscription).toMatchObject({ status: 'CANCELED' });
    // 끝난 구독의 결제 수단(빌링키)은 비운다
    expect((await subRow(ws)).billingKeyEnc).toBeNull();
    expect(done.blocked).toBeNull(); // 다시 구독할 수 있다
    expect((await license(ws)).current?.endsAt).toBe(sub.currentPeriodEnd);
    expect(code(await as(ws.owner).post('/me/billing/resume').expect(409))).toBe(
      'INVALID_SUBSCRIPTION_STATE',
    );
  });

  it('갱신 실패 → PAST_DUE → 1·3·7일 다시 시도 → EXPIRED. 라이선스는 낸 기간 끝까지만', async () => {
    const ws = await newWorkspace('실패 스튜디오');
    const { customerKey } = await view(ws);
    const sub = data<Billing>(await subscribe(ws, 'mock-ok-f', 200)).subscription!;
    // 쓰는 중에 카드를 거절 카드로 바꾼다 (ACTIVE라 바로 결제하지 않는다)
    const changed = data<Billing>(await changeCard(ws, 'mock-decline-f', customerKey).expect(200));
    expect(changed.subscription?.card.last4).toBe('0002');
    expect(changed.invoices).toHaveLength(1);

    const end = new Date(sub.currentPeriodEnd);
    const t0 = new Date(end.getTime() - 30 * 60_000);
    await billing.sweep(t0);
    const pd = await view(ws);
    expect(pd.subscription).toMatchObject({
      status: 'PAST_DUE',
      retryCount: 0,
      nextRetryAt: new Date(t0.getTime() + DAY_MS).toISOString(),
    });
    expect(pd.invoices[0].status).toBe('FAILED');
    expect(pd.blocked).toBe('SUBSCRIBED');

    await billing.sweep(new Date(t0.getTime() + 0.5 * DAY_MS)); // 아직 다시 시도할 때가 아니다
    expect((await view(ws)).invoices).toHaveLength(2);
    await billing.sweep(new Date(t0.getTime() + DAY_MS));
    expect((await subRow(ws)).retryCount).toBe(1);
    await billing.sweep(new Date(t0.getTime() + 3 * DAY_MS));
    expect((await subRow(ws)).retryCount).toBe(2);
    await billing.sweep(new Date(t0.getTime() + 7 * DAY_MS));
    const ex = await view(ws);
    expect(ex.subscription).toMatchObject({ status: 'EXPIRED', nextRetryAt: null });
    expect((await subRow(ws)).billingKeyEnc).toBeNull();
    expect(ex.invoices.map((i) => i.status)).toEqual([
      'FAILED',
      'FAILED',
      'FAILED',
      'FAILED',
      'PAID',
    ]);
    // 라이선스는 늘지 않았다: 낸 기간 끝에 끝남 → 지금 효과 있는 것 없음(그 시각 기준)
    const lic = await prisma.accountLicense.findMany({
      where: { userId: ws.owner.id, source: 'SUBSCRIPTION' },
    });
    expect(lic.map((l) => l.endsAt.toISOString())).toEqual([sub.currentPeriodEnd]);
    // 더 점검해도 결제하지 않는다
    await billing.sweep(new Date(t0.getTime() + 30 * DAY_MS));
    expect((await view(ws)).invoices).toHaveLength(5);
  });

  it('결제가 밀린 중 카드를 바꾸면 그 자리에서 다시 결제 → ACTIVE (거절 카드로 바꾼 시도는 횟수에 세지 않는다)', async () => {
    const ws = await newWorkspace('복구 스튜디오');
    const { customerKey } = await view(ws);
    const sub = data<Billing>(await subscribe(ws, 'mock-ok-r', 200)).subscription!;
    await changeCard(ws, 'mock-decline-r', customerKey).expect(200);
    const end = new Date(sub.currentPeriodEnd);
    await billing.sweep(new Date(end.getTime() - 30 * 60_000));
    expect((await subRow(ws)).status).toBe('PAST_DUE');
    // 거절 카드로 다시 바꿔도 402 (카드는 바뀜), 횟수는 세지 않는다
    const again = await changeCard(ws, 'mock-decline-r2', customerKey).expect(402);
    expect(code(again)).toBe('PAYMENT_FAILED');
    expect((await subRow(ws)).retryCount).toBe(0);
    const ok = data<Billing>(await changeCard(ws, 'mock-ok-r2', customerKey).expect(200));
    expect(ok.subscription).toMatchObject({
      status: 'ACTIVE',
      retryCount: 0,
      nextRetryAt: null,
      card: { last4: '4242' },
    });
    expect(ok.invoices[0].status).toBe('PAID');
  });

  it('첫 결제 거절은 402 (구독 없음, 무료 그대로). 기업용을 쓰는 계정은 409 HIGHER_EDITION_ACTIVE', async () => {
    const ws = await newWorkspace('거절 스튜디오');
    expect(code(await subscribe(ws, 'mock-decline-1', 402))).toBe('PAYMENT_FAILED');
    const v = await view(ws);
    expect(v.subscription).toBeNull();
    expect(v.invoices.map((i) => i.status)).toEqual(['FAILED']);
    expect((await license(ws)).current).toBeNull();
    // 다른 카드로 다시 하면 된다
    expect(data<Billing>(await subscribe(ws, 'mock-ok-1', 200)).subscription?.status).toBe(
      'ACTIVE',
    );

    const ent = await newWorkspace('기업 스튜디오');
    await codes.adminGrantLicense(
      ent.owner.publicId,
      'ENTERPRISE',
      { value: 12, unit: 'month' },
      '[테스트] 계약',
    );
    expect((await view(ent)).blocked).toBe('HIGHER_EDITION');
    const res = await subscribe(ent, 'mock-ok-1', 409);
    expect(code(res)).toBe('HIGHER_EDITION_ACTIVE');
    expect((res.body as { error: { message: string } }).error.message).toContain(
      'ENTERPRISE를 쓰는 중이에요',
    );
  });

  it('키·운영자로 MAX를 쓰는 계정: PRO 구독은 409, 쓰던 PRO 구독은 해지 예약되고 갱신 때 결제하지 않으며 MAX 기간은 그대로', async () => {
    // 새로 구독: MAX를 쓰는 중이면 PRO는 막고(결제되면 MAX가 끝난다), 같은 판(MAX)은 이어 붙이게 둔다
    const held = await newWorkspace('MAX 키 스튜디오');
    await codes.adminGrantLicense(
      held.owner.publicId,
      'MAX',
      { value: 12, unit: 'month' },
      '[테스트] MAX',
    );
    const v = await view(held);
    expect(v.heldEdition).toBe('MAX');
    expect(v.blocked).toBeNull(); // MAX 구독은 열려 있다
    expect(code(await subscribe(held, 'mock-ok-1', 409))).toBe('HIGHER_EDITION_ACTIVE'); // 기본 판 = PRO

    // 갱신: PRO 구독 중에 MAX를 켜면 구독은 해지 예약, 갱신 점검은 결제하지 않고 MAX 끝은 그대로
    const ws = await newWorkspace('PRO 구독 후 MAX 스튜디오');
    const sub = data<Billing>(await subscribe(ws, 'mock-ok-1', 200)).subscription!;
    await codes.adminGrantLicense(
      ws.owner.publicId,
      'MAX',
      { value: 12, unit: 'month' },
      '[테스트] MAX',
    );
    expect((await subRow(ws)).cancelAtPeriodEnd).toBe(true);
    const maxEnd = (await license(ws)).current!.endsAt;
    // 해지 예약을 사용자가 되돌려도 갱신 점검이 다시 막는다
    await prisma.subscription.update({
      where: { userId: ws.owner.id },
      data: { cancelAtPeriodEnd: false },
    });
    await billing.sweep(new Date(new Date(sub.currentPeriodEnd).getTime() - 30 * 60_000));
    const after = await view(ws);
    expect(after.invoices).toHaveLength(1); // 첫 결제뿐
    expect((await subRow(ws)).status).toBe('CANCELED');
    expect((await license(ws)).current).toMatchObject({
      edition: 'MAX',
      active: true,
      endsAt: maxEnd,
    });
  });
});
