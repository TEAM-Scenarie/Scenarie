// 코드 혜택 e2e 테스트: 내 계정에 등록(중복), 무료 장수·크레딧·단가 할인이 그 계정이 대표인 작업실의 예약·확정·청구에 반영되는지, 혜택 거두기.
// 요금제는 계정 단위라 테스트마다 대표 계정을 새로 만든다 (한도·혜택이 테스트끼리 섞이지 않게).
// 실제 앱·DB·Redis 작업 큐·워커로 실행하고, AI 생성만 가짜 생성기(AI_PROVIDER=mock)를 쓴다.
// 시안 생성 요청은 IP 제한을 피하려고 서비스를 직접 부른다 (draft-usage-plan.e2e-spec.ts와 같은 방식).
// 실행: npm run test:e2e   (MySQL·Redis 필요: npm run db:up)
import { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { BenefitType } from '../src/generated/prisma/client';
import request from 'supertest';
import type { App } from 'supertest/types';
import { PrismaService } from '../src/core/infra/prisma/prisma.service';
import { AuthService } from '../src/domains/auth/auth.service';
import { DraftService } from '../src/domains/drafts/draft.service';
import { RedeemCodeService } from '../src/domains/redeem-codes/redeem-code.service';

process.env.AI_PROVIDER = 'mock';
process.env.AI_MOCK_DELAY_MS = '30';
process.env.AI_IMAGE_SIZE = '256x256';
process.env.AI_IMAGE_UNIT_PRICE_KRW = '500';

const run = Date.now();
let seq = 0;
const publicId = () => `01CBN${String(run).slice(-12)}${String(++seq).padStart(9, '0')}`;
let codeSeq = 0;
const promo = () => `BEN${String(run).slice(-10)}${++codeSeq}`;

type Person = { id: bigint; publicId: string; token: string };
interface Ctx {
  owner: Person;
  wid: string;
  pid: string;
  workspaceId: bigint;
}
interface Summary {
  confirmed: { images: number; freeImages: number; amountKrw: number };
  quota: { used: number; reserved: number; free: number };
  plan: { unitPriceKrw: number; discountPercent: number };
}
interface Grant {
  id: string;
  type: BenefitType;
  label: string;
  remaining: number | null;
  status: string;
  endsAt: string | null;
}

describe('코드 혜택 (e2e)', () => {
  let app: NestExpressApplication;
  let http: App;
  let prisma: PrismaService;
  let drafts: DraftService;
  let codes: RedeemCodeService;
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
  const errorCode = (res: request.Response) => (res.body as { error: { code: string } }).error.code;
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  /** 새 계정 하나 */
  async function person(name: string): Promise<Person> {
    const u = await prisma.user.create({
      data: {
        publicId: publicId(),
        email: `cbn-${name}.${run}.${seq}@example.com`,
        name,
        emailVerifiedAt: new Date(),
      },
    });
    return { id: u.id, publicId: u.publicId, token: (await auth.startSession(u, {})).accessToken };
  }

  /** 새 대표 계정 + 작업실 + 프로젝트 + 브리프 (요금제는 그 대표 계정에 붙는다) */
  async function newProject(name: string, owner?: Person): Promise<Ctx> {
    const o = owner ?? (await person('owner'));
    const ws = data<{ id: string }>(
      await api(o).post('/workspaces', { name, businessType: 'STUDIO' }).expect(201),
    );
    const pid = data<{ id: string }>(
      await api(o)
        .post(`/workspaces/${ws.id}/projects`, { title: name, clientName: '광고주' })
        .expect(201),
    ).id;
    const project = await prisma.project.findUniqueOrThrow({ where: { publicId: pid } });
    await api(o).put(`/projects/${pid}/brief`, { productName: name }).expect(200);
    return { owner: o, wid: ws.id, pid, workspaceId: project.workspaceId };
  }

  /** 혜택 코드 하나 (프로모션) */
  async function benefitCode(type: BenefitType, amount: number, months: number | null = null) {
    const code = promo();
    await prisma.redeemCode.create({
      data: {
        code,
        kind: 'PROMO',
        note: '[테스트] 혜택',
        benefits: [{ type, amount, months }],
      },
    });
    return code;
  }
  const redeem = (who: Person, code: string) => api(who).post('/me/codes', { kind: 'promo', code });

  /** 시안 생성 → 끝날 때까지 기다린다 */
  async function generate(ctx: Ctx, imageCount: number) {
    const v = await drafts.createDraft(ctx.owner.id, ctx.pid, { title: '혜택 시안', imageCount });
    for (let i = 0; i < 150; i++) {
      const row = await prisma.draftVersion.findUniqueOrThrow({
        where: { publicId: v.id },
        select: { status: true },
      });
      if (row.status === 'READY')
        return prisma.usageEntry.findMany({
          where: { generationJob: { draftVersion: { publicId: v.id } } },
          orderBy: { id: 'asc' },
        });
      if (['FAILED', 'CANCELLED'].includes(row.status)) throw new Error(row.status);
      await sleep(100);
    }
    // 기다리다 끝나면 반쯤 쌓인 원장으로 넘어가지 않고 여기서 실패한다
    throw new Error('시안 생성이 끝나지 않음');
  }
  // 사용량·혜택은 계정 단위라 대표 본인이 /me 아래에서 본다
  const summary = async (ctx: Ctx) =>
    data<Summary>(await api(ctx.owner).get('/me/usage').expect(200));
  const benefits = async (ctx: Ctx) =>
    data<Grant[]>(await api(ctx.owner).get('/me/benefits').expect(200));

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
    codes = app.get(RedeemCodeService);
    auth = app.get(AuthService);
  });

  afterAll(async () => {
    await app?.close();
  });

  it('로그인한 사람은 누구나 자기 계정에 등록한다. 같은 코드는 계정마다 한 번 (409), 동시에 두 번 보내도 한 번만', async () => {
    const a = await person('a');
    const b = await person('b');
    const code = await benefitCode('FREE_IMAGES', 2);

    // 작업실이 없는 사람도 등록할 수 있다: 혜택은 계정에 붙고, 대표가 되면 그 작업실에 쓰인다
    const ok = data<{ benefits: { label: string }[] }>(await redeem(a, code).expect(201));
    expect(ok.benefits.map((x) => x.label)).toEqual(['무료 AI 시안 2장']);
    expect(errorCode(await redeem(a, code).expect(409))).toBe('CODE_ALREADY_REDEEMED');
    // 다른 계정은 따로 받을 수 있다
    await redeem(b, code).expect(201);
    // 받을 작업실을 고르던 옛 칸은 받지 않는다 (400)
    await api(a).post('/me/codes', { kind: 'promo', code: promo(), workspaceId: 'X' }).expect(400);

    // 같은 사람이 동시에 두 번 보내면 하나만 된다
    const c = await person('c');
    const both = await benefitCode('FREE_IMAGES', 1);
    const results = await Promise.all([redeem(c, both), redeem(c, both)]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(await prisma.benefitGrant.count({ where: { userId: c.id } })).toBe(1);

    // 내 코드 목록, 내 혜택 목록
    const mine = data<{ code: string }[]>(await api(a).get('/me/codes').expect(200));
    expect(mine.map((m) => m.code)).toContain(code);
    expect(data<Grant[]>(await api(a).get('/me/benefits').expect(200))).toMatchObject([
      { type: 'FREE_IMAGES', remaining: 2, status: 'active', endsAt: null },
    ]);
  });

  it('한 계정의 혜택은 그 계정이 대표인 작업실 전부에 같이 쓰인다 (무료 장수를 두 작업실이 나눠 쓴다)', async () => {
    const ctx = await newProject('계정 혜택 A');
    const other = await newProject('계정 혜택 B', ctx.owner);
    await redeem(ctx.owner, await benefitCode('FREE_IMAGES', 3)).expect(201);
    await generate(ctx, 2);
    await generate(other, 1);
    const s = await summary(ctx);
    expect(s.confirmed).toMatchObject({ images: 3, freeImages: 3, amountKrw: 0 });
    expect(s.quota.free).toBe(0);
  });

  it('혜택 세 개짜리 프로모션 코드: 혜택마다 한 건씩 한꺼번에 생기고, 내 코드·내 혜택에 모든 혜택이 보인다', async () => {
    const ctx = await newProject('혜택 세 개');
    const key = promo();
    await prisma.redeemCode.create({
      data: {
        code: key,
        kind: 'PROMO',
        maxUses: 1,
        note: '[테스트] 혜택 묶음',
        benefits: [
          { type: 'CREDIT', amount: 3000, months: null },
          { type: 'PRICE_DISCOUNT', amount: 20, months: 12 },
          { type: 'FREE_IMAGES', amount: 100, months: null },
        ],
      },
    });
    const done = data<{ edition: string; benefits: { label: string }[]; endsAt: string }>(
      await redeem(ctx.owner, key).expect(201),
    );
    expect(done.edition).toBeNull();
    expect(done.benefits.map((b) => b.label)).toEqual([
      '크레딧 3,000원',
      '단가 20% 할인 · 12개월',
      '무료 AI 시안 100장',
    ]);
    expect(done.endsAt).not.toBeNull();
    const grants = await benefits(ctx);
    expect(grants).toHaveLength(3);
    expect(grants.every((g) => (g as { edition?: string | null }).edition === null)).toBe(true);
    // 세 혜택이 모두 반영된다: 할인 20%, 무료 100장 (크레딧은 등록하는 순간 잔액에 더해진다)
    const s = await summary(ctx);
    expect(s.quota).toMatchObject({ free: 100 });
    expect(s.plan).toMatchObject({ unitPriceKrw: 400, discountPercent: 20 });
    const mine = data<{ code: string; edition: string | null; benefits: unknown[] }[]>(
      await api(ctx.owner).get('/me/codes').expect(200),
    );
    expect(mine.find((m) => m.code === key)).toMatchObject({ edition: null });
    expect(mine.find((m) => m.code === key)?.benefits).toHaveLength(3);
  });

  it('무료 장수: 먼저 쓰여 0원으로 확정된다. 다 쓰면 유료, 거두면 남은 무료도 쓰이지 않는다', async () => {
    const ctx = await newProject('무료 장수');
    await redeem(ctx.owner, await benefitCode('FREE_IMAGES', 3)).expect(201);

    let s = await summary(ctx);
    expect(s.quota).toMatchObject({ used: 0, free: 3 });
    // 예상 사용량: 3장 모두 무료로 보인다
    const est = data<{ amountKrw: number; freeImages: number; allowed: boolean }>(
      await api(ctx.owner).get(`/projects/${ctx.pid}/drafts/estimate?imageCount=3`).expect(200),
    );
    expect(est).toMatchObject({ amountKrw: 0, freeImages: 3, allowed: true });

    // 3장 모두 무료라 청구 0원
    const rows = await generate(ctx, 3);
    const confirm = rows.find((r) => r.type === 'CONFIRM');
    expect(confirm).toMatchObject({ quantity: 3, freeQuantity: 3 });
    expect(Number(confirm?.amountKrw)).toBe(0);
    s = await summary(ctx);
    expect(s.confirmed).toMatchObject({ images: 3, freeImages: 3, amountKrw: 0 });
    expect(s.quota).toMatchObject({ used: 0, free: 0 });
    expect((await benefits(ctx))[0]).toMatchObject({ remaining: 0, status: 'used_up' });

    // 무료를 다 쓴 뒤에는 유료
    const paid = (await generate(ctx, 1)).find((r) => r.type === 'CONFIRM');
    expect(paid).toMatchObject({ quantity: 1, freeQuantity: 0 });
    expect(Number(paid?.amountKrw)).toBe(500);
    s = await summary(ctx);
    expect(s.confirmed).toMatchObject({ images: 4, freeImages: 3, amountKrw: 500 });

    // 원장 CSV에 무료 장수 열
    const csv = await api(ctx.owner).get('/me/usage/entries.csv').expect(200);
    expect(csv.text).toContain('무료 장수');

    // 거두기: 남은 무료 장수가 있어도 더는 쓰이지 않는다 (지난 확정 행은 그대로)
    await redeem(ctx.owner, await benefitCode('FREE_IMAGES', 5)).expect(201);
    const grant = (await benefits(ctx)).find((g) => g.remaining === 5);
    await codes.adminRevokeGrant(grant!.id);
    expect((await summary(ctx)).quota.free).toBe(0);
    const after = (await generate(ctx, 1)).find((r) => r.type === 'CONFIRM');
    expect(after).toMatchObject({ freeQuantity: 0 });
    expect(Number(after?.amountKrw)).toBe(500);
    expect((await summary(ctx)).confirmed).toMatchObject({
      images: 5,
      freeImages: 3,
      amountKrw: 1000,
    });
  });

  it('단가 할인: 새 예약 행의 단가에 반영되고 지난 행은 그대로, 여러 개면 가장 큰 할인 하나. 거두면 원래 단가', async () => {
    const ctx = await newProject('단가 할인');
    const before = (await generate(ctx, 1)).find((r) => r.type === 'CONFIRM');
    expect(Number(before?.unitPriceKrw)).toBe(500);

    await redeem(ctx.owner, await benefitCode('PRICE_DISCOUNT', 30, 1)).expect(201);
    await redeem(ctx.owner, await benefitCode('PRICE_DISCOUNT', 10, 3)).expect(201);
    expect((await summary(ctx)).plan).toMatchObject({ unitPriceKrw: 350, discountPercent: 30 });
    const est = data<{ unitPriceKrw: number; amountKrw: number }>(
      await api(ctx.owner).get(`/projects/${ctx.pid}/drafts/estimate?imageCount=2`).expect(200),
    );
    expect(est).toMatchObject({ unitPriceKrw: 350, amountKrw: 700 });

    const rows = await generate(ctx, 2);
    const reserve = rows.find((r) => r.type === 'RESERVE');
    const confirm = rows.find((r) => r.type === 'CONFIRM');
    expect(Number(reserve?.unitPriceKrw)).toBe(350);
    expect(Number(confirm?.amountKrw)).toBe(700);
    // 지난 행은 그대로 500
    const old = await prisma.usageEntry.findUniqueOrThrow({ where: { id: before!.id } });
    expect(Number(old.unitPriceKrw)).toBe(500);
    expect((await summary(ctx)).confirmed).toMatchObject({
      images: 3,
      freeImages: 0,
      amountKrw: 1200,
    });

    // 30%를 거두면 남은 10%
    const thirty = (await benefits(ctx)).find((g) => g.label.startsWith('단가 30%'));
    await codes.adminRevokeGrant(thirty!.id);
    expect((await summary(ctx)).plan).toMatchObject({ unitPriceKrw: 450, discountPercent: 10 });
    expect((await benefits(ctx)).find((g) => g.id === thirty!.id)?.status).toBe('revoked');
  });
});
