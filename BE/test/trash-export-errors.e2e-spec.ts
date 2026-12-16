// 휴지통(되살리기)·내 데이터 내보내기·오류 수집 e2e
//   자료 파일: 지우기 → 휴지통 목록 → 되살리기, 30일이 지난 것은 주기 정리가 저장소 파일까지 지움
//   작업실: OWNER가 지우기 → 내 휴지통 → 되살리기, 30일이 지나면 되살릴 수 없음
//   GET /me/export: ZIP 안의 파일 목록
//   POST /client-errors: 같은 오류 묶기·개인정보 가리기·새 오류만 운영자 메일·크기 제한·요청 수 제한
import { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import sharp from 'sharp';
import request, { Response } from 'supertest';
import type { App } from 'supertest/types';
import { Mail, MailService } from '../src/core/infra/mail/mail.service';
import { PrismaService } from '../src/core/infra/prisma/prisma.service';
import { StorageService } from '../src/core/infra/storage/storage.service';
import { AuthService } from '../src/domains/auth/auth.service';
import { ErrorReportService } from '../src/domains/error-reports/error-report.service';
import { FileService } from '../src/domains/files/file.service';

const run = Date.now();
let seq = 0;
const publicId = () => `01TRS${String(run).slice(-12)}${String(++seq).padStart(9, '0')}`;
const DAY = 24 * 60 * 60_000;
const ALERT_TO = 'ops-alert@example.com';

describe('휴지통·내보내기·오류 수집 (e2e)', () => {
  let app: NestExpressApplication;
  let http: App;
  let prisma: PrismaService;
  let send: jest.SpyInstance;
  type Who = 'owner' | 'member' | 'client';
  const t = {} as Record<Who, string>;
  const users = {} as Record<Who, { id: bigint; publicId: string }>;
  let wid = '';
  let pid = '';

  const api = (who: Who) => ({
    get: (path: string) =>
      request(http).get(`/api/v1${path}`).set('Authorization', `Bearer ${t[who]}`),
    post: (path: string, body?: object) =>
      request(http).post(`/api/v1${path}`).set('Authorization', `Bearer ${t[who]}`).send(body),
    del: (path: string) =>
      request(http).delete(`/api/v1${path}`).set('Authorization', `Bearer ${t[who]}`),
  });
  const data = <T>(res: Response) => (res.body as { data: T }).data;
  const errorCode = (res: Response) => (res.body as { error: { code: string } }).error.code;
  const upload = async (who: Who, name: string) =>
    data<{ id: string }>(
      await request(http)
        .post(`/api/v1/projects/${pid}/files`)
        .set('Authorization', `Bearer ${t[who]}`)
        .field('kind', 'REFERENCE')
        .attach(
          'file',
          await sharp({ create: { width: 8, height: 8, channels: 3, background: '#f80' } })
            .png()
            .toBuffer(),
          name,
        )
        .expect(201),
    ).id;
  const ids = (res: Response) => data<{ id: string }[]>(res).map((f) => f.id);

  beforeAll(async () => {
    // 새 오류 알림 메일이 가는지 보려고 운영자 주소를 켠다 (앱이 설정을 읽기 전에)
    process.env.ERROR_ALERT_EMAIL = ALERT_TO;
    const { AppModule } = await import('../src/app.module');
    const { setupApp } = await import('../src/app.setup');
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication<NestExpressApplication>();
    setupApp(app);
    await app.init();
    http = app.getHttpServer();
    prisma = app.get(PrismaService);
    send = jest.spyOn(MailService.prototype, 'send').mockResolvedValue(undefined);
    const auth = app.get(AuthService);
    for (const who of ['owner', 'member', 'client'] as Who[]) {
      const u = await prisma.user.create({
        data: {
          publicId: publicId(),
          email: `trs-${who}.${run}@example.com`,
          name: who,
          emailVerifiedAt: new Date(),
        },
      });
      users[who] = u;
      t[who] = (await auth.startSession(u, {})).accessToken;
    }
    wid = data<{ id: string }>(
      await api('owner').post('/workspaces', { name: 'trs', businessType: 'STUDIO' }).expect(201),
    ).id;
    const workspaceId = (await prisma.workspace.findUniqueOrThrow({ where: { publicId: wid } })).id;
    await prisma.workspaceMember.create({
      data: { workspaceId, userId: users.member.id, role: 'MEMBER' },
    });
    pid = data<{ id: string }>(
      await api('owner')
        .post(`/workspaces/${wid}/projects`, {
          title: '휴지통 프로젝트',
          clientName: '광고주',
          assigneeIds: [users.member.publicId],
        })
        .expect(201),
    ).id;
    const projectId = (await prisma.project.findUniqueOrThrow({ where: { publicId: pid } })).id;
    await prisma.projectMember.create({
      data: { projectId, userId: users.client.id, role: 'CLIENT' },
    });
  });

  afterAll(async () => {
    delete process.env.ERROR_ALERT_EMAIL;
    jest.restoreAllMocks();
    await app?.close();
  });

  // ---------- 휴지통: 자료 파일 ----------

  it('자료 파일을 지우면 목록에서 빠지고 휴지통에 들어가며, 올린 사람이 되살리면 돌아온다', async () => {
    const fid = await upload('member', '무드보드.png');
    await api('member').del(`/files/${fid}`).expect(204);
    expect(ids(await api('member').get(`/projects/${pid}/files`).expect(200))).not.toContain(fid);

    const trash = data<
      { id: string; deletedBy: { userId: string }; daysLeft: number; canRestore: boolean }[]
    >(await api('member').get(`/projects/${pid}/trash`).expect(200));
    expect(trash.find((f) => f.id === fid)).toMatchObject({
      deletedBy: { userId: users.member.publicId },
      daysLeft: 30,
      canRestore: true,
    });
    // 광고주는 휴지통을 볼 수 있지만 남이 올린 것은 되살릴 수 없다
    const forClient = data<{ id: string; canRestore: boolean }[]>(
      await api('client').get(`/projects/${pid}/trash`).expect(200),
    );
    expect(forClient.find((f) => f.id === fid)?.canRestore).toBe(false);
    expect(errorCode(await api('client').post(`/files/${fid}/restore`).expect(403))).toBe(
      'FORBIDDEN',
    );

    const restored = data<{ id: string }>(
      await api('member').post(`/files/${fid}/restore`).expect(200),
    );
    expect(restored.id).toBe(fid);
    expect(ids(await api('member').get(`/projects/${pid}/files`).expect(200))).toContain(fid);
    expect(ids(await api('member').get(`/projects/${pid}/trash`).expect(200))).not.toContain(fid);
    // 이미 되살린 것을 다시 되살리면 404
    await api('member').post(`/files/${fid}/restore`).expect(404);
    const actions = await prisma.activityLog.findMany({
      where: {
        action: { in: ['file.deleted', 'file.restored'] },
        payload: { path: '$.fileId', equals: fid },
      },
      orderBy: { id: 'asc' },
    });
    expect(actions.map((a) => a.action)).toEqual(['file.deleted', 'file.restored']);
  });

  it('30일이 지난 휴지통 자료는 되살릴 수 없고, 주기 정리가 행과 저장소 파일을 지운다', async () => {
    const fid = await upload('member', '오래된.png');
    await api('member').del(`/files/${fid}`).expect(204);
    const row = await prisma.file.update({
      where: { publicId: fid },
      data: { deletedAt: new Date(Date.now() - 31 * DAY) },
    });
    expect(ids(await api('member').get(`/projects/${pid}/trash`).expect(200))).not.toContain(fid);
    await api('member').post(`/files/${fid}/restore`).expect(404);

    const storage = app.get(StorageService);
    expect(await storage.size(row.storageKey)).toBeGreaterThan(0);
    expect(await app.get(FileService).purgeExpiredTrash()).toBeGreaterThanOrEqual(1);
    expect(await prisma.file.findUnique({ where: { publicId: fid } })).toBeNull();
    await expect(storage.size(row.storageKey)).rejects.toBeDefined();
  });

  // ---------- 휴지통: 작업실 ----------

  it('OWNER가 지운 작업실은 내 휴지통에 보이고 되살릴 수 있다. 30일이 지나면 404', async () => {
    const make = async (name: string) =>
      data<{ id: string }>(
        await api('owner').post('/workspaces', { name, businessType: 'STUDIO' }).expect(201),
      ).id;
    const gone = await make('지울 작업실');
    await api('owner').del(`/workspaces/${gone}`).expect(204);
    await api('owner').get(`/workspaces/${gone}`).expect(404);
    const trash = data<{ id: string; myRole: string; daysLeft: number }[]>(
      await api('owner').get('/me/trash/workspaces').expect(200),
    );
    expect(trash.find((w) => w.id === gone)).toMatchObject({ myRole: 'OWNER', daysLeft: 30 });
    // OWNER가 아닌 사람의 휴지통에는 없다
    const others = data<{ id: string }[]>(
      await api('member').get('/me/trash/workspaces').expect(200),
    );
    expect(others.map((w) => w.id)).not.toContain(gone);

    await api('owner').post(`/workspaces/${gone}/restore`).expect(200);
    await api('owner').get(`/workspaces/${gone}`).expect(200);
    await api('owner').post(`/workspaces/${gone}/restore`).expect(404);

    const old = await make('오래전에 지운 작업실');
    await api('owner').del(`/workspaces/${old}`).expect(204);
    await prisma.workspace.update({
      where: { publicId: old },
      data: { deletedAt: new Date(Date.now() - 31 * DAY) },
    });
    await api('owner').post(`/workspaces/${old}/restore`).expect(404);
  });

  // ---------- 내 데이터 내보내기 ----------

  it('GET /me/export는 JSON 파일 6개를 묶은 ZIP을 준다 (파일 본문은 넣지 않는다)', async () => {
    const res = await api('member')
      .get('/me/export')
      .buffer(true)
      .parse((r, cb) => {
        const chunks: Buffer[] = [];
        r.on('data', (c: Buffer) => chunks.push(c));
        r.on('end', () => cb(null, Buffer.concat(chunks)));
      })
      .expect(200);
    expect(res.headers['content-type']).toBe('application/zip');
    expect(res.headers['content-disposition']).toContain('scenarie-export-');
    const zip = res.body as Buffer;
    expect(res.headers['content-length']).toBeUndefined(); // 나눠 읽으며 흘려보내 크기를 미리 모른다 (chunked)
    expect(zip.subarray(0, 4).toString('hex')).toBe('504b0304'); // ZIP 첫 로컬 헤더

    // 압축 없이 묶으므로(zip.ts) 중앙 디렉터리의 이름을 그대로 읽을 수 있다
    const names: string[] = [];
    for (let i = zip.indexOf('PK\x01\x02'); i !== -1; i = zip.indexOf('PK\x01\x02', i + 4)) {
      const len = zip.readUInt16LE(i + 28);
      names.push(zip.subarray(i + 46, i + 46 + len).toString('utf8'));
    }
    expect(names.sort()).toEqual(
      [
        'activity.json',
        'billing.json',
        'comments.json',
        'credits.json',
        'invitations.json',
        'licenses.json',
        'sessions.json',
        'usage.json',
        'delivery-comments.json',
        'files.json',
        'memberships.json',
        'profile.json',
        'projects.json',
        'quotes.json',
      ].sort(),
    );
    const text = zip.toString('utf8');
    expect(text).toContain(`trs-member.${run}@example.com`); // profile.json
    expect(text).toContain('무드보드.png'); // files.json의 파일 이름 (본문이 아니라 목록)
    expect(text).not.toContain('passwordHash');
    expect(text).not.toContain('billingKey'); // 빌링키·토큰 해시는 넣지 않는다
    expect(text).not.toContain('tokenHash');
  });

  // ---------- 오류 수집 ----------

  it('같은 화면 오류는 한 행으로 묶어 횟수를 올리고, 이메일은 가리고, 새 오류일 때만 운영자 메일을 보낸다', async () => {
    const message = `Cannot read id (${run}) for kim@example.com`;
    const body = {
      message,
      stack: `TypeError: x\n    at ProjectList (https://scenarie.xyz/assets/a.js:1:2)`,
      url: 'https://scenarie.xyz/projects/1?token=abc#x',
      release: 'fe2-test',
    };
    await request(http).post('/api/v1/client-errors').send(body).expect(204);
    // 이메일만 다른 같은 오류 → 같은 행
    await request(http)
      .post('/api/v1/client-errors')
      .send({ ...body, message: message.replace('kim@', 'lee@') })
      .expect(204);

    const rows = await prisma.errorReport.findMany({
      where: { message: { contains: `(${run})` }, source: 'web' },
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      count: 2,
      url: 'https://scenarie.xyz/projects/1',
      userId: null,
    });
    expect(rows[0].message).toContain('[이메일]');
    expect(rows[0].message).not.toContain('kim@example.com');

    // 알림 메일은 큐 워커가 보낸다 → 잠깐 기다린다
    const alerts = () =>
      (send.mock.calls as [Mail][]).filter(
        ([m]) => m.to === ALERT_TO && m.text.includes(rows[0].fingerprint),
      );
    for (let i = 0; i < 50 && alerts().length === 0; i++) {
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(alerts()).toHaveLength(1);
  });

  it('화면 오류의 상황 정보(context)는 다듬어 저장하고, 되풀이되면 마지막 값으로 바꾼다', async () => {
    const message = `ctx test (${run})`;
    const send1 = {
      message,
      context: {
        name: 'TypeError',
        kind: 'chunk',
        chunk: true,
        routes: ['/projects/9?sig=1'],
        screen: '390x844',
        bogus: 'x',
      },
    };
    await request(http).post('/api/v1/client-errors').send(send1).expect(204);
    await request(http)
      .post('/api/v1/client-errors')
      .send({ message, context: { name: 'TypeError', screen: '1280x720', online: true } })
      .expect(204);
    const row = await prisma.errorReport.findFirstOrThrow({ where: { message } });
    expect(row.count).toBe(2);
    expect(row.context).toEqual({ name: 'TypeError', screen: '1280x720', online: true });
    // context가 객체가 아니면 400 (나머지 칸이 맞아도 형식이 틀린 본문은 받지 않는다)
    await request(http).post('/api/v1/client-errors').send({ message, context: 'x' }).expect(400);
  });

  it('오류 보고는 message가 필요하고 8KB를 넘으면 413, 같은 IP에서 분당 30회를 넘으면 429', async () => {
    expect(errorCode(await request(http).post('/api/v1/client-errors').send({}).expect(400))).toBe(
      'VALIDATION_FAILED',
    );
    const big = await request(http)
      .post('/api/v1/client-errors')
      .send({ message: 'big', stack: 'x'.repeat(9 * 1024) })
      .expect(413);
    expect(errorCode(big)).toBe('VALIDATION_FAILED');

    let limited = false;
    for (let i = 0; i < 35 && !limited; i++) {
      const res = await request(http)
        .post('/api/v1/client-errors')
        .send({ message: `반복 ${run}` });
      limited = res.status === 429;
    }
    expect(limited).toBe(true);
  });

  it('화면 오류는 24시간에 새 행 500개까지: 넘으면 새 오류는 버리고(204) 행·알림을 만들지 않는다', async () => {
    // 이 파일의 다른 테스트가 만든 행과 겹치지 않게 지금 시각으로 채우고 끝나면 지운다
    const fill = Array.from({ length: 500 }, (_, i) => ({
      fingerprint: `cap${run}`.padEnd(54, '0') + String(i).padStart(10, '0'),
      source: 'web',
      message: `[테스트] 상한 채우기 ${i}`,
    }));
    await prisma.errorReport.createMany({ data: fill });
    try {
      // 상한 검사는 요청 수 제한(분당 30회)보다 뒤라, 앞 테스트가 이 IP의 한도를 다 썼으면 429가 먼저 온다 → 한도가 풀릴 때까지 기다리지 않고 서비스로 직접 확인
      const svc = app.get(ErrorReportService);
      expect(await svc.record({ source: 'web', message: `상한 넘김 ${run}` })).toBe(false);
      expect(
        await prisma.errorReport.count({ where: { message: { contains: `상한 넘김 ${run}` } } }),
      ).toBe(0);
    } finally {
      await prisma.errorReport.deleteMany({
        where: { fingerprint: { in: fill.map((f) => f.fingerprint) } },
      });
    }
  });
});
