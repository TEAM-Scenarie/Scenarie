// BillingService의 경합 두 가지를 DB 없이 본다: 결제 결과를 기다리는 사이 기업용이 켜진 경우(settle), 환불 웹훅이 먼저 반영된 관리자 환불.
import { ConfigService } from '@nestjs/config';
import { Env } from '../../core/config/env.validation';
import { PaymentProvider } from '../../core/infra/payments/payment-provider';
import { PrismaService } from '../../core/infra/prisma/prisma.service';
import { PlanService } from '../plans/plan.service';
import { RedeemCodeService } from '../redeem-codes/redeem-code.service';
import { BillingNoticeService } from './billing-notice.service';
import { BillingService } from './billing.service';

const now = new Date('2026-11-14T00:00:00Z');
const enterprise = {
  edition: 'ENTERPRISE',
  startsAt: new Date('2026-11-01T00:00:00Z'),
  endsAt: new Date('2027-11-01T00:00:00Z'),
  revokedAt: null,
};
const sub = {
  id: 7n,
  userId: 3n,
  publicId: 'sub',
  status: 'INCOMPLETE',
  canceledAt: null,
  cancelAtPeriodEnd: false,
};

function build(tx: Record<string, unknown>, invoiceStatus: string) {
  const prisma = {
    invoice: {
      findUnique: () =>
        Promise.resolve({
          id: 1n,
          publicId: 'inv',
          userId: 3n,
          status: 'PAID',
          paymentKey: 'pk',
          amountKrw: 9900,
        }),
      findUniqueOrThrow: () => Promise.resolve({ userId: 3n, status: invoiceStatus, user: {} }),
    },
    $transaction: (fn: (t: unknown) => Promise<unknown>) =>
      fn({ $queryRaw: () => Promise.resolve([]), ...tx }),
  };
  const codes = { grantSubscriptionLicense: jest.fn() };
  const notices = { emit: jest.fn() };
  const pay = { cancel: jest.fn(() => Promise.resolve()) };
  const config = { get: () => 'secret' };
  const svc = new BillingService(
    prisma as unknown as PrismaService,
    {} as PlanService,
    codes as unknown as RedeemCodeService,
    notices as unknown as BillingNoticeService,
    pay as unknown as PaymentProvider,
    config as unknown as ConfigService<Env, true>,
  );
  return { svc, codes, pay };
}

it('결제 결과를 기다리는 사이 기업용이 켜졌으면 늦은 결제는 PRO를 주지 않고 구독을 끝낸다 (기업용 그대로)', async () => {
  const invoiceUpdate = jest.fn();
  const subUpdate = jest.fn();
  const licenseUpdateMany = jest.fn();
  const tx = {
    subscription: { findUnique: () => Promise.resolve(sub), update: subUpdate },
    invoice: {
      findUniqueOrThrow: () =>
        Promise.resolve({ id: 1n, publicId: 'inv', status: 'PENDING', amountKrw: 9900 }),
      update: invoiceUpdate,
    },
    accountLicense: {
      findMany: () => Promise.resolve([enterprise]),
      updateMany: licenseUpdateMany,
    },
  };
  const { svc, codes } = build(tx, 'PENDING');
  const settle = (svc as unknown as { settle: (...a: unknown[]) => Promise<boolean> }).settle.bind(
    svc,
  );
  const outcome = { kind: 'paid', paymentKey: 'pk', approvedAt: now, receiptUrl: null };
  await expect(settle(1n, outcome, { manual: false }, now)).resolves.toBe(true);
  expect(invoiceUpdate).toHaveBeenCalledWith(
    expect.objectContaining({ data: expect.objectContaining({ status: 'PAID' }) as object }),
  );
  expect(codes.grantSubscriptionLicense).not.toHaveBeenCalled();
  expect(licenseUpdateMany).not.toHaveBeenCalled(); // 기업용 endsAt 그대로
  expect(subUpdate).toHaveBeenCalledWith({
    where: { id: 7n },
    data: expect.objectContaining({ status: 'CANCELED', canceledAt: now }) as object,
  });
});

it('환불 웹훅이 먼저 REFUNDED로 바꿨어도 endLicense면 라이선스·구독을 끝낸다', async () => {
  const licenseUpdateMany = jest.fn();
  const subUpdate = jest.fn();
  const tx = {
    subscription: {
      findUnique: () => Promise.resolve({ ...sub, status: 'ACTIVE' }),
      update: subUpdate,
    },
    invoice: { updateMany: () => Promise.resolve({ count: 0 }) }, // 웹훅이 이겼다
    accountLicense: { updateMany: licenseUpdateMany },
  };
  const { svc } = build(tx, 'REFUNDED');
  await svc.adminRefund('inv', '사유', true, now).catch(() => undefined); // 마지막 화면용 변환은 이 시험의 관심 밖
  expect(licenseUpdateMany).toHaveBeenCalledWith({
    where: { userId: 3n, source: 'SUBSCRIPTION', revokedAt: null, endsAt: { gt: now } },
    data: { revokedAt: now },
  });
  expect(subUpdate).toHaveBeenCalledWith(
    expect.objectContaining({ data: expect.objectContaining({ status: 'CANCELED' }) as object }),
  );
});

