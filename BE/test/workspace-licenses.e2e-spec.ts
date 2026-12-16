// 계정 라이선스 e2e 테스트: 요금제는 계정(사람) 단위. 처음 작업실을 만들면 가입 크레딧(계정마다 한 번, 체험판은 없다), 제품 키 등록 → 내 계정 라이선스
// (판 + 기간). 같은 판 연장, 다른 판 바꿈, 낮은 판 키 거절(409), 끝내기, 작업실 멤버는 대표의 판을 본다. 무료 계정 만들기 한도(작업실 1·프로젝트 2).
// 운영자 켜기·요금제는 admin-plans.e2e-spec.ts. 실제 앱·DB로 실행한다. 실행: npm run test:e2e   (MySQL 필요)
import { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { CodeEdition, PeriodUnit } from '../src/generated/prisma/client';
import request from 'supertest';
import type { App } from 'supertest/types';
import { PrismaService } from '../src/core/infra/prisma/prisma.service';
import { AuthService } from '../src/domains/auth/auth.service';
import { addPeriod } from '../src/domains/redeem-codes/license.rules';
import { RedeemCodeService } from '../src/domains/redeem-codes/redeem-code.service';
import { generateKey } from '../src/domains/redeem-codes/redeem-code.rules';

// 판별 만들기 한도 검사를 이 파일에서는 켠다 (e2e 기본은 꺼 둔다, e2e-env.ts). FREE 한도 1·2는 마이그레이션이 넣은 값. 앱은 beforeAll에서 읽으므로 그 전에 넣는다
process.env.PLAN_CREATE_LIMITS = 'on';
process.env.FREE_CREDIT_ONLY = 'true';

const run = Date.now();
let seq = 0;
const publicId = () => `01LIC${String(run).slice(-12)}${String(++seq).padStart(9, '0')}`;

type License = {
  current: { edition: string; startsAt: string; endsAt: string; active: boolean } | null;
  history: { edition: string; source: string; status: string; endsAt: string }[] | null;
};
type WsLicense = {
  current: License['current'];
  owner: { userId: string; name: string };
  mine: boolean;
};
type Redeemed = {
  kind: string;
  edition: string;
  period: { value: number; unit: string };
  benefits: unknown[];
  license: { edition: string; endsAt: string };
};
type Person = { id: bigint; publicId: string; token: string };

describe('계정 라이선스 (e2e)', () => {
  let app: NestExpressApplication;
  let http: App;
  let prisma: PrismaService;
  let codes: RedeemCodeService;
  let auth: AuthService;

  const api = (p: Person) => ({
    get: (path: string) =>
      request(http).get(`/api/v1${path}`).set('Authorization', `Bearer ${p.token}`),
    post: (path: string, body?: object) =>
      request(http).post(`/api/v1${path}`).set('Authorization', `Bearer ${p.token}`).send(body),
  });
  const data = <T>(res: request.Response) => (res.body as { data: T }).data;
  const errorCode = (res: request.Response) => (res.body as { error: { code: string } }).error.code;

  /** 새 계정 하나 (요금제는 계정 단위라 테스트마다 따로 둬야 서로 섞이지 않는다) */
  async function person(name: string): Promise<Person> {
    const u = await prisma.user.create({
      data: {
        publicId: publicId(),
        email: `lic-${name}.${run}.${seq}@example.com`,
        name,
        emailVerifiedAt: new Date(),
      },
    });
    return { id: u.id, publicId: u.publicId, token: (await auth.startSession(u, {})).accessToken };
  }
  /** 대표가 작업실 하나를 만들고 팀원(member)을 넣는다 */
  async function newWorkspace(owner: Person, name: string, member?: Person) {
    const ws = data<{ id: string }>(
      await api(owner).post('/workspaces', { name, businessType: 'STUDIO' }).expect(201),
    );
    const row = await prisma.workspace.findUniqueOrThrow({ where: { publicId: ws.id } });
    if (member) {
      await prisma.workspaceMember.create({
        data: { workspaceId: row.id, userId: member.id, role: 'MEMBER' },
      });
    }
    return { wid: ws.id, id: row.id };
  }
  /** 제품 키 하나 (1회용) */
  async function key(edition: CodeEdition, value: number, unit: PeriodUnit) {
    const code = generateKey();
    await prisma.redeemCode.create({
      data: {
        code,
        kind: 'KEY',
        edition,
        periodValue: value,
        periodUnit: unit,
        maxUses: 1,
        note: `[테스트] ${edition}`,
        benefits: [],
      },
    });
    return code;
  }
  const redeem = (who: Person, code: string) => api(who).post('/me/codes', { kind: 'key', code });
  const mine = async (who: Person) => data<License>(await api(who).get('/me/license').expect(200));

  beforeAll(async () => {
    const { AppModule } = await import('../src/app.module');
    const { setupApp } = await import('../src/app.setup');
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication<NestExpressApplication>();
    setupApp(app);
    await app.init();
    http = app.getHttpServer();
    prisma = app.get(PrismaService);
    // 시험 DB는 시작할 때 표를 모두 비운다(global-setup.ts) → 마이그레이션이 넣은 FREE 한도 1·2를 여기서 다시 넣는다
    const freeLimits = { maxWorkspaces: 1, maxProjectsPerWorkspace: 2 };
    await prisma.planEntitlement.upsert({
      where: { edition: 'FREE' },
      update: freeLimits,
      create: { edition: 'FREE', ...freeLimits },
    });
    codes = app.get(RedeemCodeService);
    auth = app.get(AuthService);
  });

  afterAll(async () => {
    await app?.close();
  });

  it('키 등록 → 내 계정 라이선스. 같은 판은 끝에 이어 붙이고, 다른 판은 지금부터 (이전 것은 지금 끝남, 기록은 남음)', async () => {
    const owner = await person('owner');
    const member = await person('member');
    const ws = await newWorkspace(owner, '빛솔 스튜디오', member);
    // 체험판은 없다: 처음 작업실을 만들어도 라이선스는 없다 (= 무료)
    expect((await mine(owner)).current).toBeNull();

    const before = new Date();
    const first = data<Redeemed>(await redeem(owner, await key('PRO', 12, 'MONTH')).expect(201));
    expect(first).toMatchObject({
      kind: 'key',
      edition: 'PRO',
      period: { value: 12, unit: 'month' },
      benefits: [],
      license: { edition: 'PRO' },
    });
    const firstEnd = new Date(first.license.endsAt);
    const expected = addPeriod(before, { value: 12, unit: 'month' });
    expect(Math.abs(firstEnd.getTime() - expected.getTime())).toBeLessThan(10_000);
    // 키는 혜택을 만들지 않는다
    expect(await prisma.benefitGrant.count({ where: { userId: owner.id } })).toBe(0);

    // 작업실 멤버는 대표의 판을 본다 (기록 없음). 대표 본인은 mine: true
    const seen = data<WsLicense>(
      await api(member).get(`/workspaces/${ws.wid}/license`).expect(200),
    );
    expect(seen).toMatchObject({
      current: { edition: 'PRO', active: true, endsAt: first.license.endsAt },
      owner: { userId: owner.publicId },
      mine: false,
    });
    expect(data<WsLicense>(await api(owner).get(`/workspaces/${ws.wid}/license`)).mine).toBe(true);
    // 팀원 자신의 계정에는 요금제가 없다
    expect((await mine(member)).current).toBeNull();
    expect((await mine(owner)).history).toHaveLength(1); // PRO

    // 같은 판(PRO 1개월) → 지금 끝에 이어 붙인다
    const ext = data<Redeemed>(await redeem(owner, await key('PRO', 1, 'MONTH')).expect(201));
    expect(ext.license.endsAt).toBe(addPeriod(firstEnd, { value: 1, unit: 'month' }).toISOString());
    expect((await mine(owner)).current?.endsAt).toBe(ext.license.endsAt);

    // 다른 판(기업용 14일) → 지금부터. 이전 PRO 두 행은 지금 끝난다
    const ent = data<Redeemed>(await redeem(owner, await key('ENTERPRISE', 14, 'DAY')).expect(201));
    const entEnd = new Date(ent.license.endsAt).getTime();
    expect(Math.abs(entEnd - (Date.now() + 14 * 86_400_000))).toBeLessThan(10_000);
    const after = await mine(owner);
    expect(after.current).toMatchObject({ edition: 'ENTERPRISE', active: true });
    expect(after.history?.map((h) => `${h.edition}:${h.source}:${h.status}`)).toEqual([
      'ENTERPRISE:key:active',
      'PRO:key:ended',
      'PRO:key:ended',
    ]);

    // 내 코드 목록에 판·기간·라이선스
    const codesMine = data<Redeemed[]>(await api(owner).get('/me/codes').expect(200));
    expect(codesMine[0]).toMatchObject({
      edition: 'ENTERPRISE',
      period: { value: 14, unit: 'day' },
      license: { edition: 'ENTERPRISE', endsAt: ent.license.endsAt },
    });

    // 기업용을 쓰는 중에 낮은 판(MAX) 키는 409 LICENSE_ACTIVE, 횟수·등록 기록은 그대로 (트랜잭션째 취소)
    const lower = await key('MAX', 1, 'MONTH');
    expect(errorCode(await redeem(owner, lower).expect(409))).toBe('LICENSE_ACTIVE');
    const row = await prisma.redeemCode.findUniqueOrThrow({ where: { code: lower } });
    expect(row.usedCount).toBe(0);
    expect(await prisma.codeRedemption.count({ where: { codeId: row.id } })).toBe(0);
  });

  it('무료 계정: 작업실을 만들어도 크레딧 잔액은 0 (주간 무료 크레딧은 잔액과 따로), 체험판 없음', async () => {
    const owner = await person('signup');
    const ws = await newWorkspace(owner, '첫 작업실');
    const c = data<{ balanceKrw: number; entries: unknown[] }>(
      await api(owner).get('/me/usage/credits').expect(200),
    );
    expect(c.balanceKrw).toBe(0);
    expect(c.entries).toEqual([]);
    expect((await mine(owner)).current).toBeNull(); // 체험판은 없다

    // 무료는 작업실 1개까지: 두 번째는 403 PLAN_LIMIT_REACHED
    expect(
      errorCode(
        await api(owner)
          .post('/workspaces', { name: '두 번째', businessType: 'STUDIO' })
          .expect(403),
      ),
    ).toBe('PLAN_LIMIT_REACHED');
    // 지우면 다시 만들 수 있다
    await request(http)
      .delete(`/api/v1/workspaces/${ws.wid}`)
      .set('Authorization', `Bearer ${owner.token}`)
      .expect((r) => expect([200, 204]).toContain(r.status));
    await newWorkspace(owner, '다시 만든 작업실');
  });

  it('대표 넘기기도 받는 사람의 무료 작업실 한도를 센다 (넘기고 다시 받는 식으로 한도를 넘지 못한다)', async () => {
    const a = await person('transfer-a');
    const b = await person('transfer-b');
    await newWorkspace(b, 'B의 작업실'); // B는 이미 대표인 작업실이 1개
    const ws = await newWorkspace(a, 'A의 작업실', b);
    const res = await api(a)
      .post(`/workspaces/${ws.wid}/transfer-ownership`, { userId: b.publicId })
      .expect(403);
    expect(errorCode(res)).toBe('PLAN_LIMIT_REACHED');
    // B가 PRO면 받을 수 있다
    await redeem(b, await key('PRO', 1, 'MONTH')).expect(201);
    await api(a)
      .post(`/workspaces/${ws.wid}/transfer-ownership`, { userId: b.publicId })
      .expect(200);
  });

  it('두 작업실이 같은 무료 계정에 동시에 대표를 넘겨도 받는 쪽 한도(1개)를 넘지 않는다 (받는 사람 행 배타 잠금)', async () => {
    const b = await person('race-recv');
    const a1 = await person('race-a1');
    const a2 = await person('race-a2');
    const w1 = await newWorkspace(a1, '넘길 작업실 1', b);
    const w2 = await newWorkspace(a2, '넘길 작업실 2', b);
    const res = await Promise.all([
      api(a1).post(`/workspaces/${w1.wid}/transfer-ownership`, { userId: b.publicId }),
      api(a2).post(`/workspaces/${w2.wid}/transfer-ownership`, { userId: b.publicId }),
    ]);
    expect(res.map((r) => r.status).sort()).toEqual([200, 403]);
  });

  it('무료는 작업실마다 프로젝트 2개까지 (보관해도 센다), PRO가 되면 더 만든다', async () => {
    const owner = await person('free-projects');
    const ws = await newWorkspace(owner, '무료 작업실');
    const make = (title: string) =>
      api(owner).post(`/workspaces/${ws.wid}/projects`, { title, clientName: '광고주' });
    await make('하나').expect(201);
    await make('둘').expect(201);
    const third = await make('셋').expect(403);
    expect(errorCode(third)).toBe('PLAN_LIMIT_REACHED');
    await redeem(owner, await key('PRO', 1, 'MONTH')).expect(201);
    await make('셋').expect(201);
  });

  it('같은 작업실에 프로젝트를 동시에 만들어도 무료 한도(2개)를 넘지 않는다 (작업실 행 배타 잠금)', async () => {
    const owner = await person('free-race');
    const ws = await newWorkspace(owner, '동시 작업실');
    const res = await Promise.all(
      ['가', '나', '다', '라', '마'].map((title) =>
        api(owner).post(`/workspaces/${ws.wid}/projects`, { title, clientName: '광고주' }),
      ),
    );
    expect(res.filter((r) => r.status === 201)).toHaveLength(2);
    expect(res.filter((r) => r.status === 403)).toHaveLength(3);
  });

  it('한도는 판마다 관리자 요금제 값을 따른다: MAX에 작업실 1개를 정하면 MAX도 막히고, 한도 없는 윗판을 안내한다', async () => {
    // MAX 행만 잠깐 바꾼다 (이 파일 밖은 한도 검사를 꺼 두므로 다른 파일에 영향이 없다, e2e-env.ts)
    await prisma.planEntitlement.upsert({
      where: { edition: 'MAX' },
      update: { maxWorkspaces: 1 },
      create: { edition: 'MAX', maxWorkspaces: 1 },
    });
    try {
      const owner = await person('max-limit');
      await redeem(owner, await key('MAX', 1, 'MONTH')).expect(201);
      await newWorkspace(owner, 'MAX 작업실');
      const res = await api(owner)
        .post('/workspaces', { name: '두 번째', businessType: 'STUDIO' })
        .expect(403);
      expect(errorCode(res)).toBe('PLAN_LIMIT_REACHED');
      expect((res.body as { error: { message: string } }).error.message).toBe(
        'MAX 요금제는 작업실 1개까지 만들 수 있어요. ENTERPRISE로 올리면 더 만들 수 있어요.',
      );
    } finally {
      await prisma.planEntitlement.update({
        where: { edition: 'MAX' },
        data: { maxWorkspaces: null },
      });
    }
  });

  it('프로젝트를 지우면 목록·상세에서 사라지고 무료 자리가 다시 난다. 남의 프로젝트는 지울 수 없다(404)', async () => {
    const owner = await person('delete-project');
    const outsider = await person('delete-outsider');
    const ws = await newWorkspace(owner, '지우기 작업실');
    const make = (title: string) =>
      api(owner).post(`/workspaces/${ws.wid}/projects`, { title, clientName: '광고주' });
    const first = data<{ id: string }>(await make('하나').expect(201));
    await make('둘').expect(201);
    await make('셋').expect(403);
    const del = (p: Person) =>
      request(http)
        .delete(`/api/v1/projects/${first.id}`)
        .set('Authorization', `Bearer ${p.token}`);
    await del(outsider).expect(404);
    await del(owner).expect(204);
    await del(owner).expect(404); // 두 번째 삭제는 이미 없는 프로젝트
    await api(owner).get(`/projects/${first.id}`).expect(404);
    const list = data<{ id: string }[]>(
      await api(owner).get(`/workspaces/${ws.wid}/projects`).expect(200),
    );
    expect(list.map((p) => p.id)).not.toContain(first.id);
    await make('셋').expect(201); // 지운 프로젝트는 무료 한도에 세지 않는다
  });

  it('운영자가 끝내면 지금 끝난다 (active: false, 기록은 revoked). 끝낸 뒤 PRO는 지금부터 새로', async () => {
    const owner = await person('revoke');
    await newWorkspace(owner, '끝내기 작업실');
    await redeem(owner, await key('MAX', 1, 'MONTH')).expect(201);
    const done = await codes.adminRevokeLicense(owner.id);
    expect(done.current).toMatchObject({ edition: 'MAX', active: false });
    const seen = await mine(owner);
    expect(seen.current?.active).toBe(false);
    expect(seen.history?.[0].status).toBe('revoked');
    await redeem(owner, await key('PRO', 1, 'MONTH')).expect(201);
    expect((await mine(owner)).current).toMatchObject({ edition: 'PRO', active: true });
  });

  it('같은 계정에 같은 판 키 두 개가 동시에 와도 둘 다 이어 붙는다 (계정 행 잠금)', async () => {
    const owner = await person('race');
    const [a, b] = [await key('PRO', 12, 'MONTH'), await key('PRO', 12, 'MONTH')];
    const results = await Promise.all([redeem(owner, a), redeem(owner, b)]);
    expect(results.map((r) => r.status)).toEqual([201, 201]);
    const end = new Date((await mine(owner)).current!.endsAt);
    const twoYears = addPeriod(new Date(), { value: 24, unit: 'month' });
    expect(Math.abs(end.getTime() - twoYears.getTime())).toBeLessThan(10_000);
  });

  it('작업실 멤버가 아니면 그 작업실의 판을 볼 수 없다(404), 로그인하지 않으면 401', async () => {
    const owner = await person('perm');
    const outsider = await person('outsider');
    const ws = await newWorkspace(owner, '권한 작업실');
    await api(outsider).get(`/workspaces/${ws.wid}/license`).expect(404);
    await request(http).get(`/api/v1/workspaces/${ws.wid}/license`).expect(401);
    await request(http).get('/api/v1/me/license').expect(401);
  });
});
