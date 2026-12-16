// RedeemCodeService의 라이선스 길을 DB 없이 본다: 높은 판을 쓰는 계정에 낮은 판 제품 키 거절.
// (실제 DB로 같은 흐름은 test/workspace-licenses.e2e-spec.ts)
import { AppException } from '../../core/errors';
import { PrismaService } from '../../core/infra/prisma/prisma.service';
import { AccessService } from '../workspaces/access.service';
import { RedeemCodeService } from './redeem-code.service';

function service(prisma: unknown) {
  return new RedeemCodeService(prisma as PrismaService, {} as AccessService);
}

it('기업용을 쓰는 계정은 PRO 제품 키를 등록할 수 없다 (409 LICENSE_ACTIVE, 기업용 그대로, 트랜잭션째 취소)', async () => {
  const proKey = {
    id: 2n,
    code: 'B'.repeat(25),
    kind: 'KEY',
    edition: 'PRO',
    periodValue: 1,
    periodUnit: 'MONTH',
    benefits: [],
    disabledAt: null,
    expiresAt: null,
    maxUses: 10,
    usedCount: 0,
  };
  const enterprise = {
    edition: 'ENTERPRISE',
    source: 'ADMIN',
    startsAt: new Date('2026-11-01T00:00:00Z'),
    endsAt: new Date('2027-11-01T00:00:00Z'),
    revokedAt: null,
  };
  const updateMany = jest.fn();
  const create = jest.fn();
  const tx = {
    $queryRaw: () => Promise.resolve([]),
    $executeRaw: () => Promise.resolve(1),
    codeRedemption: {
      findUnique: () => Promise.resolve(null),
      create: () => Promise.resolve({ id: 9n }),
    },
    accountLicense: { findMany: () => Promise.resolve([enterprise]), updateMany, create },
  };
  const prisma = {
    redeemCode: { findUnique: () => Promise.resolve(proKey) },
    // 안에서 던지면 실제 DB는 사용 횟수·등록 기록까지 되돌린다 (grantLicense 주석)
    $transaction: (fn: (t: unknown) => Promise<unknown>) => fn(tx),
  };
  const err = await service(prisma)
    .redeem(1n, { kind: 'key', code: proKey.code }, new Date('2026-11-14T00:00:00Z'))
    .catch((e: unknown) => e);
  expect(err).toBeInstanceOf(AppException);
  expect((err as AppException).getStatus()).toBe(409);
  expect((err as AppException).getResponse()).toMatchObject({ code: 'LICENSE_ACTIVE' });
  expect(updateMany).not.toHaveBeenCalled(); // 기업용 endsAt 그대로
  expect(create).not.toHaveBeenCalled();
});

describe('adminRevokeLicense', () => {
  it('라이선스를 끝내며 자동결제 구독도 끝낸다 (다음 갱신이 카드를 결제하고 PRO를 되돌리지 않게), 계정 행부터 잠근다', async () => {
    const now = new Date('2026-11-14T00:00:00Z');
    const order: string[] = [];
    const subs = [{ userId: 3n, status: 'ACTIVE', billingKeyEnc: 'enc' as string | null }];
    const tx = {
      $queryRaw: (q: TemplateStringsArray) => {
        order.push(q[0].includes('users') ? 'users' : 'subscriptions');
        return Promise.resolve([]);
      },
      accountLicense: {
        updateMany: jest.fn(() => (order.push('licenses'), Promise.resolve({ count: 1 }))),
      },
      subscription: {
        updateMany: ({ where, data }: { where: { status: { in: string[] } }; data: object }) => {
          for (const s of subs) if (where.status.in.includes(s.status)) Object.assign(s, data);
          return Promise.resolve({ count: 1 });
        },
      },
    };
    const prisma = {
      $transaction: (fn: (t: unknown) => Promise<unknown>) => fn(tx),
      accountLicense: { findMany: () => Promise.resolve([]) },
    };
    await service(prisma).adminRevokeLicense(3n, now);
    expect(order).toEqual(['users', 'subscriptions', 'licenses']);
    expect(subs[0]).toMatchObject({ status: 'CANCELED', billingKeyEnc: null });
  });
});
