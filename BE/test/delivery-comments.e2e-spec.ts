// 납품 회차 의견 e2e (domains/deliveries/delivery-comment.service.ts):
//   공개 범위 없음(볼 수 있는 회차의 의견은 다 같이 본다), 파일 지정, 준비 중 회차는 광고주에게 없음,
//   앱 안 알림(본문 없이, 광고주는 볼 수 있는 의견만), 지우기(쓴 사람만), 폐기한 회차·보관된 프로젝트는 409.
// 실행: npm run test:e2e   (MySQL·Redis 필요: npm run db:up)
import { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import sharp from 'sharp';
import request from 'supertest';
import type { App } from 'supertest/types';
import { MailService } from '../src/core/infra/mail/mail.service';
import { PrismaService } from '../src/core/infra/prisma/prisma.service';
import { AuthService } from '../src/domains/auth/auth.service';

const run = Date.now();
let seq = 0;
const publicId = () => `01DCM${String(run).slice(-12)}${String(++seq).padStart(9, '0')}`;
const png = (color: string) =>
  sharp({ create: { width: 16, height: 16, channels: 3, background: color } })
    .png()
    .toBuffer();

type Who = 'owner' | 'member' | 'client';
interface Delivery {
  id: string;
  files: { id: string }[];
}
interface Comment {
  id: string;
  author: { userId: string; name: string };
  body: string;
  fileId: string | null;
  createdAt: string;
}
interface Notification {
  type: string;
  payload: Record<string, unknown>;
}

describe('납품 회차 의견 (e2e)', () => {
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
    del: (path: string) =>
      request(http).delete(`/api/v1${path}`).set('Authorization', `Bearer ${t[who]}`),
    upload: async (path: string, color: string) =>
      request(http)
        .post(`/api/v1${path}`)
        .set('Authorization', `Bearer ${t[who]}`)
        .attach('file', await png(color), `${color.slice(1)}.png`)
        .expect(201),
  });
  const data = <T>(res: request.Response) => (res.body as { data: T }).data;
  const code = (res: request.Response) => (res.body as { error: { code: string } }).error.code;
  const comments = async (who: Who, did: string) =>
    data<Comment[]>(await api(who).get(`/deliveries/${did}/comments`).expect(200));
  const say = async (who: Who, did: string, body: object) =>
    data<Comment>(await api(who).post(`/deliveries/${did}/comments`, body).expect(201));
  const notes = async (who: Who) =>
    data<Notification[]>(await api(who).get('/me/notifications?size=50').expect(200)).filter(
      (n) => n.type === 'delivery_comment.created',
    );

  /** 납품할 수 있는 프로젝트(APPROVED) + 광고주 + 담당자 member */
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
    await prisma.project.update({ where: { id: row.id }, data: { status: 'APPROVED' } });
    return pid;
  }
  /** 준비 중 회차 + 파일 하나 */
  async function preparing(pid: string, title = '최종본'): Promise<Delivery> {
    const d = data<Delivery>(
      await api('member').post(`/projects/${pid}/deliveries`, { title }).expect(201),
    );
    await api('member').upload(`/deliveries/${d.id}/files`, '#a33');
    return data<Delivery>(await api('member').get(`/deliveries/${d.id}`).expect(200));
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
          email: `dcm-${who}.${run}@example.com`,
          name: who,
          emailVerifiedAt: new Date(),
        },
      });
      users[who] = u;
      t[who] = (await auth.startSession(u, {})).accessToken;
    }
    wid = data<{ id: string }>(
      await api('owner').post('/workspaces', { name: 'dcm', businessType: 'STUDIO' }).expect(201),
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

  it('공개 범위 없음: 납품한 회차의 의견은 광고주도 다 본다. 준비 중 회차는 광고주에게 없다', async () => {
    const pid = await newProject('공개 범위');
    const d = await preparing(pid);
    // 준비 중: 팀은 쓰고, 광고주에게는 회차가 없는 것과 같다 (404)
    const team = await say('member', d.id, { body: '2번 컷 다시 보정' });
    expect(team).toMatchObject({
      fileId: null,
      author: { name: 'member' },
    });
    await say('member', d.id, { body: '곧 보내드릴게요' });
    await api('client').get(`/deliveries/${d.id}/comments`).expect(404);
    await api('client').post(`/deliveries/${d.id}/comments`, { body: 'x' }).expect(404);

    await api('member').post(`/deliveries/${d.id}/send`, {}).expect(200);
    // 납품 뒤: 광고주도 팀과 같은 의견을 다 본다
    expect((await comments('client', d.id)).map((c) => c.body)).toEqual([
      '2번 컷 다시 보정',
      '곧 보내드릴게요',
    ]);
    expect((await comments('owner', d.id)).map((c) => c.body)).toEqual([
      '2번 컷 다시 보정',
      '곧 보내드릴게요',
    ]);
    // 광고주가 쓴 의견은 팀도 본다. 없어진 visibility 칸을 보내면 400 (알 수 없는 칸)
    await say('client', d.id, { body: '잘 받았어요' });
    expect((await comments('member', d.id)).map((c) => c.body)).toContain('잘 받았어요');
    await api('member')
      .post(`/deliveries/${d.id}/comments`, { body: 'x', visibility: 'INTERNAL' })
      .expect(400);
    // 빈 글·제어 문자는 받지 않는다 (시안 의견과 같은 검증)
    await api('member').post(`/deliveries/${d.id}/comments`, { body: '   ' }).expect(400);
  });

  it('파일 지정: 이 회차의 파일만 받고, 응답에 fileId가 그대로 온다', async () => {
    const pid = await newProject('파일 지정');
    const a = await preparing(pid, 'A');
    await api('member').post(`/deliveries/${a.id}/send`, {}).expect(200);
    const onFile = await say('client', a.id, { body: '이 사진 좋아요', fileId: a.files[0].id });
    expect(onFile.fileId).toBe(a.files[0].id);
    // 다른 회차의 파일·없는 파일은 400
    await api('client').post(`/deliveries/${a.id}/request-revision`, { note: '밝게' }).expect(200);
    const b = await preparing(pid, 'B');
    const res = await api('member')
      .post(`/deliveries/${a.id}/comments`, { body: 'x', fileId: b.files[0].id })
      .expect(400);
    expect(code(res)).toBe('VALIDATION_FAILED');
    await api('member')
      .post(`/deliveries/${a.id}/comments`, { body: 'x', fileId: 'X'.repeat(26) })
      .expect(400);
  });

  it('알림: 본문 없이 다른 참여자에게, 광고주는 볼 수 있는 의견만 받는다', async () => {
    await prisma.notification.deleteMany({
      where: { userId: { in: [users.owner.id, users.member.id, users.client.id] } },
    });
    const pid = await newProject('알림');
    const d = await preparing(pid);
    await say('member', d.id, { body: '준비 중 의견' });
    await api('member').post(`/deliveries/${d.id}/send`, {}).expect(200);
    await say('member', d.id, { body: '팀 이야기' });
    await say('client', d.id, { body: '네' });

    // 광고주: 납품한 뒤의 팀 의견 하나만 (준비 중에 남긴 것·자기 의견은 빠진다)
    const client = await notes('client');
    expect(client).toHaveLength(1);
    expect(client[0].payload).toMatchObject({ deliveryId: d.id, shared: true });
    expect(client[0].payload).not.toHaveProperty('body');
    // 쓴 사람(member)은 자기 의견 알림을 받지 않고 광고주 의견만 받는다
    expect(await notes('member')).toHaveLength(1);
    // OWNER는 모두 받는다
    expect(await notes('owner')).toHaveLength(3);
  });

  it('지우기: 쓴 사람만(남의 것은 404), 지운 의견은 목록에서 빠진다', async () => {
    const pid = await newProject('지우기');
    const d = await preparing(pid);
    await api('member').post(`/deliveries/${d.id}/send`, {}).expect(200);
    const c = await say('client', d.id, { body: '지울 말' });
    await api('member').del(`/delivery-comments/${c.id}`).expect(404);
    await api('owner').del(`/delivery-comments/${c.id}`).expect(404);
    await api('client').del(`/delivery-comments/${c.id}`).expect(204);
    await api('client').del(`/delivery-comments/${c.id}`).expect(404);
    expect(await comments('member', d.id)).toEqual([]);
  });

  it('폐기한 회차·보관된 프로젝트에는 쓰거나 지울 수 없다 (409), 보관돼도 목록은 읽는다', async () => {
    const pid = await newProject('정리');
    const gone = await preparing(pid, '버림');
    const note = await say('member', gone.id, { body: '폐기 전 의견' });
    await api('member').del(`/deliveries/${gone.id}`).expect(204);
    expect(
      code(await api('member').post(`/deliveries/${gone.id}/comments`, { body: 'x' }).expect(409)),
    ).toBe('INVALID_DELIVERY_STATE');
    await api('member').del(`/delivery-comments/${note.id}`).expect(409);

    const d = await preparing(pid);
    await api('member').post(`/deliveries/${d.id}/send`, {}).expect(200);
    const kept = await say('client', d.id, { body: '보관 전 의견' });
    await api('owner').post(`/projects/${pid}/archive`).expect(200);
    expect(
      code(await api('client').post(`/deliveries/${d.id}/comments`, { body: 'x' }).expect(409)),
    ).toBe('PROJECT_ARCHIVED');
    await api('client').del(`/delivery-comments/${kept.id}`).expect(409);
    expect((await comments('client', d.id)).map((c) => c.id)).toEqual([kept.id]);
  });
});
