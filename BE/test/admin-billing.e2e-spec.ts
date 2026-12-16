// 로컬 관리자 서버 e2e: 자동결제 구독·청구서 목록과 환불(가짜 결제사), 월 가격 역할(재무만 바꾸고 운영은 보기만), 감사 기록.
// 구독은 사용자 API와 같은 BillingService.subscribe로 만든다 (사용자 흐름은 subscriptions.e2e-spec.ts). 실행: npm run test:e2e
import { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import type { App } from 'supertest/types';
import { PrismaService } from '../src/core/infra/prisma/prisma.service';
import { BillingService } from '../src/domains/billing/billing.service';
import { adminLock, as, createAdmin, LOCK_WAIT_MS, login } from './admin-login';

// subscriptions.e2e-spec.ts와 같은 값 (그 파일 [가격] 주석: 되돌리지 않는다)
const E2E_PRICE = 19_000;
const run = String(Date.now()).slice(-12);
const pid = (tag: string) => `01ABL${tag}${run}`.padEnd(26, '0');

type AdminInvoice = {
  id: string;
  status: string;
  amountKrw: number;
  refundedKrw: number;
  account: { id: string };
  refundReason: string | null;
};

describe('로컬 관리자 서버: 결제 (e2e)', () => {
  let app: NestExpressApplication;
  let http: App;
  let prisma: PrismaService;
  let billing: BillingService;
  let unlock: () => Promise<void>;
  let finance: ReturnType<typeof as>;
  let ops: ReturnType<typeof as>;
  const made: bigint[] = [];
  const data = <T>(res: { body: unknown }) => (res.body as { data: T }).data;
  const refund = (who: ReturnType<typeof as>, invoiceId: string, body: object) =>
    who('post', `/api/billing/invoices/${invoiceId}/refund`).send(body);

  /** 계정 하나 + PRO 구독 (첫 달 결제됨) → 그 청구서 id. 요금제는 계정 단위라 계정마다 따로 만든다 */
  async function subscribed(tag: string) {
    const u = await prisma.user.create({
      data: {
        publicId: pid(tag),
        email: `admin-billing.${tag}.${run}@example.com`,
        name: `결제 ${tag}`,
        emailVerifiedAt: new Date(),
      },
    });
    made.push(u.id);
    const v = await billing.view(u.id);
    const done = await billing.subscribe(u.id, {
      authKey: `mock-ok-${tag}`,
      customerKey: v.customerKey,
    });
    return { uid: u.publicId, id: u.id, invoiceId: done.invoices[0].id };
  }

  beforeAll(async () => {
    unlock = await adminLock();
    const { AdminModule, setupAdminApp } = await import('../src/admin/admin.module');
    const moduleRef = await Test.createTestingModule({ imports: [AdminModule] }).compile();
    app = moduleRef.createNestApplication<NestExpressApplication>();
    setupAdminApp(app);
    await app.init();
    http = app.getHttpServer();
    prisma = app.get(PrismaService);
    billing = app.get(BillingService);
    finance = as(
      http,
      await login(http, prisma, await createAdmin(prisma, 'FINANCE', { tag: 'bill-fin' })),
    );
    ops = as(
      http,
      await login(http, prisma, await createAdmin(prisma, 'OPS', { tag: 'bill-ops' })),
    );
    await prisma.planEntitlement.upsert({
      where: { edition: 'PRO' },
      update: { monthlyPriceKrw: E2E_PRICE },
      create: { edition: 'PRO', monthlyPriceKrw: E2E_PRICE },
    });
  }, LOCK_WAIT_MS);

  afterAll(async () => {
    if (made.length) await prisma?.subscription.deleteMany({ where: { userId: { in: made } } });
    await app?.close();
    await unlock?.();
  });

  it('월 가격: 운영은 보기만(403), 재무가 PRO·MAX만 정한다 (기업용·무료·범위 밖 400), 감사 기록 plan.price', async () => {
    const plans = data<{ plans: { edition: string; monthlyPriceKrw: number | null }[] }>(
      await ops('get', '/api/plans').expect(200),
    );
    expect(plans.plans.find((p) => p.edition === 'PRO')?.monthlyPriceKrw).toBe(E2E_PRICE);
    await ops('put', '/api/plans/price')
      .send({ edition: 'PRO', monthlyPriceKrw: 1000 })
      .expect(403);
    await finance('put', '/api/plans/price')
      .send({ edition: 'ENTERPRISE', monthlyPriceKrw: 1000 })
      .expect(400);
    await finance('put', '/api/plans/price')
      .send({ edition: 'PRO', monthlyPriceKrw: 99 })
      .expect(400);
    await finance('put', '/api/plans/price')
      .send({ edition: 'PRO', monthlyPriceKrw: 19000.5 })
      .expect(400);
    const saved = data<{ monthlyPriceKrw: number }>(
      await finance('put', '/api/plans/price')
        .send({ edition: 'PRO', monthlyPriceKrw: E2E_PRICE })
        .expect(200),
    );
    expect(saved.monthlyPriceKrw).toBe(E2E_PRICE);
    const audit = await prisma.adminAuditLog.findFirstOrThrow({
      where: { action: 'plan.price' },
      orderBy: { id: 'desc' },
    });
    expect(audit.summary).toMatchObject({ monthlyPriceKrw: E2E_PRICE });
  });

  it('개요의 돈 숫자(MRR·결제 밀림·7일 안에 끝나는 라이선스)는 재무·소유자만, 운영에는 null', async () => {
    const ws = await subscribed('ov');
    type Ov = {
      billing: { mrrKrw: number | null; pastDue: number | null; licensesEnding7d: number | null };
    };
    const fin = data<Ov>(await finance('get', '/api/overview').expect(200)).billing;
    // 다른 파일의 구독이 함께 세어지므로 값이 아니라 '이 구독을 더한 만큼 이상'을 본다
    expect(fin.mrrKrw).toBeGreaterThanOrEqual(E2E_PRICE);
    expect(typeof fin.pastDue).toBe('number');
    expect(typeof fin.licensesEnding7d).toBe('number');
    expect(data<Ov>(await ops('get', '/api/overview').expect(200)).billing).toEqual({
      mrrKrw: null,
      pastDue: null,
      licensesEnding7d: null,
    });
    // 해지 예약한 구독의 라이선스가 7일 안에 끝나면 센다 (자동결제로 이어지는 구독은 세지 않는다)
    const sub = await prisma.subscription.findUniqueOrThrow({ where: { userId: ws.id } });
    const soon = new Date(Date.now() + 3 * 86_400_000);
    await prisma.accountLicense.updateMany({
      where: { userId: ws.id, source: 'SUBSCRIPTION' },
      data: { endsAt: soon },
    });
    const before = data<Ov>(await finance('get', '/api/overview').expect(200)).billing;
    await prisma.subscription.update({ where: { id: sub.id }, data: { cancelAtPeriodEnd: true } });
    const after = data<Ov>(await finance('get', '/api/overview').expect(200)).billing;
    expect(after.licensesEnding7d).toBe(before.licensesEnding7d! + 1);
  });

  it('구독·청구서 목록(재무), 운영은 403. 사용자 상세에 구독·청구서 (요금제는 계정 단위)', async () => {
    const s = await subscribed('L');
    const subs = await finance('get', `/api/billing/subscriptions?status=ACTIVE&q=${s.uid}`).expect(
      200,
    );
    expect(data<{ account: { id: string }; status: string; priceKrw: number }[]>(subs)).toEqual([
      expect.objectContaining({
        // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment -- jest 비교 도우미는 any를 돌려준다
        account: expect.objectContaining({ id: s.uid }),
        status: 'ACTIVE',
        priceKrw: E2E_PRICE,
      }),
    ]);
    const inv = data<AdminInvoice[]>(
      await finance('get', `/api/billing/invoices?q=${s.uid}`).expect(200),
    );
    expect(inv).toEqual([
      expect.objectContaining({ id: s.invoiceId, status: 'PAID', amountKrw: E2E_PRICE }),
    ]);
    await ops('get', '/api/billing/invoices').expect(403);
    await ops('get', '/api/billing/subscriptions').expect(403);
    const detail = data<{
      billing: { subscription: { status: string }; invoices: AdminInvoice[] };
    }>(await finance('get', `/api/users/${s.uid}`).expect(200));
    expect(detail.billing.subscription.status).toBe('ACTIVE');
    expect(detail.billing.invoices[0].id).toBe(s.invoiceId);
  });

  it('환불: 운영 403, 재무가 사유 + 라이선스 끝내기 → REFUNDED·라이선스 끝남·구독 CANCELED, 다시 환불 409. 끝내지 않으면 돈만', async () => {
    const a = await subscribed('R');
    await refund(ops, a.invoiceId, { reason: '중복', endLicense: true }).expect(403);
    await refund(finance, a.invoiceId, { reason: '중복' }).expect(400); // endLicense 필수
    const done = data<AdminInvoice>(
      await refund(finance, a.invoiceId, { reason: '고객 요청', endLicense: true }).expect(200),
    );
    expect(done).toMatchObject({
      status: 'REFUNDED',
      refundReason: '고객 요청',
      refundedKrw: done.amountKrw,
    });
    const lic = await prisma.accountLicense.findMany({ where: { userId: a.id } });
    expect(lic.every((l) => l.revokedAt !== null)).toBe(true);
    expect((await prisma.subscription.findUniqueOrThrow({ where: { userId: a.id } })).status).toBe(
      'CANCELED',
    );
    await refund(finance, a.invoiceId, { reason: '또', endLicense: true }).expect(409);
    const audit = await prisma.adminAuditLog.findFirstOrThrow({
      where: { action: 'billing.refund', targetId: a.invoiceId },
    });
    expect(audit.summary).toMatchObject({
      amountKrw: E2E_PRICE,
      endLicense: true,
      reason: '고객 요청',
    });

    const b = await subscribed('K');
    await refund(finance, b.invoiceId, { reason: '보상', endLicense: false }).expect(200);
    expect((await prisma.subscription.findUniqueOrThrow({ where: { userId: b.id } })).status).toBe(
      'ACTIVE',
    );
    expect(await prisma.accountLicense.count({ where: { userId: b.id, revokedAt: null } })).toBe(1);
  });
});
