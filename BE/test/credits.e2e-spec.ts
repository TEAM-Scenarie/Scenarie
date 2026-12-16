// 크레딧 e2e 테스트: FREE 주간 무료 크레딧(수요일 12시 초기화), AI 시안 청구 금액을 크레딧에서 먼저 내기, 무료 계정은 크레딧으로만 만들기(409 CREDIT_INSUFFICIENT),
// 동시에 여러 요청이 와도 잔액을 넘지 않기, 프로모션 코드 CREDIT 혜택. 요금제는 계정 단위라 테스트마다 대표 계정을 새로 만든다.
// 실제 앱·DB·Redis 작업 큐·워커로 실행하고, AI 생성만 가짜 생성기(AI_PROVIDER=mock)를 쓴다.
// 실행: npm run test:e2e   (MySQL·Redis 필요)
import { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types';
import { PrismaService } from '../src/core/infra/prisma/prisma.service';
import { AuthService } from '../src/domains/auth/auth.service';
import { DraftService } from '../src/domains/drafts/draft.service';

process.env.AI_PROVIDER = 'mock';
process.env.AI_MOCK_DELAY_MS = '30';
process.env.AI_IMAGE_SIZE = '256x256';
process.env.AI_IMAGE_UNIT_PRICE_KRW = '1000';
// 무료 요금제 크레딧 규칙을 이 파일에서는 켠다 (e2e 기본은 꺼 둔다, e2e-env.ts)
process.env.FREE_CREDIT_ONLY = 'true';
process.env.FREE_WEEKLY_CREDIT_KRW = '2500';

const run = Date.now();
let seq = 0;
const publicId = () => `01CRD${String(run).slice(-12)}${String(++seq).padStart(9, '0')}`;

type Person = { id: bigint; publicId: string; token: string };
type Credits = {
  balanceKrw: number;
  entries: { source: string; amountKrw: number }[];
  weekly: { limitKrw: number; remainingKrw: number; resetsAt: string } | null;
};

describe('크레딧 (e2e)', () => {
  let app: NestExpressApplication;
  let http: App;
  let prisma: PrismaService;
  let drafts: DraftService;
  let auth: AuthService;

  const api = (who: Person) => ({
    get: (path: string) =>
      request(http).get(`/api/v1${path}`).set('Authorization', `Bearer ${who.token}`),
    post: (path: string, body?: object) =>
      request(http).post(`/api/v1${path}`).set('Authorization', `Bearer ${who.token}`).send(body),
    put: (path: string, body: object) =>
      request(http).put(`/api/v1${path}`).set('Authorization', `Bearer ${who.token}`).send(body),
  });
  const data = <T>(res: request.Response) => (res.body as { data: T }).data;
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  async function person(name: string): Promise<Person> {
    const u = await prisma.user.create({
      data: {
        publicId: publicId(),
        email: `crd-${name}.${run}.${seq}@example.com`,
        name,
        emailVerifiedAt: new Date(),
      },
    });
    return { id: u.id, publicId: u.publicId, token: (await auth.startSession(u, {})).accessToken };
  }

  /** 새 대표 계정 + 작업실 + 프로젝트 + 브리프 */
  async function newProject(name: string) {
    const owner = await person('owner');
    const ws = data<{ id: string }>(
      await api(owner).post('/workspaces', { name, businessType: 'STUDIO' }).expect(201),
    );
    const pid = data<{ id: string }>(
      await api(owner)
        .post(`/workspaces/${ws.id}/projects`, { title: name, clientName: '광고주' })
        .expect(201),
    ).id;
    await api(owner).put(`/projects/${pid}/brief`, { productName: name }).expect(200);
    return { owner, pid };
  }

  async function waitReady(versionId: string) {
    for (let i = 0; i < 150; i++) {
      const row = await prisma.draftVersion.findUniqueOrThrow({
        where: { publicId: versionId },
        select: { status: true },
      });
      if (row.status === 'READY') return;
      if (['FAILED', 'CANCELLED'].includes(row.status)) throw new Error(row.status);
      await sleep(100);
    }
    throw new Error('시안 생성이 끝나지 않음');
  }
  const credits = async (who: Person) =>
    data<Credits>(await api(who).get('/me/usage/credits').expect(200));

  beforeAll(async () => {
    const { AppModule } = await import('../src/app.module');
    const { setupApp } = await import('../src/app.setup');
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication<NestExpressApplication>();
    setupApp(app);
    await app.init();
    http = app.getHttpServer();
    prisma = app.get(PrismaService);
    drafts = app.get(DraftService);
    auth = app.get(AuthService);
  });

  afterAll(async () => {
    await app?.close();
  });

  it('무료 계정: 주간 무료 크레딧 2,500원에서 시안 비용을 내고, 모자라면 409 CREDIT_INSUFFICIENT, 다음 주면 다시 채워진다', async () => {
    const ctx = await newProject('크레딧 무료');
    expect(await credits(ctx.owner)).toMatchObject({
      balanceKrw: 0,
      weekly: { limitKrw: 2500, remainingKrw: 2500 },
    });

    // 2장 = 2,000원: 크레딧으로 낸다
    const v = await drafts.createDraft(ctx.owner.id, ctx.pid, { title: '두 장', imageCount: 2 });
    await waitReady(v.id);
    const c = await credits(ctx.owner);
    expect(c.balanceKrw).toBe(0);
    expect(c.weekly?.remainingKrw).toBe(500);
    expect(c.entries).toEqual([]); // 주간 몫은 잔액 원장에 남기지 않는다
    const confirm = await prisma.usageEntry.findFirstOrThrow({
      where: { generationJob: { draftVersion: { publicId: v.id } }, type: 'CONFIRM' },
    });
    expect(Number(confirm.amountKrw)).toBe(2000);
    expect(Number(confirm.creditKrw)).toBe(2000);
    const s = data<{ confirmed: { creditKrw: number }; creditBalanceKrw: number }>(
      await api(ctx.owner).get('/me/usage').expect(200),
    );
    expect(s).toMatchObject({
      confirmed: { creditKrw: 2000 },
      creditBalanceKrw: 0,
      weeklyCredit: { remainingKrw: 500 },
    });

    // 남은 500원으로 1장(1,000원)은 못 만든다
    const est = data<{ allowed: boolean; reason: string; creditShort: boolean }>(
      await api(ctx.owner).get(`/projects/${ctx.pid}/drafts/estimate?imageCount=1`).expect(200),
    );
    expect(est).toMatchObject({ allowed: false, reason: 'CREDIT_INSUFFICIENT', creditShort: true });
    await expect(
      drafts.createDraft(ctx.owner.id, ctx.pid, { title: 'x', imageCount: 1 }),
    ).rejects.toMatchObject({ response: { code: 'CREDIT_INSUFFICIENT' } });

    // 다음 주(적어 둔 주가 지난주)면 쓴 금액을 세지 않는다
    await prisma.user.update({
      where: { id: ctx.owner.id },
      data: { weeklyCreditStart: new Date(Date.now() - 8 * 86_400_000) },
    });
    expect((await credits(ctx.owner)).weekly?.remainingKrw).toBe(2500);
    const again = data<{ allowed: boolean }>(
      await api(ctx.owner).get(`/projects/${ctx.pid}/drafts/estimate?imageCount=1`).expect(200),
    );
    expect(again.allowed).toBe(true);
  });

  it('동시에 여러 요청이 와도 크레딧(잔액 - 생성 중 예약)을 넘겨 예약하지 않는다', async () => {
    const ctx = await newProject('크레딧 동시');
    // 주간 2,500원 → 1장(1,000원)짜리 다섯 요청 중 둘만 받는다
    const results = await Promise.allSettled(
      [1, 2, 3, 4, 5].map((i) =>
        drafts.createDraft(ctx.owner.id, ctx.pid, { title: `동시 ${i}`, imageCount: 1 }),
      ),
    );
    const ok = results.filter((r) => r.status === 'fulfilled');
    expect(ok).toHaveLength(2);
    for (const r of ok) await waitReady(r.value.id);
    expect((await credits(ctx.owner)).weekly?.remainingKrw).toBe(500);
  });

  it('프로모션 코드 CREDIT: 등록하는 순간 잔액에 더해지고, 주간 몫을 먼저 쓴 뒤 잔액에서 낸다', async () => {
    const ctx = await newProject('크레딧 코드');
    const code = `CRD${String(run).slice(-10)}1`;
    await prisma.redeemCode.create({
      data: {
        code,
        kind: 'PROMO',
        note: '[테스트] 크레딧',
        benefits: [{ type: 'CREDIT', amount: 5000, months: null }],
      },
    });
    const done = data<{ benefits: { label: string }[] }>(
      await api(ctx.owner).post('/me/codes', { kind: 'promo', code }).expect(201),
    );
    expect(done.benefits.map((b) => b.label)).toEqual(['크레딧 5,000원']);
    const c = await credits(ctx.owner);
    expect(c.balanceKrw).toBe(5000);
    expect(c.entries[0]).toMatchObject({ source: 'PROMO', amountKrw: 5000 });

    // 3장 = 3,000원: 주간 2,500원 + 잔액 500원
    const v = await drafts.createDraft(ctx.owner.id, ctx.pid, { title: '세 장', imageCount: 3 });
    await waitReady(v.id);
    const after = await credits(ctx.owner);
    expect(after.weekly?.remainingKrw).toBe(0);
    expect(after.balanceKrw).toBe(4500);
    const confirm = await prisma.usageEntry.findFirstOrThrow({
      where: { generationJob: { draftVersion: { publicId: v.id } }, type: 'CONFIRM' },
    });
    expect(Number(confirm.creditKrw)).toBe(3000);
  });

  it('PRO 계정도 크레딧 안에서만 만든다', async () => {
    const ctx = await newProject('크레딧 PRO');
    const now = new Date();
    await prisma.accountLicense.create({
      data: {
        userId: ctx.owner.id,
        edition: 'PRO',
        source: 'ADMIN',
        startsAt: now,
        endsAt: new Date(now.getTime() + 30 * 86_400_000),
      },
    });
    // PRO는 주간 무료 크레딧이 없다. 3장 = 3,000원이라 잔액 2,500원으로는 모자라고, 3,000원이면 만든다
    await prisma.user.update({ where: { id: ctx.owner.id }, data: { creditKrw: 2500 } });
    expect((await credits(ctx.owner)).weekly).toBeNull();
    const three = () =>
      drafts.createDraft(ctx.owner.id, ctx.pid, { title: '세 장', imageCount: 3 });
    await expect(three()).rejects.toMatchObject({ response: { code: 'CREDIT_INSUFFICIENT' } });
    await prisma.user.update({ where: { id: ctx.owner.id }, data: { creditKrw: 3000 } });
    const v = await three();
    await waitReady(v.id);
    const confirm = await prisma.usageEntry.findFirstOrThrow({
      where: { generationJob: { draftVersion: { publicId: v.id } }, type: 'CONFIRM' },
    });
    expect(Number(confirm.creditKrw)).toBe(3000);
    expect((await credits(ctx.owner)).balanceKrw).toBe(0);
    await expect(
      drafts.createDraft(ctx.owner.id, ctx.pid, { title: '한 장', imageCount: 1 }),
    ).rejects.toMatchObject({ response: { code: 'CREDIT_INSUFFICIENT' } });
  });
});
