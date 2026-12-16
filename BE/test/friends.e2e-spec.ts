// 친구·차단 풀기·접속 상태 e2e.
//   - UID로 친구 요청 → 받은 사람 수락(또는 서로 요청하면 바로 친구), 요청·수락 벨 알림
//   - 친구끼리는 같이 일하지 않아도 쪽지가 '요청' 칸을 거치지 않는다
//   - 막으면 친구가 끊기고 다시 요청할 수 없다. 막기를 풀면 묶음이 목록에 돌아온다
//   - 접속 상태: 신호(ping)로 활동·자리 비움, 숨기기를 켜면 남에게는 오프라인, 친구·동료가 아니면 아예 보이지 않는다
//   - 상태 글·알림 일시 중지
// 실행: npm run test:e2e   (MySQL·Redis 필요)
import { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types';
import { PrismaService } from '../src/core/infra/prisma/prisma.service';
import { AuthService } from '../src/domains/auth/auth.service';

const run = Date.now();
let seq = 0;
const pid = (tag = 'F') =>
  `01FR${tag}${String(run).slice(-12)}${String(++seq).padStart(9, '0')}`.slice(0, 26);

type Person = { id: bigint; publicId: string; uid: string; token: string };
type P = { userId: string };
type View = { state: string; status: { text: string } | null; dnd: boolean };
/** 응답 본문의 data (테스트에서 읽는 칸만 타입으로) */
type Data = {
  status: string;
  incoming: P[];
  outgoing: P[];
  friends: P[];
  request: string | null;
  threadId: string;
  items: { id: string }[];
  state: string;
  hidden: boolean;
};
const D = <T = Data>(res: request.Response) => (res.body as { data: T }).data;

describe('친구·접속 상태 (e2e)', () => {
  let app: NestExpressApplication;
  let http: App;
  let prisma: PrismaService;
  let auth: AuthService;

  async function person(name: string): Promise<Person> {
    const u = await prisma.user.create({
      data: {
        publicId: pid('U'),
        email: `fr-${name}.${run}.${seq}@example.com`,
        name,
        emailVerifiedAt: new Date(),
      },
    });
    return {
      id: u.id,
      publicId: u.publicId,
      uid: u.uid,
      token: (await auth.startSession(u, {})).accessToken,
    };
  }
  const as = (p: Person) => ({ Authorization: `Bearer ${p.token}` });
  const friendReq = (from: Person, to: Person) =>
    request(http).post('/api/v1/me/friends').set(as(from)).send({ uid: to.uid });
  const lookup = (viewer: Person, ...who: Person[]) =>
    request(http)
      .post('/api/v1/me/presence/lookup')
      .set(as(viewer))
      .send({ userIds: who.map((w) => w.publicId) });
  const ping = (p: Person, idle: boolean) =>
    request(http).post('/api/v1/me/presence/ping').set(as(p)).send({ idle }).expect(200);

  beforeAll(async () => {
    const { AppModule } = await import('../src/app.module');
    const { setupApp } = await import('../src/app.setup');
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication<NestExpressApplication>();
    setupApp(app);
    await app.init();
    http = app.getHttpServer();
    prisma = app.get(PrismaService);
    auth = app.get(AuthService);
  });

  afterAll(async () => {
    await app?.close();
  });

  it('요청 → 수락하면 친구, 벨 알림, 친구끼리는 쪽지 요청 칸을 거치지 않는다', async () => {
    const a = await person('a');
    const b = await person('b');
    expect(D(await friendReq(a, b).expect(200)).status).toBe('pending');
    // 같은 요청을 또 보내도 그대로
    expect(D(await friendReq(a, b).expect(200)).status).toBe('pending');
    expect(
      await prisma.notification.count({ where: { userId: b.id, type: 'friend.request' } }),
    ).toBe(1);
    const bl = D(await request(http).get('/api/v1/me/friends').set(as(b)).expect(200));
    expect(bl.incoming.map((p) => p.userId)).toEqual([a.publicId]);
    const al = D(await request(http).get('/api/v1/me/friends').set(as(a)).expect(200));
    expect(al.outgoing.map((p) => p.userId)).toEqual([b.publicId]);

    await request(http).post(`/api/v1/me/friends/${a.publicId}/accept`).set(as(b)).expect(200);
    expect(
      await prisma.notification.count({ where: { userId: a.id, type: 'friend.accepted' } }),
    ).toBe(1);
    const after = D(await request(http).get('/api/v1/me/friends').set(as(a)).expect(200));
    expect(after.friends.map((p) => p.userId)).toEqual([b.publicId]);

    // 같이 일하지 않아도 친구면 보통 묶음
    const t = D(
      await request(http)
        .post('/api/v1/me/messages/threads')
        .set(as(a))
        .send({ uid: b.uid })
        .expect(200),
    );
    expect(t.request).toBeNull();
  });

  it('서로 요청하면 바로 친구, 끊기는 행을 지운다', async () => {
    const a = await person('a2');
    const b = await person('b2');
    await friendReq(a, b).expect(200);
    expect(D(await friendReq(b, a).expect(200)).status).toBe('friends');
    await request(http).delete(`/api/v1/me/friends/${a.publicId}`).set(as(b)).expect(200);
    expect(D(await request(http).get('/api/v1/me/friends').set(as(a)).expect(200)).friends).toEqual(
      [],
    );
  });

  it('막으면 친구가 끊기고 요청할 수 없다, 막기를 풀면 쪽지 묶음이 돌아온다', async () => {
    const a = await person('a3');
    const b = await person('b3');
    await friendReq(a, b).expect(200);
    await request(http).post(`/api/v1/me/friends/${a.publicId}/accept`).set(as(b)).expect(200);
    const t = D(
      await request(http)
        .post('/api/v1/me/messages/threads')
        .set(as(a))
        .send({ uid: b.uid })
        .expect(200),
    ).threadId;
    await request(http)
      .post(`/api/v1/me/messages/threads/${t}`)
      .set(as(b))
      .send({ text: '안녕' })
      .expect(201);

    await request(http)
      .post('/api/v1/me/messages/blocks')
      .set(as(a))
      .send({ userId: b.publicId })
      .expect(200);
    expect(
      await prisma.friendship.count({ where: { OR: [{ userAId: a.id }, { userBId: a.id }] } }),
    ).toBe(0);
    await friendReq(b, a).expect(403);
    const hidden = D(await request(http).get('/api/v1/me/messages/threads').set(as(a)).expect(200));
    expect(hidden.items.map((i) => i.id)).not.toContain(t);
    const blocks = D<P[]>(
      await request(http).get('/api/v1/me/messages/blocks').set(as(a)).expect(200),
    );
    expect(blocks.map((p) => p.userId)).toEqual([b.publicId]);

    await request(http).delete(`/api/v1/me/messages/blocks/${b.publicId}`).set(as(a)).expect(200);
    const back = D(await request(http).get('/api/v1/me/messages/threads').set(as(a)).expect(200));
    expect(back.items.map((i) => i.id)).toContain(t);
  });

  it('친구 요청 횟수 제한 (1분 5개, 동시에 보내도 넘지 않는다)', async () => {
    const a = await person('spam');
    const targets = await Promise.all([1, 2, 3, 4, 5, 6, 7].map((i) => person(`t${i}`)));
    const res = await Promise.all(targets.map((t) => friendReq(a, t)));
    expect(res.filter((r) => r.status === 200)).toHaveLength(5);
    expect(res.filter((r) => r.status === 429)).toHaveLength(2);
  });

  it('접속 상태: 친구에게만 보이고, 신호로 활동·자리 비움, 숨기면 오프라인', async () => {
    const a = await person('pa');
    const b = await person('pb');
    const stranger = await person('ps');
    await friendReq(a, b).expect(200);
    await request(http).post(`/api/v1/me/friends/${a.publicId}/accept`).set(as(b)).expect(200);

    // 신호 전: 오프라인. 모르는 사람에게는 아예 없다
    expect(D<Record<string, View>>(await lookup(b, a).expect(200))[a.publicId].state).toBe(
      'offline',
    );
    expect(
      D<Record<string, View>>(await lookup(stranger, a).expect(200))[a.publicId],
    ).toBeUndefined();

    await ping(a, false);
    expect(D<Record<string, View>>(await lookup(b, a).expect(200))[a.publicId].state).toBe(
      'active',
    );

    // 직접 자리 비움 + 상태 글 + 알림 일시 중지
    await request(http)
      .patch('/api/v1/me/presence')
      .set(as(a))
      .send({
        away: true,
        status: { emoji: '🎬', text: '촬영 중', clear: '1h' },
        dnd: { for: '30m' },
      })
      .expect(200);
    const v = D<Record<string, View>>(await lookup(b, a).expect(200))[a.publicId];
    expect(v.state).toBe('away');
    expect(v.status?.text).toBe('촬영 중');
    expect(v.dnd).toBe(true);

    // 숨기기: 남에게는 오프라인·상태 글 없음, 나에게는 실제 상태
    await request(http)
      .patch('/api/v1/me/presence')
      .set(as(a))
      .send({ hidden: true, away: false })
      .expect(200);
    const hiddenView = D<Record<string, View>>(await lookup(b, a).expect(200))[a.publicId];
    expect(hiddenView).toEqual({ state: 'offline', status: null, dnd: false, dndUntil: null });
    const mine = D(await request(http).get('/api/v1/me/presence').set(as(a)).expect(200));
    expect(mine.state).toBe('active');
    expect(mine.hidden).toBe(true);

    // 잘못된 직접 지정 시각
    await request(http)
      .patch('/api/v1/me/presence')
      .set(as(a))
      .send({ dnd: { for: 'custom', until: '2000-01-01T00:00:00Z' } })
      .expect(400);
  });
  it('사람 카드: 친구·동료·쪽지 상대만 보고(아니면 404), 같이 있는 곳만, 막으면 404', async () => {
    const a = await person('card-a');
    const b = await person('card-b');
    const card = (viewer: Person, who: Person) =>
      request(http).get(`/api/v1/me/people/${who.publicId}/card`).set(as(viewer));
    await card(a, b).expect(404); // 모르는 사이
    await card(a, { ...b, publicId: '01NOPE000000000000000000000' }).expect(404);
    type Card = {
      friend: string;
      bio: string | null;
      uid: string;
      shared: { workspaces: unknown[] };
    };
    expect(D<Card>(await card(a, a).expect(200)).friend).toBe('self');

    await prisma.user.update({ where: { id: b.id }, data: { bio: '소개 글' } });
    await friendReq(a, b).expect(200);
    await card(a, b).expect(404); // 요청만으로는 아직 아니다
    await request(http).post(`/api/v1/me/friends/${a.publicId}/accept`).set(as(b)).expect(200);
    const c = D<Card>(await card(a, b).expect(200));
    expect(c).toMatchObject({ friend: 'friends', bio: '소개 글', uid: b.uid });
    expect(c.shared.workspaces).toEqual([]); // 같이 있는 작업실이 없으면 비어 있다
    expect(JSON.stringify(c)).not.toContain('@example.com'); // 이메일은 내보내지 않는다

    await prisma.userBlock.create({ data: { blockerId: b.id, blockedId: a.id } });
    await card(a, b).expect(404);
    await request(http).get(`/api/v1/me/people/${b.publicId}/card`).expect(401);
  });
});
