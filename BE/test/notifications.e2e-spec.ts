// 앱 안 알림·실시간 신호(SSE) e2e (domains/notifications)
//   활동이 기록되면 다른 참여자에게 알림이 가고(본인 제외), 광고주에게는 광고주가 볼 수 있는 활동만 간다.
//   읽음 처리, 실시간 연결 티켓의 만료·위조 거절, /events 연결로 신호 받기.
import { get, IncomingMessage } from 'node:http';
import { AddressInfo } from 'node:net';
import { JwtService } from '@nestjs/jwt';
import { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types';
import { PrismaService } from '../src/core/infra/prisma/prisma.service';
import { ActivityLogService } from '../src/domains/activities/activity-log.service';
import { AuthService } from '../src/domains/auth/auth.service';

const run = Date.now();
let seq = 0;
const publicId = () => `01NTF${String(run).slice(-12)}${String(++seq).padStart(9, '0')}`;

interface Notification {
  id: string;
  type: string;
  actor: { userId: string; name: string } | null;
  project: { id: string; title: string } | null;
  workspace: { id: string; name: string } | null;
  payload: Record<string, unknown> | null;
  readAt: string | null;
}
interface Page {
  data: Notification[];
  meta: { page: number; size: number; total: number; unread: number };
}

describe('앱 안 알림·실시간 신호 (e2e)', () => {
  let app: NestExpressApplication;
  let http: App;
  let prisma: PrismaService;
  let port = 0;
  const who = ['owner', 'member', 'client'] as const;
  type Who = (typeof who)[number];
  const t = {} as Record<Who, string>;
  const users = {} as Record<Who, { id: bigint; publicId: string }>;
  let pid = '';
  let workspaceRowId = 0n;
  let projectRowId = 0n;

  const api = (w: Who) => ({
    get: (path: string) =>
      request(http).get(`/api/v1${path}`).set('Authorization', `Bearer ${t[w]}`),
    post: (path: string, body?: object) =>
      request(http).post(`/api/v1${path}`).set('Authorization', `Bearer ${t[w]}`).send(body),
  });
  const page = async (w: Who, query = '') =>
    (await api(w).get(`/me/notifications${query}`).expect(200)).body as Page;
  // 알림은 활동 기록에서 나온다. 화면 동작 없이 기록 한 건을 바로 남겨 받는 사람 규칙만 본다
  // (project.assignee_added = 팀 내부 활동, brief.saved·brief.confirmed = 광고주에게도 보이는 활동)
  const act = (w: Who, action: string) =>
    app.get(ActivityLogService).record(undefined, {
      workspaceId: workspaceRowId,
      projectId: projectRowId,
      actorId: users[w].id,
      action,
      targetType: 'project',
      targetId: projectRowId,
    });
  const errorCode = (res: request.Response) => (res.body as { error: { code: string } }).error.code;

  beforeAll(async () => {
    const { AppModule } = await import('../src/app.module');
    const { setupApp } = await import('../src/app.setup');
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication<NestExpressApplication>();
    setupApp(app);
    // /events는 응답이 끝나지 않는 스트림이라 실제 포트를 열어 node:http로 일부만 읽는다
    await app.listen(0);
    http = app.getHttpServer();
    port = (app.getHttpServer().address() as AddressInfo).port;
    prisma = app.get(PrismaService);
    const auth = app.get(AuthService);

    for (const w of who) {
      const u = await prisma.user.create({
        data: {
          publicId: publicId(),
          email: `ntf-${w}.${run}@example.com`,
          name: w,
          emailVerifiedAt: new Date(),
        },
      });
      users[w] = u;
      t[w] = (await auth.startSession(u, {})).accessToken;
    }
    const ws = (await api('owner').post('/workspaces', { name: 'ntf', businessType: 'STUDIO' }))
      .body as { data: { id: string } };
    const wsRow = await prisma.workspace.findUniqueOrThrow({ where: { publicId: ws.data.id } });
    await prisma.workspaceMember.create({
      data: { workspaceId: wsRow.id, userId: users.member.id, role: 'MEMBER' },
    });
    const p = (
      await api('owner').post(`/workspaces/${ws.data.id}/projects`, {
        title: '캔들 촬영',
        clientName: '빛솔',
        assigneeIds: [users.member.publicId],
      })
    ).body as { data: { id: string } };
    pid = p.data.id;
    const project = await prisma.project.findUniqueOrThrow({ where: { publicId: pid } });
    await prisma.projectMember.create({
      data: { projectId: project.id, userId: users.client.id, role: 'CLIENT' },
    });
    workspaceRowId = wsRow.id;
    projectRowId = project.id;

    // 준비 과정의 활동(담당자를 넣어 프로젝트 생성)도 담당자에게 알림이 된다. 확인한 뒤 비우고 시작한다
    expect((await page('member')).data.map((n) => n.type)).toEqual(['project.created']);
    await prisma.notification.deleteMany({
      where: { userId: { in: who.map((w) => users[w].id) } },
    });
  });

  afterAll(async () => {
    await app?.close();
  });

  it('활동이 기록되면 다른 참여자에게 알림이 가고, 본인과 광고주가 볼 수 없는 활동은 빠진다', async () => {
    // 팀 내부 활동: 작업실 OWNER는 받고, 한 담당자 본인·광고주는 받지 않는다
    await act('member', 'project.assignee_added');
    await act('member', 'project.assignee_added');
    expect((await page('member')).meta.total).toBe(0);
    expect((await page('client')).meta.total).toBe(0);

    const owner = await page('owner');
    expect(owner.meta).toMatchObject({ total: 2, unread: 2 });
    expect(owner.data[1]).toMatchObject({
      type: 'project.assignee_added',
      actor: { userId: users.member.publicId, name: 'member' },
      project: { id: pid, title: '캔들 촬영' },
      workspace: { name: 'ntf' },
      readAt: null,
    });

    // 광고주에게 보이는 활동은 광고주도 받는다. 광고주가 한 활동은 담당자·OWNER가 받는다
    await act('member', 'brief.saved');
    await act('client', 'brief.confirmed');
    expect((await page('client')).data.map((n) => n.type)).toEqual(['brief.saved']);
    expect((await page('member')).data.map((n) => n.actor?.userId)).toEqual([
      users.client.publicId,
    ]);
    expect((await page('owner')).meta.total).toBe(4);

    // 활동 기록도 같은 범위: 광고주에게는 팀 내부 활동이 보이지 않는다
    const feed = (await api('client').get(`/projects/${pid}/activities`).expect(200)).body as {
      data: { action: string }[];
    };
    expect(feed.data.map((a) => a.action)).not.toContain('project.assignee_added');
    expect(feed.data.map((a) => a.action)).toContain('brief.saved');
  });

  it('읽음 처리: 고른 것만 / 모두, ?unread=true는 안 읽은 것만', async () => {
    const before = await page('owner', '?unread=true');
    expect(before.meta.unread).toBe(4);
    const first = before.data[0].id;
    const res = await api('owner')
      .post('/me/notifications/read', { ids: [first] })
      .expect(200);
    expect(res.body).toEqual({ data: { unread: 3 } });
    // 남의 알림 ID는 건너뛴다 (광고주가 OWNER의 알림을 읽음 처리할 수 없다)
    const other = (await page('owner', '?unread=true')).data[0].id;
    await api('client')
      .post('/me/notifications/read', { ids: [other] })
      .expect(200);
    expect((await page('owner')).meta.unread).toBe(3);

    expect((await page('owner', '?unread=true')).data.map((n) => n.id)).not.toContain(first);
    await api('owner').post('/me/notifications/read', {}).expect(200);
    const after = await page('owner', '?unread=true');
    expect(after.meta).toMatchObject({ total: 0, unread: 0 });

    await api('owner').get('/me/notifications?unread=yes').expect(400);
    await api('owner')
      .post('/me/notifications/read', { ids: ['short'] })
      .expect(400);
  });

  it('프로젝트 알림 끄기: 끈 사람은 그 프로젝트 벨 알림을 받지 않고, 다시 켜면 받는다', async () => {
    const put = (muted: unknown) =>
      request(http)
        .put(`/api/v1/me/project-mutes/${pid}`)
        .set('Authorization', `Bearer ${t.owner}`)
        .send({ muted });
    const before = (await page('owner')).meta.total;
    const res = await put(true).expect(200);
    expect((res.body as { data: { mutedProjects: string[] } }).data.mutedProjects).toEqual([pid]);
    await act('member', 'project.assignee_added');
    expect((await page('owner')).meta.total).toBe(before);
    await put(true).expect(200); // 두 번 꺼도 하나
    await put(false).expect(200);
    await act('member', 'project.assignee_added');
    expect((await page('owner')).meta.total).toBe(before + 1);
    await api('owner').post('/me/notifications/read', {}).expect(200); // 다음 테스트(실시간)는 안 읽은 것 0에서 시작한다
    await put('yes').expect(400);
    await api('owner').get('/me/preferences').expect(200);
    await request(http)
      .put('/api/v1/me/project-mutes/short')
      .set('Authorization', `Bearer ${t.owner}`)
      .send({ muted: true })
      .expect(400);
  });
  it('실시간 연결 티켓: 위조·만료·로그인 토큰은 401', async () => {
    const ticket = (
      (await api('owner').post('/me/events/ticket').expect(200)).body as {
        data: { ticket: string; expiresIn: number };
      }
    ).data;
    expect(ticket.expiresIn).toBe(30);

    const events = (q: string) => request(http).get(`/api/v1/events${q}`);
    expect(errorCode(await events('').expect(401))).toBe('UNAUTHORIZED');
    await events('?ticket=garbage').expect(401);
    // 서명을 바꾼 티켓
    await events(`?ticket=${ticket.ticket.slice(0, -2)}xx`).expect(401);
    // 로그인 토큰은 대상(audience)이 달라 티켓으로 쓸 수 없다
    await events(`?ticket=${t.owner}`).expect(401);
    // 만료된 티켓 (같은 비밀키·대상으로 이미 지난 만료 시각)
    const jwt = app.get(JwtService);
    const { sid } = jwt.decode<{ sid: string }>(t.owner);
    const expired = await jwt.signAsync(
      { sub: users.owner.publicId, ver: 0, sid },
      { audience: 'scenarie-events', expiresIn: -10 },
    );
    await events(`?ticket=${expired}`).expect(401);
  });

  it('/events에 연결하면 ready 뒤에 새 알림·화면 갱신 신호를 받는다', async () => {
    const { ticket } = (
      (await api('owner').post('/me/events/ticket').expect(200)).body as {
        data: { ticket: string };
      }
    ).data;

    let text = '';
    let res: IncomingMessage | undefined;
    const waitFor = async (needle: string) => {
      for (let i = 0; i < 100 && !text.includes(needle); i++) {
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(text).toContain(needle);
    };
    const req = get(`http://127.0.0.1:${port}/api/v1/events?ticket=${ticket}`, (r) => {
      res = r;
      r.setEncoding('utf8');
      r.on('data', (chunk: string) => (text += chunk));
    });
    req.on('error', () => undefined); // 아래에서 끊을 때 나는 오류는 무시
    try {
      await waitFor('event: ready');
      expect(res?.statusCode).toBe(200);
      expect(res?.headers['content-type']).toContain('text/event-stream');
      expect(text).toContain('data: {"unread":0}');

      await act('member', 'project.assignee_added');
      await waitFor('event: notification');
      const frame = text.split('\n\n').find((f) => f.startsWith('event: notification'));
      const data = JSON.parse(frame!.split('data: ')[1]) as {
        id: string;
        type: string;
        unread: number;
      };
      expect(data).toMatchObject({ type: 'project.assignee_added', unread: 1 });
      expect((await page('owner')).data[0].id).toBe(data.id);
      await waitFor('"action":"project.assignee_added"');
      expect(text).toContain(`"projectId":"${pid}"`);
      // 행동한 사람이 실린다. 요청 밖(서비스 직접 호출)에서 남긴 기록이라 보낸 탭은 없다 → 모든 탭이 다시 읽는다 (R3)
      expect(text).toMatch(/"actorId":"[0-9A-Za-z]{26}"/);
      expect(text).toContain('"clientId":null');
      // 티켓은 1회용: 같은 티켓으로 다시 연결하면 401 (새 연결은 새 티켓으로)
      await request(http).get(`/api/v1/events?ticket=${ticket}`).expect(401);
    } finally {
      req.destroy();
    }
  });
});