it('환불의 endLicense는 구독(SUBSCRIPTION) 행만 끝낸다: 운영자가 켠 기업용(ADMIN) 계약은 그대로', async () => {
  // DB 없이 updateMany 조건을 실제 행 목록에 적용해 본다
  const rows = [
    { ...enterprise, source: 'ADMIN' },
    { ...enterprise, edition: 'PRO', source: 'SUBSCRIPTION' },
  ];
  const tx = {
    subscription: {
      findUnique: () => Promise.resolve({ ...sub, status: 'ACTIVE' }),
      update: jest.fn(),
    },
    invoice: { updateMany: () => Promise.resolve({ count: 1 }) },
    accountLicense: {
      updateMany: ({ where, data }: { where: { source: string }; data: { revokedAt: Date } }) => {
        for (const r of rows) if (r.source === where.source) Object.assign(r, data);
        return Promise.resolve({ count: 1 });
      },
    },
  };
  const { svc } = build(tx, 'REFUNDED');
  await svc.adminRefund('inv', '사유', true, now).catch(() => undefined);
  expect(rows[0].revokedAt).toBeNull(); // 기업용 계약 그대로
  expect(rows[1].revokedAt).toEqual(now);
});

describe('webhook: 갓 만든 청구서의 NOT_FOUND는 닫지 않는다 (결제가 아직 진행 중일 수 있다)', () => {
  const run = async (ageMs: number) => {
    const invoiceUpdate = jest.fn();
    const pending = { id: 1n, publicId: 'inv', status: 'PENDING', amountKrw: 9900 };
    const tx = {
      subscription: { findUnique: () => Promise.resolve(sub), update: jest.fn() },
      invoice: { findUniqueOrThrow: () => Promise.resolve(pending), update: invoiceUpdate },
      accountLicense: { findMany: () => Promise.resolve([]), updateMany: jest.fn() },
    };
    const { svc, pay } = build(tx, 'PENDING');
    const prisma = (svc as unknown as { prisma: { invoice: { findUnique: unknown } } }).prisma;
    prisma.invoice.findUnique = () =>
      Promise.resolve({ ...pending, userId: 3n, createdAt: new Date(Date.now() - ageMs) });
    (pay as unknown as { getPayment: unknown }).getPayment = () =>
      Promise.resolve({ status: 'NOT_FOUND', paymentKey: null, canceledKrw: 0 });
    await svc.webhook({ data: { orderId: 'inv' } });
    return invoiceUpdate;
  };
  it('1분 된 청구서는 PENDING 그대로', async () => {
    expect(await run(60_000)).not.toHaveBeenCalled();
  });
  it('10분 넘은 청구서는 CANCELED', async () => {
    expect(await run(11 * 60_000)).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: 'CANCELED' }) as object }),
    );
  });
});

describe('resume: 해지 취소는 기간이 끝나기 전에만', () => {
  // 점검이 아직 CANCELED로 정리하지 못한 '기간 끝난 해지 예약'을 되돌리면 지난 가격·카드로 갱신 결제가 나간다
  const run = async (periodEnd: Date) => {
    const subUpdate = jest.fn();
    const tx = {
      subscription: {
        findUnique: () =>
          Promise.resolve({
            ...sub,
            status: 'ACTIVE',
            cancelAtPeriodEnd: true,
            currentPeriodEnd: periodEnd,
          }),
        update: subUpdate,
      },
    };
    const { svc } = build(tx, 'PAID');
    const err = await svc.resume(3n, now).then(
      () => null,
      (e: { code?: string; response?: { code?: string } }) => e,
    );
    return { subUpdate, err };
  };
  it('기간 끝 직전(1ms 전)이면 되돌린다', async () => {
    const { subUpdate } = await run(new Date(now.getTime() + 1));
    expect(subUpdate).toHaveBeenCalledWith({
      where: { id: 7n },
      data: { cancelAtPeriodEnd: false },
    });
  });
  it.each([
    ['기간 끝과 같은 시각', 0],
    ['기간이 지난 뒤', -86_400_000],
  ])('%s이면 거절하고 바꾸지 않는다', async (_label, offset) => {
    const { subUpdate, err } = await run(new Date(now.getTime() + offset));
    expect(err).not.toBeNull();
    expect(JSON.stringify(err)).toContain('INVALID_SUBSCRIPTION_STATE');
    expect(subUpdate).not.toHaveBeenCalled();
  });
});
