// 요금제·결제 안내 e2e (가짜 결제사): 안내마다 한 번만 남는지(billing_notices UNIQUE) —
// 키 라이선스 7일·1일 전·끝남, 정기결제 사전 고지, 결제됨, 결제 실패(다시 시도마다), 만료, 해지 예약, 해지됨.
// 요금제는 계정 단위라 앱 안 알림·메일은 요금제를 가진 계정 주인 한 사람만 받는다 (작업실 관리자·담당자는 받지 않는다).
// 끌 수 있는 안내는 설정을 따른다. 테스트마다 대표 계정을 새로 만든다 (계정의 안내가 테스트끼리 섞이지 않게).
// 판 값(plan_entitlements)이 실제로 쓰이는지도 본다: PRO 판의 단가 → 구독한 계정이 대표인 작업실의 planFor·예상 단가, 계정 설정이 먼저,
// 구독이 끝나면 무료 값으로.
// 실행: npm run test:e2e   (MySQL·Redis 필요)
//
// [시각]  안내 점검(BillingNoticeService.sweep)·결제 점검(BillingService.sweep)에 미래 시각을 넘겨 흉내 낸다.
//   안내 점검은 이 파일이 만든 계정만 보게 넘긴다(only): 같은 DB에서 동시에 도는 다른 파일의 라이선스까지 건드리지 않게.
// [판 값]  PRO 판의 단가는 표 전체에 하나라 바꾸고 끝나면 되돌린다. 다른 파일 중 PRO 작업실로 시안을 만드는 곳은 없다
//   (무료만 쓴다). 무료 단가는 표를 건드리지 않고 이 파일의 서버 기본값(AI_IMAGE_UNIT_PRICE_KRW)으로 정한다.
import { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types';
import { Mail, MailService } from '../src/core/infra/mail/mail.service';
import { PrismaService } from '../src/core/infra/prisma/prisma.service';
import { AuthService } from '../src/domains/auth/auth.service';
import { BillingNoticeService } from '../src/domains/billing/billing-notice.service';
import { BillingService } from '../src/domains/billing/billing.service';
import { DAY_MS } from '../src/domains/billing/billing.rules';
import { UsageService } from '../src/domains/usage/usage.service';

process.env.AI_PROVIDER = 'mock';
process.env.AI_IMAGE_UNIT_PRICE_KRW = '100';

const run = Date.now();
let seq = 0;
const publicId = () => `01BNT${String(run).slice(-12)}${String(++seq).padStart(9, '0')}`;
const mails: Mail[] = [];
const HOUR = 3600_000;
// PRO 월 가격: subscriptions.e2e-spec.ts E2E_PRICE와 같은 값 (표 전체에 하나라 같은 값을 쓴다. 그 파일을 import하면 그 테스트까지 돈다)
const E2E_PRICE = 19_000;

type Who = 'manager' | 'member';
type Owner = { id: bigint; email: string; publicId: string; token: string };
type Ws = { wid: string; id: bigint; name: string; owner: Owner };
type Billing = {
  customerKey: string | null;
  subscription: { currentPeriodEnd: string } | null;
  invoices: { id: string; status: string }[];
};
type Estimate = {
  allowed: boolean;
  reason: string | null;
  unitPriceKrw: number | null;
  upgrade: { edition: string; monthlyPriceKrw: number } | null;
};

describe('요금제·결제 안내와 판 값 (e2e)', () => {
  let app: NestExpressApplication;
  let http: App;
  let prisma: PrismaService;
  let billing: BillingService;
  let notices: BillingNoticeService;
  let usage: UsageService;
  const t = {} as Record<Who, string>;
  const users = {} as Record<Who, { id: bigint; email: string; publicId: string }>;
  const made: bigint[] = []; // 이 파일이 만든 대표 계정
  let auth: AuthService;

  const as = (who: Who | Owner) => {
    const token = typeof who === 'string' ? t[who] : who.token;
    return {
      get: (path: string) =>
        request(http).get(`/api/v1${path}`).set('Authorization', `Bearer ${token}`),
      post: (path: string, body?: object) =>
        request(http).post(`/api/v1${path}`).set('Authorization', `Bearer ${token}`).send(body),
      put: (path: string, body?: object) =>
        request(http).put(`/api/v1${path}`).set('Authorization', `Bearer ${token}`).send(body),
    };
  };
  const data = <T>(res: request.Response) => (res.body as { data: T }).data;
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  async function until<T>(read: () => Promise<T>, done: (v: T) => boolean): Promise<T> {
    for (let i = 0; i < 150; i++) {
      const v = await read();
      if (done(v)) return v;
      await sleep(100);
    }
    throw new Error('기다리던 상태가 되지 않음');
  }

  /** 새 대표 계정 + 작업실 하나 (API로 만든다, 라이선스 없음 = 무료). 관리자·담당자도 넣는다 */
  async function newWorkspace(name: string): Promise<Ws> {
    const u = await prisma.user.create({
      data: {
        publicId: publicId(),
        email: `bnt-owner.${run}.${seq}@example.com`,
        name: 'owner',
        emailVerifiedAt: new Date(),
      },
    });
    made.push(u.id);
    const owner = { ...u, token: (await auth.startSession(u, {})).accessToken };
    const ws = data<{ id: string }>(
      await as(owner).post('/workspaces', { name, businessType: 'STUDIO' }).expect(201),
    );
    const row = await prisma.workspace.findUniqueOrThrow({ where: { publicId: ws.id } });
    await prisma.workspaceMember.createMany({
      data: [
        { workspaceId: row.id, userId: users.manager.id, role: 'MANAGER' },
        { workspaceId: row.id, userId: users.member.id, role: 'MEMBER' },
      ],
    });
    return { wid: ws.id, id: row.id, name, owner };
  }
  const kinds = async (ws: Ws) =>
    (
      await prisma.billingNotice.findMany({
        where: { userId: ws.owner.id },
        orderBy: { id: 'asc' },
      })
    ).map((n) => n.kind);
  /** 그 사람이 받은 요금제 알림 종류 (오래된 것부터). 계정 소식이라 작업실에 묶이지 않는다 */
  const bell = async (userId: bigint) =>
    (
      await prisma.notification.findMany({
        where: { userId, type: { startsWith: 'billing.' } },
        orderBy: { id: 'asc' },
      })
    ).map((n) => n.type);
  /** 그 대표가 받은 메일 (워커가 보낼 때까지 기다린다) */
  const mailsFor = (ws: Ws, count: number) =>
    until(
      () => Promise.resolve(mails.filter((m) => m.to === ws.owner.email)),
      (list) => list.length >= count,
    );
  /** 제목에 그 글이 든 메일 하나 (큐가 여러 작업을 함께 처리해 보내는 차례는 정해져 있지 않다) */
  const pick = (list: Mail[], subject: string | RegExp) => {
    const m = list.find((x) =>
      typeof subject === 'string' ? x.subject.includes(subject) : subject.test(x.subject),
    );
    if (!m) throw new Error(`메일 없음: ${String(subject)}`);
    return m;
  };
  /** 이 계정의 안내 대기열이 모두 처리될 때까지 (보낼 메일이 없을 때 '안 보냈다'를 확인하려고) */
  const drained = (ws: Ws) =>
    until(
      () =>
        prisma.noticeOutbox.count({
          where: { payload: { path: '$.userId', equals: ws.owner.publicId } },
        }),
      (n) => n === 0,
    );
  /** 대표의 요금제 안내 메일 설정(emailPlanReminders)을 끈 채로 돌리고, 끝나면 되돌린다 */
  const remindersOff = async (ws: Ws, body: () => Promise<void>) => {
    await prisma.user.update({
      where: { id: ws.owner.id },
      data: { preferences: { emailPlanReminders: false } },
    });
    try {
      await body();
    } finally {
      await prisma.user.update({ where: { id: ws.owner.id }, data: { preferences: {} } });
    }
  };
  const subscribe = async (ws: Ws, authKey: string) => {
    const { customerKey } = data<Billing>(await as(ws.owner).get('/me/billing').expect(200));
    return data<Billing>(
      await as(ws.owner).post('/me/billing/subscribe', { authKey, customerKey }).expect(200),
    );
  };

  beforeAll(async () => {
    const { AppModule } = await import('../src/app.module');
    const { setupApp } = await import('../src/app.setup');
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication<NestExpressApplication>();
    setupApp(app);
    await app.init();
    http = app.getHttpServer();
    prisma = app.get(PrismaService);
    billing = app.get(BillingService);
    notices = app.get(BillingNoticeService);
    usage = app.get(UsageService);
    jest.spyOn(MailService.prototype, 'send').mockImplementation((m: Mail) => {
      mails.push(m);
      return Promise.resolve();
    });
    auth = app.get(AuthService);
    for (const who of ['manager', 'member'] as Who[]) {
      const u = await prisma.user.create({
        data: {
          publicId: publicId(),
          email: `bnt-${who}.${run}@example.com`,
          name: who,
          emailVerifiedAt: new Date(),
        },
      });
      users[who] = u;
      t[who] = (await auth.startSession(u, {})).accessToken;
    }
    await prisma.planEntitlement.upsert({
      where: { edition: 'PRO' },
      update: { monthlyPriceKrw: E2E_PRICE },
      create: { edition: 'PRO', monthlyPriceKrw: E2E_PRICE },
    });
  });

  afterAll(async () => {
    if (prisma) {
      if (made.length) await prisma.subscription.deleteMany({ where: { userId: { in: made } } });
    }
    await app?.close();
  });

  it('키 라이선스: 7일 전·1일 전·끝남. 끌 수 있는 안내라 설정을 끄면 메일만 가지 않는다 (앱 안 알림은 남음)', async () => {
    const ws = await newWorkspace(`키 안내 ${run}`);
    const now = new Date();
    const end = new Date(now.getTime() + 20 * DAY_MS);
    // 제품 키 PRO를 지금부터
    await prisma.accountLicense.create({
      data: { userId: ws.owner.id, edition: 'PRO', source: 'KEY', startsAt: now, endsAt: end },
    });
    await remindersOff(ws, async () => {
      const at = (days: number) => new Date(end.getTime() - days * DAY_MS);
      expect(await notices.sweep(at(6.5), [ws.owner.id])).toBe(1);
      expect(await notices.sweep(at(6), [ws.owner.id])).toBe(0);
      expect(await notices.sweep(at(0.9), [ws.owner.id])).toBe(1);
      expect(await notices.sweep(new Date(end.getTime() + HOUR), [ws.owner.id])).toBe(1);
      expect(await kinds(ws)).toEqual(['license_ending_7', 'license_ending_1', 'license_ended']);
      expect(await bell(ws.owner.id)).toHaveLength(3);
      await drained(ws);
      expect(mails.filter((m) => m.to === ws.owner.email)).toEqual([]);
    });
  });

  it('구독: 결제됨 → 7일 전 사전 고지(한 번) → 갱신 실패(다시 시도마다) → 만료. 결제 메일은 설정을 꺼도 간다', async () => {
    const ws = await newWorkspace(`구독 안내 ${run}`);
    await remindersOff(ws, async () => {
      const sub = (await subscribe(ws, 'mock-ok-n')).subscription!;
      expect(await kinds(ws)).toEqual(['payment_succeeded']);
      const end = new Date(sub.currentPeriodEnd);
      expect(await notices.sweep(new Date(end.getTime() - 8 * DAY_MS), [ws.owner.id])).toBe(0);
      expect(await notices.sweep(new Date(end.getTime() - 6 * DAY_MS), [ws.owner.id])).toBe(1);
      expect(await notices.sweep(new Date(end.getTime() - 5 * DAY_MS), [ws.owner.id])).toBe(0);
      expect(await kinds(ws)).toEqual(['payment_succeeded', 'renewal_upcoming']);

      // 카드를 거절 카드로 바꾸고 갱신 → 실패 → 1·3·7일 다시 시도 → 만료
      const { customerKey } = data<Billing>(await as(ws.owner).get('/me/billing'));
      await as(ws.owner)
        .post('/me/billing/card', { authKey: 'mock-decline-n', customerKey })
        .expect(200);
      const t0 = new Date(end.getTime() - 30 * 60_000);
      await billing.sweep(t0);
      await billing.sweep(t0); // 같은 때 다시 점검해도 안내는 그대로
      await billing.sweep(new Date(t0.getTime() + DAY_MS));
      await billing.sweep(new Date(t0.getTime() + 3 * DAY_MS));
      await billing.sweep(new Date(t0.getTime() + 7 * DAY_MS));
      await billing.sweep(new Date(t0.getTime() + 8 * DAY_MS));
      expect(await kinds(ws)).toEqual([
        'payment_succeeded',
        'renewal_upcoming',
        'payment_failed',
        'payment_failed',
        'payment_failed',
        'subscription_expired',
      ]);
      // 실패 안내는 청구서마다 하나 (ref = 청구서 id)
      const failed = await prisma.billingNotice.findMany({
        where: { userId: ws.owner.id, kind: 'payment_failed' },
      });
      expect(new Set(failed.map((f) => f.ref)).size).toBe(3);
      expect(await bell(users.member.id)).toEqual([]);

      const sent = await mailsFor(ws, 6);
      pick(sent, `${E2E_PRICE.toLocaleString('ko-KR')}원이 결제됐어요`);
      expect(pick(sent, '곧 결제돼요').text).toContain('테스트카드 ····4242');
      const failedMails = sent.filter((m) => m.subject.includes('결제에 실패했어요'));
      expect(failedMails).toHaveLength(3);
      expect(failedMails.filter((m) => m.text.includes('다시 결제해요'))).toHaveLength(3);
      expect(failedMails[0].text).toContain(`카드 바꾸기: `);
      pick(sent, '구독이 끝났어요');
    });
  });

  it('해지 예약 확인은 한 번(해지 취소 뒤 같은 기간에 다시 예약해도), 기간이 끝나면 해지됨 한 번. 해지 예약 뒤엔 사전 고지 없음', async () => {
    const ws = await newWorkspace(`해지 안내 ${run}`);
    const sub = (await subscribe(ws, 'mock-ok-c')).subscription!;
    await as(ws.owner).post('/me/billing/cancel').expect(200);
    await as(ws.owner).post('/me/billing/resume').expect(200);
    await as(ws.owner).post('/me/billing/cancel').expect(200);
    const end = new Date(sub.currentPeriodEnd);
    expect(await notices.sweep(new Date(end.getTime() - 3 * DAY_MS), [ws.owner.id])).toBe(0);
    await billing.sweep(new Date(end.getTime() + 60_000));
    await billing.sweep(new Date(end.getTime() + 120_000));
    expect(await kinds(ws)).toEqual([
      'payment_succeeded',
      'cancel_scheduled',
      'subscription_canceled',
    ]);
    const sent = await mailsFor(ws, 3);
    pick(sent, '해지가 예약됐어요');
    pick(sent, '해지됐어요');
  });

  it('판 값: 구독하면 PRO, 판마다 단가는 없어 계정 계약 단가 → 서버 기본값, 구독이 끝나면 FREE', async () => {
    const ws = await newWorkspace(`판 값 ${run}`);
    const p = data<{ id: string }>(
      await as(ws.owner)
        .post(`/workspaces/${ws.wid}/projects`, {
          title: '판 값 확인',
          clientName: '빛솔',
          assigneeIds: [users.member.publicId],
        })
        .expect(201),
    );
    await as(ws.owner)
      .put(`/projects/${p.id}/brief`, { productName: '캔들', mood: ['따뜻한'] })
      .expect(200);
    const estimate = async (n: number) =>
      data<Estimate>(
        await as(ws.owner).get(`/projects/${p.id}/drafts/estimate?imageCount=${n}`).expect(200),
      );

    // 무료: 판 표가 비어 서버 기본값 100원
    expect(await estimate(3)).toMatchObject({ allowed: true, unitPriceKrw: 100 });

    // PRO 구독 → 판은 PRO. 판마다 단가는 없으므로 여전히 서버 기본값 (모델 단가가 있으면 그것이 먼저)
    const sub = (await subscribe(ws, 'mock-ok-e')).subscription!;
    const acc = await prisma.user.findUniqueOrThrow({ where: { id: ws.owner.id } });
    expect(await usage.planFor(prisma, ws.owner.id, acc)).toMatchObject({
      edition: 'PRO',
      unitPriceKrw: 100,
      unitPriceSource: 'DEFAULT',
    });
    // 유료 판은 크레딧에 막히지 않는다 (월 한도 없음, 크레딧을 다 쓰면 청구)
    expect(await estimate(4)).toMatchObject({ allowed: true, unitPriceKrw: 100, upgrade: null });

    // 계정 계약 단가가 서버 기본값보다 먼저
    await prisma.user.update({ where: { id: ws.owner.id }, data: { aiImageUnitPriceKrw: 50 } });
    expect(await estimate(1)).toMatchObject({ unitPriceKrw: 50 });
    await prisma.user.update({ where: { id: ws.owner.id }, data: { aiImageUnitPriceKrw: null } });

    // 구독이 끝나 라이선스가 지나면 무료(판 표가 비어 서버 기본값 100원)
    await as(ws.owner).post('/me/billing/cancel').expect(200);
    const after = new Date(new Date(sub.currentPeriodEnd).getTime() + HOUR);
    await billing.sweep(after);
    expect(await usage.planFor(prisma, ws.owner.id, acc, after)).toMatchObject({
      edition: 'FREE',
      unitPriceKrw: 100,
      unitPriceSource: 'DEFAULT',
    });
  });
});
