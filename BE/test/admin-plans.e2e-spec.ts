// 로컬 관리자 서버 e2e: 요금제(GET/PUT /api/plans)가 사용량 계산(planFor)의 한도·단가·출처를 바꾸는지,
// 운영자 계정 라이선스 켜기(POST /api/users/:id/license)의 연장·바꿈, 없는 판(TRIAL) 400. 요금제는 계정 단위다.
// 실행: npm run test:e2e   (MySQL 필요)
//
// [판 값을 바꾸는 테스트] 다른 e2e 파일이 같은 DB에서 동시에 돈다. 다른 테스트가 만드는 작업실은 대부분 무료(FREE)라
// 기업용(ENTERPRISE) 행만 바꾸고, 끝나면 원래 값으로 되돌린다.
import { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types';
import { PrismaService } from '../src/core/infra/prisma/prisma.service';
import { addPeriod } from '../src/domains/redeem-codes/license.rules';
import { UsageService } from '../src/domains/usage/usage.service';
import { adminLock, as, createAdmin, LOCK_WAIT_MS, login, TestAdmin } from './admin-login';

const run = String(Date.now()).slice(-12);
const pid = (tag: string) => `01PLN${tag}${run}`.padEnd(26, '0');

type Lic = {
  current: { edition: string; active: boolean; endsAt: string } | null;
  history: {
    edition: string;
    source: string;
    status: string;
    note: string | null;
    code: string | null;
  }[];
  endsAt: string;
  extended: boolean;
};
type Plans = {
  defaults: { freeWeeklyCreditKrw: number };
  plans: {
    edition: string;
    updatedBy: string | null;
  }[];
};

describe('로컬 관리자 서버: 요금제·라이선스 켜기 (e2e)', () => {
  let app: NestExpressApplication;
  let http: App;
  let prisma: PrismaService;
  let usage: UsageService;
  let userId: bigint; // 요금제를 가진 계정
  const uid = pid('U');

  let unlock: () => Promise<void>;
  let api: ReturnType<typeof as>;
  let owner: TestAdmin;
  const data = <T>(res: request.Response) => (res.body as { data: T }).data;

  beforeAll(async () => {
    unlock = await adminLock();
    const { AdminModule, setupAdminApp } = await import('../src/admin/admin.module');
    const moduleRef = await Test.createTestingModule({ imports: [AdminModule] }).compile();
    app = moduleRef.createNestApplication<NestExpressApplication>();
    setupAdminApp(app);
    await app.init();
    http = app.getHttpServer();
    prisma = app.get(PrismaService);
    usage = app.get(UsageService);
    owner = await createAdmin(prisma, 'OWNER', { tag: 'plans' });
    api = as(http, await login(http, prisma, owner));
    // DB에 바로 만든 계정이라 라이선스가 없다 (= 무료)
    const user = await prisma.user.create({
      data: {
        publicId: uid,
        email: `plans.${run}@example.com`,
        name: '요금제',
        emailVerifiedAt: new Date(),
      },
    });
    userId = user.id;
  }, LOCK_WAIT_MS);

  afterAll(async () => {
    await app?.close();
    await unlock?.();
  });

  it('로그인하지 않으면 401', async () => {
    await request(http).get('/api/plans').expect(401);
    await request(http)
      .post(`/api/users/${uid}/license`)
      .set('x-requested-with', 'scenarie-admin')
      .send({})
      .expect(401);
  });

  it('라이선스 켜기: 같은 판은 끝에 이어 붙이고, 다른 판은 지금부터. 기록에 source admin + 메모, 체험판은 400', async () => {
    const first = data<Lic>(
      await api('post', `/api/users/${uid}/license`)
        .send({ edition: 'PRO', period: { value: 12, unit: 'month' }, note: '계약 A-1' })
        .expect(200),
    );
    expect(first.current).toMatchObject({ edition: 'PRO', active: true });
    expect(first.extended).toBe(false);
    const ext = data<Lic>(
      await api('post', `/api/users/${uid}/license`)
        .send({ edition: 'PRO', period: { value: 1, unit: 'month' } })
        .expect(200),
    );
    expect(ext.extended).toBe(true);
    expect(ext.endsAt).toBe(
      addPeriod(new Date(first.endsAt), { value: 1, unit: 'month' }).toISOString(),
    );
    const ent = data<Lic>(
      await api('post', `/api/users/${uid}/license`)
        .send({ edition: 'ENTERPRISE', period: { value: 30, unit: 'day' }, note: '기업 계약' })
        .expect(200),
    );
    expect(ent.current).toMatchObject({ edition: 'ENTERPRISE', active: true });
    expect(ent.history.map((h) => `${h.edition}:${h.source}:${h.status}`)).toEqual([
      'ENTERPRISE:admin:active',
      'PRO:admin:ended',
      'PRO:admin:ended',
    ]);
    expect(ent.history[0]).toMatchObject({ note: '기업 계약', code: null });

    // 체험판(TRIAL)은 없는 판
    const trial = await api('post', `/api/users/${uid}/license`)
      .send({ edition: 'TRIAL', period: { value: 14, unit: 'day' } })
      .expect(400);
    expect((trial.body as { error: { code: string } }).error.code).toBe('VALIDATION_FAILED');
    await api('post', `/api/users/${pid('X')}/license`)
      .send({ edition: 'PRO', period: { value: 1, unit: 'month' } })
      .expect(404);
  });

  it('요금제: 판마다 장당 단가는 없다 — 계정 계약 단가가 있으면 그것, 없으면 서버 기본값(모델 단가가 그 위에 먼저 온다)', async () => {
    // 위 테스트로 이 계정은 지금 기업용
    const list = data<Plans>(await api('get', '/api/plans').expect(200));
    expect(list.plans.map((p) => p.edition)).toEqual(['FREE', 'PRO', 'MAX', 'ENTERPRISE']);
    expect(list.plans[0]).not.toHaveProperty('unitPriceKrw');
    // 판 단가를 정하던 PUT /api/plans는 없다
    await api('put', '/api/plans').send({ edition: 'ENTERPRISE', unitPriceKrw: 12.5 }).expect(404);

    const acc = await prisma.user.findUniqueOrThrow({ where: { id: userId } });
    expect(await usage.planFor(prisma, userId, acc)).toMatchObject({
      edition: 'ENTERPRISE',
      unitPriceSource: 'DEFAULT',
    });
    // 계정 계약 단가(관리자 PATCH /api/users/:id/usage)를 정하면 그것
    await api('patch', `/api/users/${uid}/usage`).send({ unitPriceKrw: 5 }).expect(200);
    expect(await usage.accountPlan(prisma, userId)).toMatchObject({
      unitPriceKrw: 5,
      unitPriceSource: 'ACCOUNT',
    });
    const detail = data<{ usage: { unitPriceSource: string; unitPriceSourceLabel: string } }>(
      await api('get', `/api/users/${uid}`).expect(200),
    );
    expect(detail.usage).toMatchObject({
      unitPriceSource: 'ACCOUNT',
      unitPriceSourceLabel: '계정 설정',
    });
    await api('patch', `/api/users/${uid}/usage`).send({ unitPriceKrw: null }).expect(200);
  });

  it('없는 판(TRIAL) 제품 키는 만들 수 없다 (400)', async () => {
    const res = await api('post', '/api/codes')
      .send({
        kind: 'key',
        edition: 'TRIAL',
        period: { value: 14, unit: 'day' },
        note: '[테스트] 체험판',
      })
      .expect(400);
    expect((res.body as { error: { code: string } }).error.code).toBe('VALIDATION_FAILED');
  });

  it('판별 만들기 한도: 저장·보기·검사(400)·감사 기록. 다른 테스트가 보는 FREE·PRO는 건드리지 않으려고 기업용으로 본다', async () => {
    const put = (body: object) => api('put', '/api/plans/limits').send(body);
    const saved = data<{
      edition: string;
      maxWorkspaces: number | null;
      maxProjectsPerWorkspace: number | null;
    }>(
      await put({ edition: 'ENTERPRISE', maxWorkspaces: 7, maxProjectsPerWorkspace: 40 }).expect(
        200,
      ),
    );
    expect(saved).toMatchObject({
      edition: 'ENTERPRISE',
      maxWorkspaces: 7,
      maxProjectsPerWorkspace: 40,
    });
    const list = data<{
      plans: {
        edition: string;
        maxWorkspaces: number | null;
        maxProjectsPerWorkspace: number | null;
      }[];
    }>(await api('get', '/api/plans').expect(200));
    expect(list.plans.find((p) => p.edition === 'ENTERPRISE')).toMatchObject({
      maxWorkspaces: 7,
      maxProjectsPerWorkspace: 40,
    });
    // 0은 받지 않는다 (제한 없음은 null)
    const zero = await put({
      edition: 'ENTERPRISE',
      maxWorkspaces: 0,
      maxProjectsPerWorkspace: null,
    }).expect(400);
    expect((zero.body as { error: { code: string } }).error.code).toBe('VALIDATION_FAILED');
    expect(
      await prisma.adminAuditLog.count({
        where: { action: 'plan.limits', targetId: 'ENTERPRISE' },
      }),
    ).toBeGreaterThan(0);
    // 되돌린다 (null = 제한 없음)
    await put({ edition: 'ENTERPRISE', maxWorkspaces: null, maxProjectsPerWorkspace: null }).expect(
      200,
    );
  });
});
