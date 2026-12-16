// 보관 기간이 지난 기록 정리 (core/infra/record-retention.sweeper.ts): 기간이 지난 행만 지우고 나머지는 남긴다.
// 실행: npm run test:e2e   (MySQL 필요)
import { PrismaClient } from '../src/generated/prisma/client';
import { prismaAdapter } from '../src/core/infra/prisma/prisma.service';
import { PrismaService } from '../src/core/infra/prisma/prisma.service';
import {
  ERROR_REPORT_KEEP_DAYS,
  pruneExpiredRecords,
  WITHDRAWN_RECORD_KEEP_YEARS,
} from '../src/core/infra/record-retention.sweeper';

const DAY = 86_400_000;
const run = Date.now();

describe('보관 기간이 지난 기록 정리 (e2e)', () => {
  const prisma = new PrismaClient({ adapter: prismaAdapter() });
  afterAll(() => prisma.$disconnect());

  it('오류 기록은 마지막으로 난 지 1년, 탈퇴 거래 상대는 5년이 지나면 지운다', async () => {
    const now = new Date();
    const ago = (days: number) => new Date(now.getTime() - days * DAY);
    const fp = (s: string) => `${run}-${s}`.padEnd(64, '0').slice(0, 64);
    await prisma.errorReport.createMany({
      data: [
        {
          fingerprint: fp('old'),
          source: 'web',
          message: 'old',
          lastAt: ago(ERROR_REPORT_KEEP_DAYS + 1),
        },
        {
          fingerprint: fp('new'),
          source: 'web',
          message: 'new',
          lastAt: ago(ERROR_REPORT_KEEP_DAYS - 1),
        },
      ],
    });
    const rec = (id: string, days: number) => ({
      userPublicId: id,
      email: `${id}@example.com`,
      emailIndex: '',
      name: 'x',
      invoiceIds: [],
      withdrawnAt: ago(days),
    });
    const oldId = `01RET${String(run).slice(-12)}OLD000000`.slice(0, 26);
    const newId = `01RET${String(run).slice(-12)}NEW000000`.slice(0, 26);
    await prisma.withdrawnBillingRecord.createMany({
      data: [
        // 366일×5+1은 어느 날짜에서도 5년이 지났다
        rec(oldId, WITHDRAWN_RECORD_KEEP_YEARS * 366 + 1),
        // 365일×5+1(1826일)은 2월 29일이 낀 기간이면 아직 5년 안이다: 일수로 세던 버그면 지워진다
        rec(newId, WITHDRAWN_RECORD_KEEP_YEARS * 365 + 1),
      ],
    });

    const n = await pruneExpiredRecords(prisma as unknown as PrismaService, now);
    expect(n.errors).toBeGreaterThanOrEqual(1);
    expect(n.withdrawn).toBeGreaterThanOrEqual(1);
    expect(await prisma.errorReport.findUnique({ where: { fingerprint: fp('old') } })).toBeNull();
    expect(
      await prisma.errorReport.findUnique({ where: { fingerprint: fp('new') } }),
    ).not.toBeNull();
    expect(await prisma.withdrawnBillingRecord.count({ where: { userPublicId: oldId } })).toBe(0);
    expect(await prisma.withdrawnBillingRecord.count({ where: { userPublicId: newId } })).toBe(1);
  });
});
