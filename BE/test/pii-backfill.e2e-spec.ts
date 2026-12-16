// 시작할 때 개인정보 칸 암호화 (core/infra/pii-backfill.ts): 암호화되지 않은 값만 암호화하고, 몇 번 돌아도 같다.
// 실행: npm run test:e2e   (MySQL 필요)
import { PrismaClient } from '../src/generated/prisma/client';
import { prismaAdapter } from '../src/core/infra/prisma/prisma.service';
import { isSealed, openPii, piiIndex } from '../src/core/common/utils/pii';
import { PiiBackfill } from '../src/core/infra/pii-backfill';
import { PrismaService } from '../src/core/infra/prisma/prisma.service';

const run = Date.now();

describe('개인정보 칸 암호화 (e2e)', () => {
  const prisma = new PrismaClient({ adapter: prismaAdapter() });
  afterAll(() => prisma.$disconnect());

  it('원문 전화번호·탈퇴자 기록을 암호화하고, 두 번째 실행은 아무것도 바꾸지 않는다', async () => {
    const user = await prisma.user.create({
      data: {
        publicId: `01PII${run}`.padEnd(26, '0').slice(0, 26),
        email: `pii.${run}@example.com`,
        name: '원문',
        phone: '010-9876-5432',
      },
    });
    const recId = `01PIW${run}`.padEnd(26, '0').slice(0, 26);
    await prisma.withdrawnBillingRecord.create({
      data: {
        userPublicId: recId,
        email: `gone.${run}@example.com`,
        emailIndex: '',
        name: '탈퇴원문',
        invoiceIds: [],
        withdrawnAt: new Date(),
      },
    });

    const job = new PiiBackfill(prisma as unknown as PrismaService);
    expect(await job.run()).toBeGreaterThanOrEqual(2);

    const u = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(isSealed(u.phone!)).toBe(true);
    expect(openPii(u.phone)).toBe('010-9876-5432');
    const r = await prisma.withdrawnBillingRecord.findFirstOrThrow({
      where: { userPublicId: recId },
    });
    expect(openPii(r.email)).toBe(`gone.${run}@example.com`);
    expect(openPii(r.name)).toBe('탈퇴원문');
    expect(r.emailIndex).toBe(piiIndex(`gone.${run}@example.com`));

    // 이미 암호화된 행은 건너뛴다
    const before = u.phone;
    await job.run();
    expect((await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).phone).toBe(before);
  });
});
