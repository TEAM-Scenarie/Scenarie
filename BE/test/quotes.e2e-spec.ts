// 견적서·AI 비용 e2e (domains/quotes/quote.service.ts):
//   팀만 쓰고 보내며 금액은 서버가 계산한다, 광고주는 보낸 뒤에만 읽는다(보내기 전 초안은 null),
//   보낸 뒤 고치면 다시 숨기고 다시 보내야 한다, 보내면 광고주에게 앱 알림, AI 비용은 팀만, 보관된 프로젝트는 409.
// 실행: npm run test:e2e   (MySQL·Redis 필요: npm run db:up)
import { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types';
import { MailService } from '../src/core/infra/mail/mail.service';
import { PrismaService } from '../src/core/infra/prisma/prisma.service';
import { AuthService } from '../src/domains/auth/auth.service';

const run = Date.now();
let seq = 0;
const publicId = () => `01QTE${String(run).slice(-12)}${String(++seq).padStart(9, '0')}`;

type Who = 'owner' | 'member' | 'client';
interface Quote {
  title: string;
  items: { name: string; qty: number; unitPriceKrw: number; amountKrw: number }[];
  supplyKrw: number;
  vatKrw: number;
  totalKrw: number;
  sentAt: string | null;
}

describe('견적서·AI 비용 (e2e)', () => {
  let app: NestExpressApplication;
  let http: App;
  let prisma: PrismaService;
  let wid = '';
  const t = {} as Record<Who, string>;
  const users = {} as Record<Who, { id: bigint; publicId: string }>;

  const api = (who: Who) => ({
    get: (path: string) =>
      request(http).get(`/api/v1${path}`).set('Authorization', `Bearer ${t[who]}`),
    post: (path: string, body?: object) =>
      request(http).post(`/api/v1${path}`).set('Authorization', `Bearer ${t[who]}`).send(body),
    put: (path: string, body?: object) =>
      request(http).put(`/api/v1${path}`).set('Authorization', `Bearer ${t[who]}`).send(body),
  });
  const data = <T>(res: request.Response) => (res.body as { data: T }).data;
  const body = {
    title: '봄 캠페인 견적',
    // 줄 금액·합계는 보내지 않는다: 서버가 수량 × 단가로 센다 (모르는 칸은 400)
    items: [
      { name: 'AI 시안 제작', qty: 12, unitPriceKrw: 120 },
      { name: '촬영 1일', qty: 1, unitPriceKrw: 500_000 },
    ],
    note: '촬영은 하루 기준이에요.',
    vatIncluded: false,
  };

  async function newProject(title: string): Promise<string> {
    const pid = data<{ id: string }>(
      await api('owner')
        .post(`/workspaces/${wid}/projects`, {
          title,
          clientName: '광고주',
          assigneeIds: [users.member.publicId],
        })
        .expect(201),
    ).id;
    const row = await prisma.project.findUniqueOrThrow({ where: { publicId: pid } });
    await prisma.projectMember.create({
      data: { projectId: row.id, userId: users.client.id, role: 'CLIENT' },
    });
    return pid;
  }

  beforeAll(async () => {
    const { AppModule } = await import('../src/app.module');
    const { setupApp } = await import('../src/app.setup');
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication<NestExpressApplication>();
    setupApp(app);
    await app.init();
    http = app.getHttpServer();
    prisma = app.get(PrismaService);
    jest.spyOn(MailService.prototype, 'send').mockImplementation(() => Promise.resolve());
    const auth = app.get(AuthService);
    for (const who of ['owner', 'member', 'client'] as Who[]) {
      const u = await prisma.user.create({
        data: {
          publicId: publicId(),
          email: `qte-${who}.${run}@example.com`,
          name: who,
          emailVerifiedAt: new Date(),
        },
      });
      users[who] = u;
      t[who] = (await auth.startSession(u, {})).accessToken;
    }
    wid = data<{ id: string }>(
      await api('owner').post('/workspaces', { name: 'qte', businessType: 'STUDIO' }).expect(201),
    ).id;
    const ws = await prisma.workspace.findUniqueOrThrow({ where: { publicId: wid } });
    await prisma.workspaceMember.create({
      data: { workspaceId: ws.id, userId: users.member.id, role: 'MEMBER' },
    });
  });

  afterAll(async () => {
    jest.restoreAllMocks();
    await app?.close();
  });

  it('팀(담당자)이 저장 → 금액은 서버 계산, 광고주는 보내기 전 null·쓰기 403 → 보내면 읽고 알림을 받는다', async () => {
    const pid = await newProject('견적');
    expect(
      data<Quote | null>(await api('member').get(`/projects/${pid}/quote`).expect(200)),
    ).toBeNull();
    const saved = data<Quote>(await api('member').put(`/projects/${pid}/quote`, body).expect(200));
    expect(saved.items.map((i) => i.amountKrw)).toEqual([1_440, 500_000]);
    expect(saved).toMatchObject({
      supplyKrw: 501_440,
      vatKrw: 50_144,
      totalKrw: 551_584,
      sentAt: null,
    });
    // 광고주: 보내기 전 초안은 없는 것과 같고, 쓰기·보내기는 403
    expect(
      data<Quote | null>(await api('client').get(`/projects/${pid}/quote`).expect(200)),
    ).toBeNull();
    await api('client').put(`/projects/${pid}/quote`, body).expect(403);
    await api('client').post(`/projects/${pid}/quote/send`).expect(403);

    const sent = data<Quote>(await api('member').post(`/projects/${pid}/quote/send`).expect(200));
    expect(sent.sentAt).not.toBeNull();
    expect(
      data<Quote>(await api('client').get(`/projects/${pid}/quote`).expect(200)),
    ).toMatchObject({
      title: '봄 캠페인 견적',
      totalKrw: 551_584,
    });
    const notes = data<{ type: string }[]>(
      await api('client').get('/me/notifications?size=50').expect(200),
    );
    expect(notes.some((n) => n.type === 'quote.sent')).toBe(true);

    // 보낸 뒤 고치면 광고주에게서 다시 숨긴다 (다시 보내야 보인다)
    await api('member')
      .put(`/projects/${pid}/quote`, { ...body, vatIncluded: true })
      .expect(200);
    expect(
      data<Quote | null>(await api('client').get(`/projects/${pid}/quote`).expect(200)),
    ).toBeNull();
    await api('member').post(`/projects/${pid}/quote/send`).expect(200);
    expect(
      data<Quote>(await api('client').get(`/projects/${pid}/quote`).expect(200)).totalKrw,
    ).toBe(501_440);
  });

  it('잘못된 항목은 400, 저장 전 보내기는 400, 보관된 프로젝트는 409', async () => {
    const pid = await newProject('검증');
    await api('owner').post(`/projects/${pid}/quote/send`).expect(400);
    await api('owner')
      .put(`/projects/${pid}/quote`, { ...body, items: [{ name: '', qty: 0, unitPriceKrw: -1 }] })
      .expect(400);
    await api('owner').put(`/projects/${pid}/quote`, body).expect(200);
    await api('owner').post(`/projects/${pid}/archive`).expect(200);
    await api('owner').put(`/projects/${pid}/quote`, body).expect(409);
    await api('owner').post(`/projects/${pid}/quote/send`).expect(409);
  });

  it('AI 비용: 팀만 보고(광고주 403), 생성이 없으면 0. 원가·대표 잔액은 매니저 이상에게만 (담당자에게는 null)', async () => {
    const pid = await newProject('비용');
    type Cost = {
      images: number;
      amountKrw: number | null;
      versions: unknown[];
      quota: unknown;
      costKrw: unknown;
      creditBalanceKrw: unknown;
    };
    const owner = data<Cost>(await api('owner').get(`/projects/${pid}/ai-cost`).expect(200));
    expect(owner).toMatchObject({ images: 0, amountKrw: 0, versions: [], costKrw: 0 });
    expect(owner.quota).not.toBeNull();
    expect(owner.creditBalanceKrw).not.toBeNull();
    const member = data<Cost>(await api('member').get(`/projects/${pid}/ai-cost`).expect(200));
    expect(member).toMatchObject({
      images: 0,
      amountKrw: null, // 담당자(MEMBER)에게는 금액도 숨긴다 (quote.service.ts aiCost)
      costKrw: null,
      quota: null,
      creditBalanceKrw: null,
      weeklyCredit: null,
    });
    await api('client').get(`/projects/${pid}/ai-cost`).expect(403);
  });
});
