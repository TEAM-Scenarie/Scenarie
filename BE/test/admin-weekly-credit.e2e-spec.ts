// 로컬 관리자 서버 e2e: FREE 주간 무료 크레딧을 관리자에서 정하기.
//   PUT /api/plans/weekly-credit (판 하나의 기본 제공 크레딧) · PUT /api/users/:id/weekly-credit (계정 하나) — 재무·소유자만, 감사 기록
//   고르는 순서: 계정 값 → 지금 판 값 → (FREE만) 서버 기본값(.env FREE_WEEKLY_CREDIT_KRW) (usage.service.ts weeklyLimit)
// [FREE 판 값을 0으로만 바꾸는 이유]  FREE 판 값은 DB 한 행이라 같은 시각에 도는 다른 e2e 파일에도 바로 쓰인다.
//   e2e는 서버 기본값이 0(주지 않음, e2e-env.ts)이라 판 값을 0으로 두면 다른 파일의 사용량 기대값이 그대로다.
//   판 값이 0이 아닐 때 그 값이 쓰이는지는 순서 함수(plan.rules.ts resolveSetting) 단위 테스트가 본다.
// 실행: npm run test:e2e
import { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import type { App } from 'supertest/types';
import { weekStart } from '../src/domains/credits/weekly-credit.rules';
import { PrismaService } from '../src/core/infra/prisma/prisma.service';
import { adminLock, as, createAdmin, LOCK_WAIT_MS, login } from './admin-login';

const run = String(Date.now()).slice(-12);
const pid = (tag: string) => `01AWC${tag}${run}`.padEnd(26, '0');

type CreditView = {
  weekly: { limitKrw: number; remainingKrw: number } | null;
  weeklyOverrideKrw: number | null;
};

describe('로컬 관리자 서버: 주간 무료 크레딧 (e2e)', () => {
  let app: NestExpressApplication;
  let http: App;
  let prisma: PrismaService;
  let unlock: () => Promise<void>;
  let finance: ReturnType<typeof as>;
  let ops: ReturnType<typeof as>;
  const data = <T>(res: { body: unknown }) => (res.body as { data: T }).data;

  beforeAll(async () => {
    unlock = await adminLock();
    const { AdminModule, setupAdminApp } = await import('../src/admin/admin.module');
    const moduleRef = await Test.createTestingModule({ imports: [AdminModule] }).compile();
    app = moduleRef.createNestApplication<NestExpressApplication>();
    setupAdminApp(app);
    await app.init();
    http = app.getHttpServer();
    prisma = app.get(PrismaService);
    finance = as(
      http,
      await login(http, prisma, await createAdmin(prisma, 'FINANCE', { tag: 'wc-fin' })),
    );
    ops = as(http, await login(http, prisma, await createAdmin(prisma, 'OPS', { tag: 'wc-ops' })));
  }, LOCK_WAIT_MS);

  afterAll(async () => {
    // FREE 판 값은 늘 비워 두고 끝낸다 (서버 기본값을 따르게)
    await prisma?.planEntitlement.updateMany({
      where: { edition: 'FREE' },
      data: { weeklyCreditKrw: null },
    });
    await app?.close();
    await unlock?.();
  });

  it('계정 값: 재무만 정하고(운영 403), 이번 주 쓴 금액보다 낮추면 남은 금액은 0, null이면 판 값으로', async () => {
    const u = await prisma.user.create({
      data: {
        publicId: pid('acc'),
        email: `admin-weekly.acc.${run}@example.com`,
        name: '주간 계정',
        emailVerifiedAt: new Date(),
      },
    });
    await ops('put', `/api/users/${u.publicId}/weekly-credit`)
      .send({ weeklyCreditKrw: 700 })
      .expect(403);
    await finance('put', `/api/users/${u.publicId}/weekly-credit`)
      .send({ weeklyCreditKrw: -1 })
      .expect(400);

    const set = data<CreditView>(
      await finance('put', `/api/users/${u.publicId}/weekly-credit`)
        .send({ weeklyCreditKrw: 700 })
        .expect(200),
    );
    // 라이선스가 없는 계정 = FREE. 서버 기본값(0)이 아니라 계정 값을 쓴다
    expect(set).toMatchObject({
      weeklyOverrideKrw: 700,
      weekly: { limitKrw: 700, remainingKrw: 700 },
    });
    const audit = await prisma.adminAuditLog.findFirstOrThrow({
      where: { action: 'account.weekly_credit', targetId: u.publicId },
      orderBy: { id: 'desc' },
    });
    expect(audit.summary).toMatchObject({ weeklyCreditKrw: 700 });

    // 이번 주에 이미 900원을 썼으면: 쓴 기록은 그대로, 남은 금액은 0에서 멈춘다 (음수 아님)
    await prisma.user.update({
      where: { id: u.id },
      data: { weeklyCreditStart: weekStart(new Date()), weeklyCreditUsed: 900 },
    });
    const view = data<CreditView>(
      await finance('get', `/api/users/${u.publicId}/credits`).expect(200),
    );
    expect(view.weekly).toMatchObject({ limitKrw: 700, remainingKrw: 0 });

    // null = FREE 판 값 → (판 값도 비었으면) 서버 기본값 0 → 주간 크레딧 없음
    const cleared = data<CreditView>(
      await finance('put', `/api/users/${u.publicId}/weekly-credit`)
        .send({ weeklyCreditKrw: null })
        .expect(200),
    );
    expect(cleared).toMatchObject({ weeklyOverrideKrw: null, weekly: null });
  });

  it('FREE 판 값: 재무만 정하고(운영 403), 요금제 목록에 보이고, 감사 기록 plan.weekly_credit', async () => {
    await ops('put', '/api/plans/weekly-credit')
      .send({ edition: 'FREE', weeklyCreditKrw: 0 })
      .expect(403);
    await finance('put', '/api/plans/weekly-credit')
      .send({ edition: 'FREE', weeklyCreditKrw: 1.5 })
      .expect(400);
    const saved = data<{ edition: string; weeklyCreditKrw: number | null }>(
      await finance('put', '/api/plans/weekly-credit')
        .send({ edition: 'FREE', weeklyCreditKrw: 0 })
        .expect(200),
    );
    expect(saved).toMatchObject({ edition: 'FREE', weeklyCreditKrw: 0 });
    const list = data<{ plans: { edition: string; weeklyCreditKrw: number | null }[] }>(
      await ops('get', '/api/plans').expect(200),
    );
    expect(list.plans.find((p) => p.edition === 'FREE')?.weeklyCreditKrw).toBe(0);
    expect(list.plans.find((p) => p.edition === 'PRO')?.weeklyCreditKrw).toBeNull();
    // 판 이름이 틀리면 400
    await finance('put', '/api/plans/weekly-credit')
      .send({ edition: 'GOLD', weeklyCreditKrw: 0 })
      .expect(400);
    const audit = await prisma.adminAuditLog.findFirstOrThrow({
      where: { action: 'plan.weekly_credit' },
      orderBy: { id: 'desc' },
    });
    expect(audit).toMatchObject({
      targetId: 'FREE',
      summary: { weeklyCreditKrw: 0 },
    });
    await finance('put', '/api/plans/weekly-credit')
      .send({ edition: 'FREE', weeklyCreditKrw: null })
      .expect(200);
  });
});
