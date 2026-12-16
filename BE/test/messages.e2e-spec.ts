// 사용자 사이 쪽지·차단·신고·알림 지우기 e2e.
//   - 같이 일하지 않는 사람은 UID로 '쪽지 요청'을 연다: 수락 전 1개만, 받는 사람은 수락·거절, 거절하면 더 못 보낸다
//   - 보내기·읽음·안 읽은 묶음 수, 받는 사람 벨 알림은 묶음에서 처음 안 읽은 쪽지일 때만
//   - 막으면 서로 보낼 수 없고, 막은 사람 목록에서 묶음이 사라진다
//   - 1분 20개 보내기 제한 (429)
//   - 신고: 받은 쪽지만, 운영자 보기는 신고된 쪽지와 앞뒤 5개뿐 (MessageService.reportContext)
//   - 알림 지우기: 내 것만, 읽은 것 모두 지우기
// 관리자 HTTP 역할 확인(신고 화면)은 관리자 앱 e2e 묶음이 아니라 여기서는 서비스로 본다.
// 실행: npm run test:e2e   (MySQL·Redis 필요)
import { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types';
import { PrismaService } from '../src/core/infra/prisma/prisma.service';
import { AuthService } from '../src/domains/auth/auth.service';
import { MessageService } from '../src/domains/messages/message.service';

const run = Date.now();
let seq = 0;
const pid = (tag = 'M') =>
  `01DM${tag}${String(run).slice(-12)}${String(++seq).padStart(9, '0')}`.slice(0, 26);

type Person = { id: bigint; publicId: string; uid: string; token: string };
/** 응답 본문의 data (테스트에서 읽는 칸만 타입으로) */
type Data = {
  threadId: string;
  id: string;
  unreadThreads: number;
  requests: number;
  request: 'incoming' | 'outgoing' | null;
  deleted: number;
  nextCursor: string | null;
  items: {
    id: string;
    unread: number;
    text: string | null;
    state: string;
    request: 'incoming' | 'outgoing' | null;
  }[];
};
const D = (res: request.Response) => (res.body as { data: Data }).data;

describe('쪽지 (e2e)', () => {
  let app: NestExpressApplication;
  let http: App;
  let prisma: PrismaService;
  let auth: AuthService;
  let messages: MessageService;
  const users: bigint[] = [];

  async function person(name: string): Promise<Person> {
    const u = await prisma.user.create({
      data: {
        publicId: pid('U'),
        email: `dm-${name}.${run}.${seq}@example.com`,
        name,
        emailVerifiedAt: new Date(),
      },
    });
    users.push(u.id);
    return {
      id: u.id,
      publicId: u.publicId,
      uid: u.uid,
      token: (await auth.startSession(u, {})).accessToken,
    };
  }
  async function workspace(members: Person[]) {
    await prisma.workspace.create({
      data: {
        publicId: pid('W'),
        name: `dm-ws-${seq}`,
        businessType: 'STUDIO',
        createdById: members[0].id,
        members: {
          create: members.map((m, i) => ({
            userId: m.id,
            role: i === 0 ? ('OWNER' as const) : ('MEMBER' as const),
          })),
        },
      },
    });
  }
  const as = (p: Person) => ({ Authorization: `Bearer ${p.token}` });
  const open = (from: Person, body: object) =>
    request(http).post('/api/v1/me/messages/threads').set(as(from)).send(body);
  const send = (from: Person, thread: string, text: string) =>
    request(http).post(`/api/v1/me/messages/threads/${thread}`).set(as(from)).send({ text });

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
    messages = app.get(MessageService);
  });

  afterAll(async () => {
    const threads = await prisma?.directThread.findMany({
      where: { OR: [{ userAId: { in: users } }, { userBId: { in: users } }] },
      select: { id: true },
    });
    const tids = (threads ?? []).map((t) => t.id);
    await prisma?.messageReport.deleteMany({ where: { threadId: { in: tids } } });
    await prisma?.directMessage.deleteMany({ where: { threadId: { in: tids } } });
    await prisma?.directThread.deleteMany({ where: { id: { in: tids } } });
    await prisma?.userBlock.deleteMany({
      where: { OR: [{ blockerId: { in: users } }, { blockedId: { in: users } }] },
    });
    await app?.close();
  });

  it('같은 작업실이면 바로 보통 묶음으로 보내고 읽는다', async () => {
    const a = await person('a');
    const b = await person('b');
    const stranger = await person('c');
    await workspace([a, b]);
    const contacts = await request(http).get('/api/v1/me/messages/contacts').set(as(a)).expect(200);
    expect((contacts.body as { data: { userId: string }[] }).data.map((c) => c.userId)).toContain(
      b.publicId,
    );

    const t = D(await open(a, { uid: b.uid }).expect(200)).threadId;
    await send(a, t, '  안녕하세요  ').expect(201);
    await send(a, t, '두 번째').expect(201);
    // 받는 사람: 안 읽은 묶음 1, 벨 알림은 묶음당 하나
    const list = await request(http).get('/api/v1/me/messages/threads').set(as(b)).expect(200);
    expect(D(list).unreadThreads).toBe(1);
    expect(D(list).items[0].unread).toBe(2);
    expect(await prisma.notification.count({ where: { userId: b.id, type: 'dm.received' } })).toBe(
      1,
    );
    const msgs = await request(http).get(`/api/v1/me/messages/threads/${t}`).set(as(b)).expect(200);
    expect(D(msgs).items.map((m) => m.text)).toEqual(['안녕하세요', '두 번째']);
    const read = await request(http)
      .post(`/api/v1/me/messages/threads/${t}/read`)
      .set(as(b))
      .expect(200);
    expect(D(read).unreadThreads).toBe(0);
    // 남의 묶음은 404
    await request(http).get(`/api/v1/me/messages/threads/${t}`).set(as(stranger)).expect(404);
  });

  it('묶음 목록은 cursor로 나눠 받고, 배지 숫자는 페이지와 관계없이 전체 기준', async () => {
    const me = await person('pg');
    const peers = [await person('p1'), await person('p2'), await person('p3')];
    await workspace([me, ...peers]);
    for (const p of peers) {
      const t = D(await open(p, { uid: me.uid }).expect(200)).threadId;
      await send(p, t, '안녕').expect(201);
    }
    const page = (q: string) =>
      request(http).get(`/api/v1/me/messages/threads${q}`).set(as(me)).expect(200);
    const first = D(await page('?limit=2'));
    expect(first.items).toHaveLength(2);
    expect(first.unreadThreads).toBe(3);
    expect(typeof first.nextCursor).toBe('string');
    const second = D(await page(`?limit=2&cursor=${encodeURIComponent(first.nextCursor!)}`));
    expect(second.items).toHaveLength(1);
    expect(second.nextCursor).toBeNull();
    expect(second.unreadThreads).toBe(3);
    const seen = [...first.items, ...second.items].map((x) => x.id);
    expect(new Set(seen).size).toBe(3);
    // 모양이 틀린 표·남의 묶음 표는 400
    await request(http).get('/api/v1/me/messages/threads?cursor=bad').set(as(me)).expect(400);
  });

  it('같이 일하지 않는 사람은 UID로 쪽지 요청: 수락 전 1개만, 수락하면 보통 묶음', async () => {
    const a = await person('ra');
    const b = await person('rb');
    const opened = D(await open(a, { uid: b.uid }).expect(200));
    expect(opened.request).toBe('outgoing');
    const t = opened.threadId;
    // 받는 사람: 쪽지가 오기 전에는 요청이 보이지 않는다
    let list = D(await request(http).get('/api/v1/me/messages/threads').set(as(b)).expect(200));
    expect(list.requests).toBe(0);
    await send(a, t, '안녕하세요, 촬영 문의드려요').expect(201);
    // 수락 전 두 번째는 막힌다
    expect((await send(a, t, '또')).status).toBe(403);
    list = D(await request(http).get('/api/v1/me/messages/threads').set(as(b)).expect(200));
    expect(list.requests).toBe(1);
    expect(list.unreadThreads).toBe(0); // 요청은 쪽지 아이콘 숫자에 넣지 않는다
    expect(list.items.find((x) => x.id === t)?.request).toBe('incoming');
    // 받는 사람이 수락하면 보통 묶음
    const acc = D(
      await request(http).post(`/api/v1/me/messages/threads/${t}/accept`).set(as(b)).expect(200),
    );
    expect(acc.request).toBeNull();
    await send(a, t, '감사합니다').expect(201);
    await send(a, t, '자료 보내 드릴게요').expect(201);
  });

  it('받은 요청에 답장하면 수락, 거절하면 목록에서 사라지고 보낸 사람은 못 보낸다', async () => {
    const a = await person('da');
    const b = await person('db');
    const c = await person('dc');
    // a → b: 답장 = 수락
    const t1 = D(await open(a, { uid: b.uid }).expect(200)).threadId;
    await send(a, t1, '첫 쪽지').expect(201);
    await send(b, t1, '네 반가워요').expect(201);
    await send(a, t1, '이어서').expect(201);
    // c → b: 거절
    const t2 = D(await open(c, { uid: b.uid }).expect(200)).threadId;
    await send(c, t2, '광고 안내').expect(201);
    await request(http).post(`/api/v1/me/messages/threads/${t2}/decline`).set(as(b)).expect(200);
    const list = D(await request(http).get('/api/v1/me/messages/threads').set(as(b)).expect(200));
    expect(list.items.some((x) => x.id === t2)).toBe(false);
    expect(list.requests).toBe(0);
    expect((await send(c, t2, '다시')).status).toBe(403);
    // 보낸 요청이 아닌 묶음은 거절할 수 없다
    expect(
      (await request(http).post(`/api/v1/me/messages/threads/${t1}/decline`).set(as(b))).status,
    ).toBe(409);
  });

  it('막으면 서로 보낼 수 없고, 막은 사람 목록에서 사라진다', async () => {
    const a = await person('ba');
    const b = await person('bb');
    await workspace([a, b]);
    const t = D(await open(a, { userId: b.publicId }).expect(200)).threadId;
    await send(a, t, '첫 쪽지').expect(201);
    await request(http)
      .post('/api/v1/me/messages/blocks')
      .set(as(b))
      .send({ userId: a.publicId })
      .expect(200);
    expect((await send(a, t, '또')).status).toBe(403);
    expect((await send(b, t, '나도')).status).toBe(403);
    const list = await request(http).get('/api/v1/me/messages/threads').set(as(b)).expect(200);
    expect(D(list).items.some((x) => x.id === t)).toBe(false);
    await request(http).delete(`/api/v1/me/messages/blocks/${a.publicId}`).set(as(b)).expect(200);
    await send(a, t, '다시').expect(201);
  });

  it('최근 50개가 거절한 요청이어도 그 뒤의 보통 묶음이 목록과 숫자에 나온다', async () => {
    const b = await person('fb');
    const friend = await person('ff');
    const old = new Date(Date.now() - 60_000);
    // 오래된 보통 묶음 하나 (안 읽은 쪽지 1개)
    const pair = (x: bigint, y: bigint) =>
      x < y ? { userAId: x, userBId: y } : { userAId: y, userBId: x };
    const normal = await prisma.directThread.create({
      data: { publicId: pid('T'), ...pair(b.id, friend.id), lastAt: old },
    });
    await prisma.directMessage.create({
      data: {
        publicId: pid('D'),
        threadId: normal.id,
        senderId: friend.id,
        body: '오래된 쪽지',
        createdAt: old,
      },
    });
    // 그보다 최근의 거절한 요청 50개
    for (let i = 0; i < 50; i++) {
      const s = await prisma.user.create({
        data: { publicId: pid('U'), email: `dm-fs${i}.${run}.${seq}@example.com`, name: 'fs' },
      });
      users.push(s.id);
      const t = await prisma.directThread.create({
        data: {
          publicId: pid('T'),
          ...pair(b.id, s.id),
          requestTo: b.id,
          requestDeclinedAt: new Date(),
        },
      });
      await prisma.directMessage.create({
        data: { publicId: pid('D'), threadId: t.id, senderId: s.id, body: '요청' },
      });
    }
    const list = D(await request(http).get('/api/v1/me/messages/threads').set(as(b)).expect(200));
    expect(list.items.map((x) => x.id)).toEqual([normal.publicId]);
    expect(list.items[0].unread).toBe(1);
    expect(list.unreadThreads).toBe(1);
    expect(list.requests).toBe(0);
  });

  it('1분에 20개를 넘게 보내면 429', async () => {
    const a = await person('ra');
    const b = await person('rb');
    await workspace([a, b]);
    const t = D(await open(a, { userId: b.publicId }).expect(200)).threadId;
    const thread = await prisma.directThread.findUniqueOrThrow({ where: { publicId: t } });
    await prisma.directMessage.createMany({
      data: Array.from({ length: 20 }, (_, i) => ({
        publicId: pid(`R${i}`),
        threadId: thread.id,
        senderId: a.id,
        body: `x${i}`,
      })),
    });
    expect((await send(a, t, '스물한 번째')).status).toBe(429);
  });

  it('같은 순간에 많이 보내도 1분 20개를 넘지 않는다 (보낸 사람 행 잠금)', async () => {
    const a = await person('ca');
    const b = await person('cb');
    await workspace([a, b]);
    const t = D(await open(a, { userId: b.publicId }).expect(200)).threadId;
    // 이미 18개를 보낸 상태에서 동시에 6개: 잠금이 없으면 모두 "18개"로 세어 6개가 다 들어갔다
    const thread = await prisma.directThread.findUniqueOrThrow({ where: { publicId: t } });
    await prisma.directMessage.createMany({
      data: Array.from({ length: 18 }, (_, i) => ({
        publicId: pid(`C${i}`),
        threadId: thread.id,
        senderId: a.id,
        body: `y${i}`,
      })),
    });
    const res = await Promise.all(Array.from({ length: 6 }, (_, i) => send(a, t, `동시 ${i}`)));
    expect(res.filter((r) => r.status === 200 || r.status === 201)).toHaveLength(2);
    expect(res.filter((r) => r.status === 429)).toHaveLength(4);
    expect(
      await prisma.directMessage.count({ where: { threadId: thread.id, senderId: a.id } }),
    ).toBe(20);
  });

  it('지운 쪽지는 본문 없이 남고, 신고는 받은 쪽지만, 운영자는 앞뒤 5개만 본다', async () => {
    const a = await person('sa');
    const b = await person('sb');
    await workspace([a, b]);
    const t = D(await open(a, { userId: b.publicId }).expect(200)).threadId;
    const ids: string[] = [];
    for (let i = 0; i < 12; i++) ids.push(D(await send(a, t, `쪽지 ${i}`).expect(201)).id);
    const bad = ids[6];
    // 보낸 사람은 자기 쪽지를 신고할 수 없다 (404)
    await request(http)
      .post(`/api/v1/me/messages/${bad}/report`)
      .set(as(a))
      .send({ reason: 'SPAM' })
      .expect(404);
    await request(http)
      .post(`/api/v1/me/messages/${bad}/report`)
      .set(as(b))
      .send({ reason: 'ABUSE', memo: '욕설', block: true })
      .expect(200);
    const report = await prisma.messageReport.findFirstOrThrow({ where: { reporterId: b.id } });
    expect(report.snapshot).toBe('쪽지 6');
    // 보낸 사람이 지워도 사본은 남는다
    await request(http).delete(`/api/v1/me/messages/${bad}`).set(as(a)).expect(200);
    const ctx = await messages.reportContext(report.publicId);
    expect(ctx.messages).toHaveLength(11); // 앞 5 + 신고 1 + 뒤 5 (12개 중 맨 끝 하나는 범위 밖)
    expect(ctx.messages.find((m) => 'reported' in m)?.text).toBe('쪽지 6');
    expect(ctx.messages.map((m) => m.text)).not.toContain('쪽지 0');
    // 막기도 함께 됐다
    expect(await prisma.userBlock.count({ where: { blockerId: b.id, blockedId: a.id } })).toBe(1);
    const after = await request(http)
      .get(`/api/v1/me/messages/threads/${t}`)
      .set(as(a))
      .expect(200);
    expect(D(after).items.find((m) => m.id === bad)).toMatchObject({
      state: 'deleted',
      text: null,
    });
  });

  it('알림 지우기: 내 것만, 읽은 것 모두', async () => {
    const a = await person('na');
    const other = await person('nb');
    const mk = (userId: bigint, readAt: Date | null) =>
      prisma.notification.create({
        data: { publicId: pid('N'), userId, type: 'admin.message', payload: {}, readAt },
      });
    const read1 = await mk(a.id, new Date());
    const unread1 = await mk(a.id, null);
    const theirs = await mk(other.id, new Date());
    // 남의 알림 id로 지우면 아무것도 안 지운다
    const r0 = await request(http)
      .delete(`/api/v1/me/notifications/${theirs.publicId}`)
      .set(as(a))
      .expect(200);
    expect(D(r0).deleted).toBe(0);
    const r1 = await request(http)
      .delete(`/api/v1/me/notifications/${unread1.publicId}`)
      .set(as(a))
      .expect(200);
    expect(D(r1)).toEqual({ unread: 0, deleted: 1 });
    await mk(a.id, null);
    const r2 = await request(http)
      .post('/api/v1/me/notifications/clear-read')
      .set(as(a))
      .expect(200);
    expect(D(r2)).toEqual({ unread: 1, deleted: 1 });
    expect(await prisma.notification.count({ where: { publicId: read1.publicId } })).toBe(0);
    expect(await prisma.notification.count({ where: { publicId: theirs.publicId } })).toBe(1);
  });
});
