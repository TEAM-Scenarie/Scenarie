// 사이트 공지 e2e (사용자 쪽): 관리자가 쓴 공지가 받는 판·기간·켜짐에 맞는 사람에게만 보이는지, '다시 보지 않기'가 서버에 남는지,
// 닫을 수 없는 공지는 400인지, 공지 그림은 로그인 없이 받는지. 쓰기·고치기·지우기와 역할 확인은 admin-ops.e2e-spec.ts.
// 공지는 관리자 행(created_by)을 가리켜 관리자 e2e 잠금을 잡고 관리자를 만든다 (admin-auth가 관리자를 모두 지울 때 부딪치지 않게).
// 실행: npm run test:e2e   (MySQL·Redis 필요)
import { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types';
import { PrismaService } from '../src/core/infra/prisma/prisma.service';
import { AuthService } from '../src/domains/auth/auth.service';
import { adminLock, createAdmin, LOCK_WAIT_MS } from './admin-login';

const run = Date.now();
let seq = 0;
const publicId = (tag = 'N') =>
  `01SN${tag}${String(run).slice(-12)}${String(++seq).padStart(9, '0')}`.slice(0, 26);
const DAY = 86_400_000;

type Person = { id: bigint; token: string };
type View = {
  id: string;
  title: string;
  dismissible: boolean;
  embeds: object[];
  cta: object | null;
};

describe('사이트 공지 (e2e)', () => {
  let app: NestExpressApplication;
  let http: App;
  let prisma: PrismaService;
  let auth: AuthService;
  let unlock: () => Promise<void>;
  let adminId: bigint;
  const made: string[] = [];

  const list = async (who: Person, place = '') =>
    (
      (
        await request(http)
          .get(`/api/v1/me/site-notices${place}`)
          .set('Authorization', `Bearer ${who.token}`)
          .expect(200)
      ).body as { data: View[] }
    ).data;
  // 이 파일이 만든 공지 중 only에 든 것만 (앞 테스트의 '모두에게' 공지가 섞이지 않게)
  const ids = async (who: Person, only: string[]) =>
    (await list(who)).map((n) => n.id).filter((id) => only.includes(id));

  async function person(name: string, edition?: 'PRO'): Promise<Person> {
    const u = await prisma.user.create({
      data: {
        publicId: publicId('U'),
        email: `sn-${name}.${run}.${seq}@example.com`,
        name,
        emailVerifiedAt: new Date(),
      },
    });
    if (edition)
      await prisma.accountLicense.create({
        data: {
          userId: u.id,
          edition,
          source: 'KEY',
          startsAt: new Date(Date.now() - DAY),
          endsAt: new Date(Date.now() + 30 * DAY),
        },
      });
    return { id: u.id, token: (await auth.startSession(u, {})).accessToken };
  }

  async function notice(
    data: Partial<{
      audience: string[];
      startsAt: Date;
      endsAt: Date;
      active: boolean;
      dismissible: boolean;
      priority: number;
      display: 'BANNER' | 'HOME_TAB';
    }>,
  ) {
    const id = publicId();
    await prisma.siteNotice.create({
      data: {
        publicId: id,
        title: `공지 ${id}`,
        body: '본문',
        audience: [],
        embeds: [],
        createdById: adminId,
        ...data,
      },
    });
    made.push(id);
    return id;
  }

  beforeAll(async () => {
    unlock = await adminLock();
    const { AppModule } = await import('../src/app.module');
    const { setupApp } = await import('../src/app.setup');
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication<NestExpressApplication>();
    setupApp(app);
    await app.init();
    http = app.getHttpServer();
    prisma = app.get(PrismaService);
    auth = app.get(AuthService);
    const a = await createAdmin(prisma, 'OPS', { tag: 'sn' });
    adminId = (await prisma.adminUser.findUniqueOrThrow({ where: { publicId: a.publicId } })).id;
  }, LOCK_WAIT_MS);

  afterAll(async () => {
    await prisma?.siteNotice.deleteMany({ where: { publicId: { in: made } } });
    await app?.close();
    await unlock?.();
  });

  it('받는 판·기간·켜짐에 맞는 공지만, 중요도 높은 것부터', async () => {
    const free = await person('free');
    const pro = await person('pro', 'PRO');
    const all = await notice({ priority: 1 });
    const freeOnly = await notice({ audience: ['FREE'], priority: 9 });
    const proOnly = await notice({ audience: ['PRO', 'MAX'] });
    await notice({ active: false });
    await notice({ startsAt: new Date(Date.now() + DAY) }); // 아직 시작 전
    await notice({ endsAt: new Date(Date.now() - 1000) }); // 이미 끝남
    const mine = [...made];
    expect(await ids(free, mine)).toEqual([freeOnly, all]);
    expect(await ids(pro, mine)).toEqual([all, proOnly]); // 중요도 1 > 0
  });

  it('다시 보지 않기는 서버에 남고, 닫을 수 없는 공지는 400, 없는 공지는 404', async () => {
    const me = await person('dismiss');
    const a = await notice({});
    const locked = await notice({ dismissible: false });
    const post = (id: string) =>
      request(http)
        .post(`/api/v1/me/site-notices/${id}/dismiss`)
        .set('Authorization', `Bearer ${me.token}`);
    await post(a).expect(204);
    await post(a).expect(204); // 두 번 눌러도 그대로
    await post(locked).expect(400);
    await post('01NOPE000000000000000000000').expect(404);
    expect(await ids(me, [a, locked])).toEqual([locked]);
    await request(http).get('/api/v1/me/site-notices').expect(401);
  });

  it('홈 공지 탭(HOME_TAB)은 ?place=home 목록에만, 닫아도 남고 띠·창 목록에는 안 나온다', async () => {
    const me = await person('hometab');
    const tab = await notice({ display: 'HOME_TAB' });
    const banner = await notice({});
    const only = [tab, banner];
    expect(await ids(me, only)).toEqual([banner]);
    const home = (await list(me, '?place=home')).filter((n) => only.includes(n.id));
    expect(home.map((n) => n.id)).toEqual([tab]);
    expect(home[0]).toHaveProperty('postedOn', expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/));
    await request(http)
      .post(`/api/v1/me/site-notices/${tab}/dismiss`)
      .set('Authorization', `Bearer ${me.token}`)
      .expect(204);
    expect((await list(me, '?place=home')).map((n) => n.id)).toContain(tab); // 탭은 지난 공지를 다시 읽는 곳
  });

  it('공지 그림은 지금 보이는 공지에 붙은 것만 로그인 없이 받는다 (끈 공지·안 붙인 그림은 404)', async () => {
    const bytes = new Uint8Array(Buffer.from('RIFF0000WEBPVP8 '));
    const live = await notice({});
    const off = await notice({ active: false });
    const noticeId = async (pub: string) =>
      (await prisma.siteNotice.findUniqueOrThrow({ where: { publicId: pub } })).id;
    const shown = await prisma.siteNoticeImage.create({
      data: { publicId: publicId('I'), data: bytes, noticeId: await noticeId(live) },
    });
    const hidden = await prisma.siteNoticeImage.create({
      data: { publicId: publicId('I'), data: bytes, noticeId: await noticeId(off) },
    });
    const loose = await prisma.siteNoticeImage.create({
      data: { publicId: publicId('I'), data: bytes },
    });
    const res = await request(http).get(`/api/v1/site-notice-images/${shown.publicId}`).expect(200);
    expect(res.headers['content-type']).toContain('image/webp');
    expect(res.headers['cache-control']).toContain('public');
    await request(http).get(`/api/v1/site-notice-images/${hidden.publicId}`).expect(404);
    await request(http).get(`/api/v1/site-notice-images/${loose.publicId}`).expect(404);
    await request(http).get('/api/v1/site-notice-images/01NOPE000000000000000000000').expect(404);
    await prisma.siteNoticeImage.deleteMany({
      where: { id: { in: [shown.id, hidden.id, loose.id] } },
    });
  });
});
