// 프로젝트·브리프·파일·활동 기록의 입력 경계와 동시 요청 처리 e2e 테스트.
// 실제 앱·DB로 실행하고, 메일 발송만 가짜로 바꾼다.
// 실행: npm run test:e2e   (MySQL 필요)
//
// [동시에 들어온 요청을 재현하는 방법] (test/workspace-members.e2e-spec.ts와 같은 방식)
//   테스트가 앱과 다른 DB 클라이언트(other)로 트랜잭션을 열어 "앞선 요청"의 변경을 커밋하지 않은 채 들고 있고,
//   그 상태에서 API 요청을 보낸다. API는 앞선 요청이 아직 반영되지 않은 값을 읽고 진행하다가
//   같은 행을 바꾸는 지점에서 잠금을 기다린다. 그 뒤 앞선 요청을 커밋하면
//   "API가 확인한 뒤, 실제로 바꾸기 직전에 다른 요청이 먼저 끝난" 상황이 매번 같은 순서로 만들어진다.
import { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { Prisma, PrismaClient } from '../src/generated/prisma/client';
import { prismaAdapter } from '../src/core/infra/prisma/prisma.service';
import sharp from 'sharp';
import request, { Response } from 'supertest';
import type { App } from 'supertest/types';
import { get as httpGet, Server } from 'node:http';
import { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';
import { MailService } from '../src/core/infra/mail/mail.service';
import { PrismaService } from '../src/core/infra/prisma/prisma.service';
import { StorageService } from '../src/core/infra/storage/storage.service';
import { signFileRef } from '../src/core/common/utils/signed-url';
import { AuthService } from '../src/domains/auth/auth.service';
import { FileService } from '../src/domains/files/file.service';
import { sendDeclaredUpload } from './declared-upload';
import { waitUntilBlocked } from './lock-wait';

const run = Date.now();
let seq = 0;
const publicId = () => `01PRF${String(run).slice(-12)}${String(++seq).padStart(9, '0')}`;

describe('프로젝트·브리프·파일 경계 (e2e)', () => {
  let app: NestExpressApplication;
  let http: App;
  let prisma: PrismaService;
  let other: PrismaClient; // "앞선 요청" 전용 DB 클라이언트 (DATABASE_URL은 setup-env.ts가 테스트 DB로 바꿔 둠)

  // owner(OWNER), member(담당자 MEMBER), extra(배정 안 된 MEMBER), client(광고주)
  type Who = 'owner' | 'member' | 'extra' | 'client';
  const t = {} as Record<Who, string>;
  const users = {} as Record<Who, { id: bigint; publicId: string }>;
  let wid = '';
  let workspaceId = 0n;
  let pid = '';
  let projectId = 0n;

  const api = (who: Who) => ({
    get: (path: string) =>
      request(http).get(`/api/v1${path}`).set('Authorization', `Bearer ${t[who]}`),
    post: (path: string, body?: object) =>
      request(http).post(`/api/v1${path}`).set('Authorization', `Bearer ${t[who]}`).send(body),
    put: (path: string, body: object) =>
      request(http).put(`/api/v1${path}`).set('Authorization', `Bearer ${t[who]}`).send(body),
    patch: (path: string, body: object) =>
      request(http).patch(`/api/v1${path}`).set('Authorization', `Bearer ${t[who]}`).send(body),
    del: (path: string) =>
      request(http).delete(`/api/v1${path}`).set('Authorization', `Bearer ${t[who]}`),
    upload: (path: string, file: Buffer, name: string, fields: Record<string, string> = {}) => {
      const req = request(http).post(`/api/v1${path}`).set('Authorization', `Bearer ${t[who]}`);
      for (const [k, v] of Object.entries(fields)) void req.field(k, v);
      return req.attach('file', file, name);
    },
  });
  const data = <T>(res: Response) => (res.body as { data: T }).data;
  const errorCode = (res: Response) => (res.body as { error: { code: string } }).error.code;
  const pngPhoto = () =>
    sharp({ create: { width: 32, height: 32, channels: 3, background: '#0af' } })
      .png()
      .toBuffer();

  /** OWNER가 프로젝트를 만든다 (member를 담당자로) */
  const createProject = async (title: string, clientName = '광고주') => {
    const id = data<{ id: string }>(
      await api('owner')
        .post(`/workspaces/${wid}/projects`, {
          title,
          clientName,
          assigneeIds: [users.member.publicId],
        })
        .expect(201),
    ).id;
    const row = await prisma.project.findUniqueOrThrow({ where: { publicId: id } });
    return { pid: id, projectId: row.id };
  };

  /**
   * "앞선 요청"이 커밋하지 않은 변경을 들고 있는 동안 API 요청을 보내고, 앞선 요청을 커밋한 뒤 응답을 받는다.
   *   hold : 앞선 요청이 먼저 해 두는 변경 (커밋 전)
   *   send : 그 변경에 걸려 기다리게 될 API 요청
   */
  async function whileAnotherRequestHolds(
    hold: (tx: Prisma.TransactionClient) => Promise<unknown>,
    send: () => request.Test,
  ): Promise<Response> {
    const { pending } = await other.$transaction(
      async (tx) => {
        await hold(tx);
        // then()을 불러야 요청이 실제로 나간다. 응답은 커밋 뒤에 받으므로 Promise만 꺼내 둔다
        const pending = send().then((r) => r);
        // API가 대상을 확인하고 이 트랜잭션의 잠금에서 기다리는 단계까지 온 것을 확인한다 (test/lock-wait.ts)
        await waitUntilBlocked(tx, pending);
        return { pending }; // 객체로 감싸야 커밋 전에 응답을 기다리지 않는다
      },
      { timeout: 10_000 },
    );
    return pending;
  }

  /** 준비 중(PREPARING) 납품 회차를 직접 만든다 (API로 만들려면 시안 승인까지 거쳐야 해서 흐름이 길어진다) */
  const preparingDelivery = (round: number) =>
    prisma.delivery.create({
      data: {
        publicId: publicId(),
        projectId,
        round,
        title: `준비 ${round}`,
        createdById: users.owner.id,
      },
    });

  beforeAll(async () => {
    const { AppModule } = await import('../src/app.module');
    const { setupApp } = await import('../src/app.setup');
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication<NestExpressApplication>();
    setupApp(app);
    await app.init();
    http = app.getHttpServer();
    prisma = app.get(PrismaService);
    const auth = app.get(AuthService);
    other = new PrismaClient({ adapter: prismaAdapter() });
    await other.$connect();
    // 앱 쪽 커넥션을 여러 개 미리 열어 둔다 (API 요청이 커넥션을 새로 여느라 늦어지지 않게)
    await Promise.all([1, 2, 3, 4].map(() => prisma.$queryRaw`SELECT SLEEP(0.05)`));
    jest.spyOn(MailService.prototype, 'send').mockResolvedValue(undefined);

    for (const who of ['owner', 'member', 'extra', 'client'] as Who[]) {
      const u = await prisma.user.create({
        data: {
          publicId: publicId(),
          email: `prf-${who}.${run}@example.com`,
          name: who,
          emailVerifiedAt: new Date(),
        },
      });
      users[who] = u;
      t[who] = (await auth.startSession(u, {})).accessToken;
    }

    wid = data<{ id: string }>(
      await api('owner').post('/workspaces', { name: 'prf', businessType: 'STUDIO' }).expect(201),
    ).id;
    workspaceId = (await prisma.workspace.findUniqueOrThrow({ where: { publicId: wid } })).id;
    for (const who of ['member', 'extra'] as const) {
      await prisma.workspaceMember.create({
        data: { workspaceId, userId: users[who].id, role: 'MEMBER' },
      });
    }
    ({ pid, projectId } = await createProject('기본 프로젝트'));
    await prisma.projectMember.create({
      data: { projectId, userId: users.client.id, role: 'CLIENT' },
    });
  });

  afterAll(async () => {
    jest.restoreAllMocks();
    await other?.$disconnect();
    await app?.close(); // 앱 시작에 실패했으면 app이 없다 (원래 오류가 가려지지 않게)
  });

  // ---------- 브리프 ----------

  it('브리프의 선택 필드에 null을 보내면 400이고, 생략하면 빈 값으로 저장된다', async () => {
    for (const field of [
      'productFeatures',
      'purpose',
      'mood',
      'color',
      'lighting',
      'composition',
      'deliverables',
    ]) {
      const res = await api('member')
        .put(`/projects/${pid}/brief`, { productName: '캔들', [field]: null })
        .expect(400);
      expect(errorCode(res)).toBe('VALIDATION_FAILED');
    }
    expect(await prisma.brief.count({ where: { projectId } })).toBe(0); // 아무것도 저장되지 않았다

    const saved = data<Record<string, unknown>>(
      await api('member')
        .put(`/projects/${pid}/brief`, { productName: '캔들', memo: null })
        .expect(200),
    );
    expect(saved).toMatchObject({
      productName: '캔들',
      productFeatures: '',
      purpose: '',
      mood: [],
      deliverables: [],
      memo: null,
    });
  });

  // ---------- 입력 길이 ----------

  it('글자 수 상한은 DB 컬럼과 같은 기준으로 세어, 이형 선택자가 붙은 글자는 2글자로 본다', async () => {
    // "a" + U+FE0F: class-validator Length는 1글자로 세지만 DB(VARCHAR, utf8mb4)는 2글자로 센다
    const doubled = (n: number) => 'a️'.repeat(n);
    const p = await createProject('길이 확인');

    const created = await api('owner')
      .post(`/workspaces/${wid}/projects`, { title: doubled(200), clientName: '광고주' })
      .expect(400);
    expect(errorCode(created)).toBe('VALIDATION_FAILED');
    // DB 저장 단계까지 가지 않고 요청 검증에서 필드별로 거절된다
    expect((created.body as { error: { details: string[] } }).error.details).toContain(
      '제목은 200자 이하여야 해요.',
    );
    const clientName = await api('owner')
      .post(`/workspaces/${wid}/projects`, { title: '길이', clientName: doubled(100) })
      .expect(400);
    expect(errorCode(clientName)).toBe('VALIDATION_FAILED');
    const updated = await api('owner')
      .patch(`/projects/${p.pid}`, { title: doubled(200) })
      .expect(400);
    expect(errorCode(updated)).toBe('VALIDATION_FAILED');
    const brief = await api('owner')
      .put(`/projects/${p.pid}/brief`, { productName: doubled(200) })
      .expect(400);
    expect(errorCode(brief)).toBe('VALIDATION_FAILED');

    // 코드 포인트 수가 상한 이내면 그대로 저장된다 (100쌍 = 200글자)
    const ok = data<{ title: string }>(
      await api('owner')
        .patch(`/projects/${p.pid}`, { title: doubled(100) })
        .expect(200),
    );
    expect(ok.title).toBe(doubled(100));
    await api('owner')
      .put(`/projects/${p.pid}/brief`, { productName: doubled(100) })
      .expect(200);
  });

  // ---------- 업로드 크기 ----------

  it('Content-Length로 한도보다 큰 본문을 예고한 업로드는 본문을 받기 전에 413이다 (권한 확인이 먼저)', async () => {
    const huge = 200 * 1024 * 1024; // FILE_MAX_BYTES(기본 20MB)보다 훨씬 큼
    const server = http as unknown as Server;
    const tooLarge = await sendDeclaredUpload(
      server,
      `/api/v1/projects/${pid}/files`,
      t.member,
      huge,
    );
    expect(tooLarge.status).toBe(413);
    expect(tooLarge.body.error?.code).toBe('FILE_TOO_LARGE');
    // 참여자가 아니면 크기와 관계없이 404 (프로젝트가 있다는 사실이 드러나지 않게)
    const outsider = await sendDeclaredUpload(
      server,
      `/api/v1/projects/${pid}/files`,
      t.extra,
      huge,
    );
    expect(outsider.status).toBe(404);
  });

  // ---------- 프로젝트 목록 ----------

  it('프로젝트 검색어의 %·_ 는 글자 그대로 찾는다', async () => {
    await createProject('50%_할인 촬영');
    await createProject('500 할인 촬영'); // LIKE 패턴으로 읽으면 "50%_"에 맞는 제목
    const titles = async (q: string) =>
      data<{ id: string; title: string }[]>(
        await api('owner')
          .get(`/workspaces/${wid}/projects?q=${encodeURIComponent(q)}&size=100`)
          .expect(200),
      ).map((p) => p.title);

    expect(await titles('%')).toEqual(['50%_할인 촬영']);
    expect(await titles('_')).toEqual(['50%_할인 촬영']);
    expect(await titles('50%_')).toEqual(['50%_할인 촬영']);
    expect(await titles('할인')).toHaveLength(2); // 특수 문자가 없는 검색어는 그대로 부분 일치
    expect(await titles('\\')).toEqual([]); // 백슬래시도 글자 그대로
  });

  it('page가 상한을 넘으면 목록·활동 기록 모두 400', async () => {
    for (const page of ['100000000000000000000', '1e20', '100001']) {
      const projects = await api('owner')
        .get(`/workspaces/${wid}/projects?page=${page}`)
        .expect(400);
      expect(errorCode(projects)).toBe('VALIDATION_FAILED');
      const activities = await api('owner')
        .get(`/projects/${pid}/activities?page=${page}`)
        .expect(400);
      expect(errorCode(activities)).toBe('VALIDATION_FAILED');
    }
    // 상한 페이지는 정상 조회 (빈 목록)
    const last = await api('owner')
      .get(`/projects/${pid}/activities?page=100000&size=100`)
      .expect(200);
    expect(data<unknown[]>(last)).toEqual([]);
  });

  // ---------- 보관 ----------

  it('보관 처리 중에 다른 보관이 먼저 끝나면 처음 보관 시각을 유지하고 기록은 한 번만 남는다', async () => {
    const p = await createProject('보관 대상');
    const firstArchivedAt = new Date('2026-01-02T03:04:05.000Z');
    const res = await whileAnotherRequestHolds(
      (tx) =>
        tx.project.update({ where: { id: p.projectId }, data: { archivedAt: firstArchivedAt } }),
      () => api('owner').post(`/projects/${p.pid}/archive`),
    );
    expect(res.status).toBe(200);
    expect(data<{ archivedAt: string }>(res).archivedAt).toBe(firstArchivedAt.toISOString());
    // 앞선 요청(테스트)은 기록을 남기지 않았으므로, API도 기록하지 않았어야 한다
    expect(
      await prisma.activityLog.count({
        where: { projectId: p.projectId, action: 'project.archived' },
      }),
    ).toBe(0);

    // 이미 보관된 프로젝트에 다시 요청해도 200이고 시각·기록은 그대로
    await api('owner').post(`/projects/${p.pid}/archive`).expect(200);
    const row = await prisma.project.findUniqueOrThrow({ where: { id: p.projectId } });
    expect(row.archivedAt?.toISOString()).toBe(firstArchivedAt.toISOString());
  });

  // ---------- 담당자 배정·해제 ----------

  it('배정 처리 중에 같은 사람이 먼저 참여자가 되면 409 ALREADY_MEMBER', async () => {
    const p = await createProject('배정 대상');
    const res = await whileAnotherRequestHolds(
      (tx) =>
        tx.projectMember.create({
          data: { projectId: p.projectId, userId: users.extra.id, role: 'ASSIGNEE' },
        }),
      () => api('owner').post(`/projects/${p.pid}/assignees`, { userId: users.extra.publicId }),
    );
    expect(res.status).toBe(409);
    expect(errorCode(res)).toBe('ALREADY_MEMBER');
    expect(
      await prisma.activityLog.count({
        where: { projectId: p.projectId, action: 'project.assignee_added' },
      }),
    ).toBe(0);
    expect(
      await prisma.projectMember.count({
        where: { projectId: p.projectId, userId: users.extra.id },
      }),
    ).toBe(1);
  });

  it('해제 처리 중에 대상이 먼저 해제되면 404이고, 기록은 남지 않는다', async () => {
    const p = await createProject('해제 대상');
    await api('owner')
      .post(`/projects/${p.pid}/assignees`, { userId: users.extra.publicId })
      .expect(201);
    const res = await whileAnotherRequestHolds(
      (tx) =>
        tx.projectMember.deleteMany({
          where: { projectId: p.projectId, userId: users.extra.id },
        }),
      () => api('owner').del(`/projects/${p.pid}/assignees/${users.extra.publicId}`),
    );
    expect(res.status).toBe(404);
    expect(errorCode(res)).toBe('NOT_FOUND');
    expect(
      await prisma.activityLog.count({
        where: { projectId: p.projectId, action: 'project.assignee_removed' },
      }),
    ).toBe(0);
  });

  it('같은 담당자 배정을 동시에 두 번 보내면 한 번만 배정되고 나머지는 409', async () => {
    const p = await createProject('동시 배정');
    const results = await Promise.all(
      [1, 2].map(() =>
        api('owner').post(`/projects/${p.pid}/assignees`, { userId: users.extra.publicId }),
      ),
    );
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
  });

  // ---------- 파일 ----------

  it('PDF는 문서(ETC)로만 올라가고, 제품·참고 사진 칸에는 415', async () => {
    const pdf = Buffer.from('%PDF-1.4\n%fake\n');
    for (const kind of ['PRODUCT_PHOTO', 'REFERENCE']) {
      const res = await api('client')
        .upload(`/projects/${pid}/files`, pdf, '안내서.pdf', { kind })
        .expect(415);
      expect(errorCode(res)).toBe('UNSUPPORTED_FILE_TYPE');
    }
    const ok = await api('client')
      .upload(`/projects/${pid}/files`, pdf, '안내서.pdf', { kind: 'ETC' })
      .expect(201);
    await api('client')
      .del(`/files/${data<{ id: string }>(ok).id}`)
      .expect(204);
  });

  it('업로드한 원본은 저장됐는데 썸네일 저장이 실패하면 원본도 지우고 DB에 남기지 않는다', async () => {
    const storage = app.get(StorageService);
    const realPut = storage.put.bind(storage);
    const put = jest
      .spyOn(storage, 'put')
      .mockImplementationOnce(realPut) // 원본은 실제로 저장
      .mockRejectedValueOnce(new Error('저장 공간 부족')); // 썸네일 저장 실패
    try {
      await api('client')
        .upload(`/projects/${pid}/files`, await pngPhoto(), '제품.png', { kind: 'PRODUCT_PHOTO' })
        .expect(500);
      expect(put).toHaveBeenCalledTimes(2);
      const [originalKey] = put.mock.calls[0];
      await expect(storage.read(originalKey)).rejects.toThrow(); // 원본이 남지 않았다
    } finally {
      put.mockRestore();
    }
    expect(await prisma.file.count({ where: { projectId, kind: 'PRODUCT_PHOTO' } })).toBe(0);
  });

  it('AI 시안 이미지도 썸네일 저장이 실패하면 저장한 원본을 지운다', async () => {
    const storage = app.get(StorageService);
    const realPut = storage.put.bind(storage);
    const put = jest
      .spyOn(storage, 'put')
      .mockImplementationOnce(realPut)
      .mockRejectedValueOnce(new Error('저장 공간 부족'));
    try {
      await expect(
        app.get(FileService).saveDraftImage({
          project: { id: projectId, publicId: pid },
          draftVersionId: 0n, // 저장소 단계에서 실패하므로 DB에는 닿지 않는다
          versionNumber: 1,
          index: 0,
          uploadedById: users.owner.id,
          buffer: await pngPhoto(),
        }),
      ).rejects.toThrow('저장 공간 부족');
      const [originalKey] = put.mock.calls[0];
      await expect(storage.read(originalKey)).rejects.toThrow();
    } finally {
      put.mockRestore();
    }
  });

  it('준비 중인 납품 파일 삭제는 팀 내부 활동으로 기록되어 광고주 활동 기록에 나오지 않는다', async () => {
    const delivery = await preparingDelivery(1);
    const file = data<{ id: string }>(
      await api('member')
        .upload(`/deliveries/${delivery.publicId}/files`, await pngPhoto(), '최종_수정전.png')
        .expect(201),
    );
    await api('member').del(`/files/${file.id}`).expect(204);

    const teamView = data<{ action: string; payload: Record<string, unknown> }[]>(
      await api('owner').get(`/projects/${pid}/activities?size=100`).expect(200),
    );
    expect(teamView.find((a) => a.action === 'delivery.file_removed')?.payload).toMatchObject({
      deliveryId: delivery.publicId,
      fileId: file.id,
      name: '최종_수정전.png',
    });
    const clientView = data<{ action: string; payload: Record<string, unknown> | null }[]>(
      await api('client').get(`/projects/${pid}/activities?size=100`).expect(200),
    );
    expect(clientView.some((a) => a.payload?.fileId === file.id)).toBe(false);

    // 일반 업로드 파일 삭제는 그대로 광고주에게도 보인다
    const photo = data<{ id: string }>(
      await api('client')
        .upload(`/projects/${pid}/files`, await pngPhoto(), '참고.png', { kind: 'REFERENCE' })
        .expect(201),
    );
    await api('client').del(`/files/${photo.id}`).expect(204);
    const after = data<{ action: string; payload: Record<string, unknown> | null }[]>(
      await api('client').get(`/projects/${pid}/activities?size=100`).expect(200),
    );
    expect(after.some((a) => a.action === 'file.deleted' && a.payload?.fileId === photo.id)).toBe(
      true,
    );
  });

  it('납품 처리 중에 회차의 마지막 파일 삭제가 먼저 끝나면 납품은 409이고 회차는 준비 중으로 남는다', async () => {
    const delivery = await preparingDelivery(2);
    const file = await prisma.file.create({
      data: {
        publicId: publicId(),
        projectId,
        uploadedById: users.member.id,
        kind: 'DELIVERABLE',
        originalName: '컷.png',
        mimeType: 'image/png',
        sizeBytes: 10,
        storageKey: `test/${publicId()}.png`,
        checksumSha256: '0'.repeat(64),
        deliveryId: delivery.id,
      },
    });
    // 파일 삭제가 하는 일: 회차 행을 잠그고 → 파일에 deleted_at을 채운다 (커밋 전)
    const res = await whileAnotherRequestHolds(
      async (tx) => {
        await tx.$queryRaw`SELECT status FROM deliveries WHERE id = ${delivery.id} FOR UPDATE`;
        await tx.file.update({ where: { id: file.id }, data: { deletedAt: new Date() } });
      },
      () => api('member').post(`/deliveries/${delivery.publicId}/send`, {}),
    );
    expect(res.status).toBe(409);
    expect(errorCode(res)).toBe('INVALID_DELIVERY_STATE');
    const row = await prisma.delivery.findUniqueOrThrow({ where: { id: delivery.id } });
    expect(row.status).toBe('PREPARING');
    expect(
      await prisma.activityLog.count({
        where: { projectId, action: 'delivery.sent', targetId: delivery.id },
      }),
    ).toBe(0);
  });

  it('삭제 처리 중에 같은 파일의 삭제가 먼저 끝나면 404이고, 처음 삭제 시각을 유지하며 기록을 더 남기지 않는다', async () => {
    const firstDeletedAt = new Date('2026-01-02T03:04:05.000Z');
    const photo = data<{ id: string }>(
      await api('client')
        .upload(`/projects/${pid}/files`, await pngPhoto(), '겹친삭제.png', { kind: 'REFERENCE' })
        .expect(201),
    );
    const row = await prisma.file.findUniqueOrThrow({ where: { publicId: photo.id } });
    // 앞선 삭제 요청이 하는 일: 파일에 deleted_at을 채운다 (커밋 전)
    const res = await whileAnotherRequestHolds(
      (tx) => tx.file.update({ where: { id: row.id }, data: { deletedAt: firstDeletedAt } }),
      () => api('client').del(`/files/${photo.id}`),
    );
    expect(res.status).toBe(404);
    expect(errorCode(res)).toBe('NOT_FOUND');
    const after = await prisma.file.findUniqueOrThrow({ where: { id: row.id } });
    expect(after.deletedAt?.toISOString()).toBe(firstDeletedAt.toISOString());
    // 앞선 요청(테스트)은 기록을 남기지 않았으므로, API도 기록하지 않았어야 한다
    expect(
      await prisma.activityLog.count({ where: { action: 'file.deleted', targetId: row.id } }),
    ).toBe(0);
  });

  it('준비 중 회차의 파일 삭제가 겹치면 나중 요청은 404이고 삭제 기록은 남지 않는다', async () => {
    const delivery = await preparingDelivery(3);
    const file = data<{ id: string }>(
      await api('member')
        .upload(`/deliveries/${delivery.publicId}/files`, await pngPhoto(), '겹친삭제_납품.png')
        .expect(201),
    );
    const row = await prisma.file.findUniqueOrThrow({ where: { publicId: file.id } });
    // 앞선 삭제 요청이 하는 일: 회차 행을 잠그고 → 파일에 deleted_at을 채운다 (커밋 전)
    const res = await whileAnotherRequestHolds(
      async (tx) => {
        await tx.$queryRaw`SELECT status FROM deliveries WHERE id = ${delivery.id} FOR UPDATE`;
        await tx.file.update({ where: { id: row.id }, data: { deletedAt: new Date() } });
      },
      () => api('member').del(`/files/${file.id}`),
    );
    expect(res.status).toBe(404);
    expect(errorCode(res)).toBe('NOT_FOUND');
    expect(
      await prisma.activityLog.count({
        where: { action: 'delivery.file_removed', targetId: row.id },
      }),
    ).toBe(0);
  });

  // ---------- 서명 URL로 파일 내용 열기 (로그인 없이 호출되는 공개 경로) ----------

  describe('서명 URL로 파일 내용 열기', () => {
    /** 새 워크스페이스·프로젝트에 사진 한 장을 올리고, 원본 서명 URL을 받는다 */
    const uploadedPhoto = async (name: string) => {
      const ws = data<{ id: string }>(
        await api('owner').post('/workspaces', { name, businessType: 'STUDIO' }).expect(201),
      ).id;
      const p = data<{ id: string }>(
        await api('owner')
          .post(`/workspaces/${ws}/projects`, { title: name, clientName: '광고주' })
          .expect(201),
      ).id;
      const fid = data<{ id: string }>(
        await api('owner')
          .upload(`/projects/${p}/files`, await pngPhoto(), '제품.png', { kind: 'PRODUCT_PHOTO' })
          .expect(201),
      ).id;
      const project = await prisma.project.findUniqueOrThrow({ where: { publicId: p } });
      return { fid, projectId: project.id, workspaceId: project.workspaceId };
    };
    const downloadUrl = async (fid: string, variant: 'original' | 'thumbnail' | 'preview') =>
      new URL(
        data<{ url: string }>(
          await api('owner').get(`/files/${fid}/download?variant=${variant}`).expect(200),
        ).url,
      );
    /** 로그인 없이 URL의 경로·쿼리만으로 연다 */
    const open = (url: URL) => request(http).get(url.pathname + url.search);
    const withParam = (url: URL, key: string, value: string) => {
      const u = new URL(url);
      u.searchParams.set(key, value);
      return u;
    };

    it('크게 보기(preview)는 WebP로 열리고, 저장소에 없으면 원본으로 대신 열린다', async () => {
      const { fid } = await uploadedPhoto('prf-content-preview');
      const preview = await open(await downloadUrl(fid, 'preview'))
        .responseType('blob')
        .expect(200);
      expect(preview.headers['content-type']).toBe('image/webp');
      expect((await sharp(preview.body as Buffer).metadata()).format).toBe('webp');

      // 이 기능 전에 올린 파일처럼 크게 보기용이 없으면: 깨지지 않고 원본(PNG)을 보낸다
      const row = await prisma.file.findFirstOrThrow({ where: { publicId: fid } });
      await app.get(StorageService).remove(`${row.storageKey}.preview.webp`);
      const fallback = await open(await downloadUrl(fid, 'preview'))
        .responseType('blob')
        .expect(200);
      expect(fallback.headers['content-type']).toBe('image/png');
    });

    it('서명이 바뀌었거나, 다른 종류(원본·썸네일)로 바꿨거나, 만료됐으면 404', async () => {
      const { fid } = await uploadedPhoto('prf-content-sig');
      const original = await downloadUrl(fid, 'original');
      const thumbnail = await downloadUrl(fid, 'thumbnail');
      // 기준: 발급받은 그대로는 열린다 (아래의 404가 다른 이유로 막힌 것이 아님을 확인)
      await open(original).expect(200);
      await open(thumbnail).expect(200).expect('Content-Type', 'image/webp');

      // 서명 한 글자만 바꿈
      const sig = original.searchParams.get('sig')!;
      const flipped = (sig[0] === 'A' ? 'B' : 'A') + sig.slice(1);
      expect(errorCode(await open(withParam(original, 'sig', flipped)).expect(404))).toBe(
        'NOT_FOUND',
      );
      // 원본용 서명으로 썸네일을, 썸네일용 서명으로 원본을 열 수 없다
      await open(withParam(original, 'variant', 'thumbnail')).expect(404);
      await open(withParam(thumbnail, 'variant', 'original')).expect(404);
      // 다른 파일의 ID로 바꿔도 열 수 없다
      const { fid: otherFid } = await uploadedPhoto('prf-content-other');
      await open(new URL(original.href.replace(fid, otherFid))).expect(404);

      // 만료: 서버와 같은 키로 이미 지난 시각에 서명한 URL (서명 자체는 맞다)
      const fileService: unknown = app.get(FileService);
      const secret = (fileService as { urlSecret: string }).urlSecret;
      const signedAt = (expiresAt: number) => {
        const u = withParam(original, 'exp', String(expiresAt));
        u.searchParams.set(
          'sig',
          signFileRef({ fileId: fid, variant: 'original', expiresAt }, secret),
        );
        return u;
      };
      const now = Math.floor(Date.now() / 1000);
      await open(signedAt(now + 300)).expect(200); // 같은 방법으로 만든 아직 유효한 URL은 열린다
      await open(signedAt(now - 120)).expect(404);
    });

    it('이미 발급한 링크라도 파일·프로젝트·워크스페이스가 삭제됐으면 404', async () => {
      // 프로젝트 삭제
      const a = await uploadedPhoto('prf-content-project');
      const urlA = await downloadUrl(a.fid, 'original');
      await open(urlA).expect(200);
      await prisma.project.update({ where: { id: a.projectId }, data: { deletedAt: new Date() } });
      await open(urlA).expect(404);

      // 워크스페이스 삭제 (프로젝트는 그대로)
      const b = await uploadedPhoto('prf-content-workspace');
      const urlB = await downloadUrl(b.fid, 'original');
      await open(urlB).expect(200);
      await prisma.workspace.update({
        where: { id: b.workspaceId },
        data: { deletedAt: new Date() },
      });
      await open(urlB).expect(404);

      // 파일 삭제
      const c = await uploadedPhoto('prf-content-file');
      const urlC = await downloadUrl(c.fid, 'original');
      await open(urlC).expect(200);
      await prisma.file.update({ where: { publicId: c.fid }, data: { deletedAt: new Date() } });
      await open(urlC).expect(404);
    });
  });

  // ---------- 파일 content의 Range 요청, 저장 이름의 확장자 ----------

  describe('파일 content의 구간 요청과 이름', () => {
    /** 기본 프로젝트에 파일을 올리고 원본 서명 URL의 경로·쿼리를 돌려준다 */
    const uploadAndSign = async (file: Buffer, name: string) => {
      const uploaded = data<{ id: string; originalName: string }>(
        await api('owner')
          .upload(`/projects/${pid}/files`, file, name, { kind: 'REFERENCE' })
          .expect(201),
      );
      const url = new URL(
        data<{ url: string }>(
          await api('owner').get(`/files/${uploaded.id}/download?variant=original`).expect(200),
        ).url,
      );
      return { uploaded, path: url.pathname + url.search };
    };

    it('Range 요청이면 206과 그 구간만, 범위 밖이면 416, 없으면 200 전체 (Accept-Ranges: bytes)', async () => {
      const photo = await pngPhoto();
      const { path } = await uploadAndSign(photo, '구간.png');

      const full = await request(http).get(path).responseType('blob').expect(200);
      expect(full.headers['accept-ranges']).toBe('bytes');
      expect(Number(full.headers['content-length'])).toBe(photo.length);
      expect(Buffer.compare(full.body as Buffer, photo)).toBe(0);

      // Safari가 영상 재생 전에 보내는 확인 요청과 같은 모양
      const part = await request(http)
        .get(path)
        .set('Range', 'bytes=0-9')
        .responseType('blob')
        .expect(206);
      expect(part.headers['content-range']).toBe(`bytes 0-9/${photo.length}`);
      expect(part.headers['content-length']).toBe('10');
      expect(part.headers['content-type']).toBe('image/png');
      expect(Buffer.compare(part.body as Buffer, photo.subarray(0, 10))).toBe(0);

      // 마지막 5바이트
      const tail = await request(http)
        .get(path)
        .set('Range', 'bytes=-5')
        .responseType('blob')
        .expect(206);
      expect(Buffer.compare(tail.body as Buffer, photo.subarray(photo.length - 5))).toBe(0);

      // 파일 밖의 구간
      const outside = await request(http)
        .get(path)
        .set('Range', `bytes=${photo.length}-`)
        .expect(416);
      expect(errorCode(outside)).toBe('RANGE_NOT_SATISFIABLE');
      expect(outside.headers['content-range']).toBe(`bytes */${photo.length}`);
      expect(outside.headers['cache-control']).toBe('no-store');

      // 여러 구간·조건부(If-Range) 요청은 구간을 무시하고 전체를 보낸다
      await request(http).get(path).set('Range', 'bytes=0-1,5-9').expect(200);
      await request(http).get(path).set('Range', 'bytes=0-9').set('If-Range', '"etag"').expect(200);
    });

    it('이름의 확장자가 실제 형식과 다르면 실제 형식의 확장자를 붙여 저장하고 내려준다', async () => {
      const { uploaded, path } = await uploadAndSign(await pngPhoto(), '견적서.html');
      expect(uploaded.originalName).toBe('견적서.html.png');
      const res = await request(http).get(path).expect(200);
      expect(res.headers['content-disposition']).toBe(
        `inline; filename*=UTF-8''${encodeURIComponent('견적서.html.png')}`,
      );
      // 확장자가 맞으면 그대로 둔다
      const same = await uploadAndSign(await pngPhoto(), '사진.PNG');
      expect(same.uploaded.originalName).toBe('사진.PNG');
    });

    it('받는 쪽이 중간에 끊으면 열어 둔 원본 파일을 닫는다 (파일 디스크립터가 남지 않음)', async () => {
      const { uploaded, path } = await uploadAndSign(await pngPhoto(), '끊김.png');
      const row = await prisma.file.findUniqueOrThrow({ where: { publicId: uploaded.id } });
      const storage = app.get(StorageService);
      // 저장된 내용을 소켓 버퍼보다 훨씬 큰 데이터로 바꾼다. 작으면 끊기 전에 끝까지 읽혀 스스로 닫히므로 확인이 되지 않는다
      // (형식 검사는 업로드할 때 끝났고, content API는 저장된 바이트를 그대로 보낸다)
      await storage.put(row.storageKey, Buffer.alloc(16 * 1024 * 1024, 7));
      // 저장소가 연 스트림을 붙잡아 두고, 연결이 끊긴 뒤 닫혔는지 본다
      const realRead = storage.read.bind(storage);
      let opened: Readable | undefined;
      const spy = jest
        .spyOn(storage, 'read')
        .mockImplementation(async (...args: Parameters<StorageService['read']>) => {
          const r = await realRead(...args);
          opened = r.stream;
          return r;
        });
      const server = (http as unknown as Server).listen(0);
      try {
        await new Promise((r) => server.once('listening', r));
        const { port } = server.address() as AddressInfo;
        // 첫 조각을 받자마자 끊는다 (이미지 로드 취소, 영상 탐색, 다운로드 취소와 같은 상황)
        await new Promise<void>((resolve) => {
          const req = httpGet(`http://127.0.0.1:${port}${path}`, (res) => {
            res.once('data', () => {
              req.destroy();
              resolve();
            });
          });
          req.on('error', () => undefined);
        });
        // 'close'는 파일 디스크립터를 닫은 뒤에 온다. 닫지 않으면 멈춘 스트림이 fd를 쥔 채 남는다
        let closed = false;
        for (let i = 0; i < 100 && !closed; i++) {
          await new Promise((r) => setTimeout(r, 20));
          closed = opened?.closed === true;
        }
        expect(closed).toBe(true);
      } finally {
        spy.mockRestore();
        await new Promise((r) => server.close(r));
        await storage.remove(row.storageKey);
      }
    });
  });

  // ---------- 잠금 순서: 워크스페이스 행 → 프로젝트 행 ----------

  describe('파일을 넣는 트랜잭션의 잠금 순서', () => {
    /**
     * 워크스페이스 행 → 프로젝트 행 순서로 잠그는 쓰기와 같은 순서로 잠근 채 API 요청을 보낸다:
     *   워크스페이스 행 FOR UPDATE → (API가 이 잠금에서 기다리는지 확인) → 프로젝트 행 FOR UPDATE
     * API가 워크스페이스 행보다 프로젝트 행을 먼저 잡았다면(파일 INSERT의 외래 키 확인) 두 번째 잠금을 바로 얻을 수 없다.
     * NOWAIT로 물어서, 기다리다 교착이 나는 대신 바로 결과를 본다.
     */
    const sendWhileWorkspaceLocked = async (
      target: { workspaceId: bigint; projectId: bigint },
      send: () => request.Test,
    ) => {
      const { pending, projectFree } = await other.$transaction(
        async (tx) => {
          await tx.$queryRaw`SELECT id FROM workspaces WHERE id = ${target.workspaceId} FOR UPDATE`;
          const pending = send().then((r) => r);
          await waitUntilBlocked(tx, pending);
          const projectFree = await tx.$queryRaw`
            SELECT id FROM projects WHERE id = ${target.projectId} FOR UPDATE NOWAIT`.then(
            () => true,
            () => false,
          );
          return { pending, projectFree };
        },
        { timeout: 10_000 },
      );
      return { res: await pending, projectFree };
    };

    it('파일 업로드는 워크스페이스 행을 먼저 잡아, 같은 순서로 잠그는 요청과 교착되지 않는다', async () => {
      const p = await createProject('잠금 순서 업로드');
      const photo = await pngPhoto();
      const { res, projectFree } = await sendWhileWorkspaceLocked(
        { workspaceId, projectId: p.projectId },
        () =>
          api('owner').upload(`/projects/${p.pid}/files`, photo, '순서.png', {
            kind: 'REFERENCE',
          }),
      );
      expect(projectFree).toBe(true);
      expect(res.status).toBe(201);
    });

    it('납품 파일 추가도 회차 행 다음에 워크스페이스 행을 잡아, 프로젝트 행을 먼저 잡지 않는다', async () => {
      const p = await createProject('잠금 순서 납품 파일');
      const delivery = await prisma.delivery.create({
        data: {
          publicId: publicId(),
          projectId: p.projectId,
          round: 1,
          title: '잠금 순서',
          createdById: users.owner.id,
        },
      });
      const photo = await pngPhoto();
      const { res, projectFree } = await sendWhileWorkspaceLocked(
        { workspaceId, projectId: p.projectId },
        () => api('owner').upload(`/deliveries/${delivery.publicId}/files`, photo, '순서.png'),
      );
      expect(projectFree).toBe(true);
      expect(res.status).toBe(201);
    });
  });

  describe('업로드를 확인한 뒤 프로젝트 보관·참여 해제가 먼저 끝난 경우', () => {
    /**
     * 보관·멤버 해제를 커밋하지 않은 채 워크스페이스 행을 FOR UPDATE로 들고 업로드를 보낸다.
     * API는 트랜잭션 밖 확인(requireProject)을 통과하고 이미지 처리·저장소 쓰기까지 마친 뒤 워크스페이스 잠금에서 기다린다.
     * 커밋 뒤에는 트랜잭션 안의 재확인이 바뀐 상태를 보고 거절해야 하고, 파일 행·저장소 파일이 남지 않아야 한다.
     */
    const uploadWhile = async (
      target: { projectId: bigint; pid: string },
      who: Who,
      change: (tx: Prisma.TransactionClient) => Promise<unknown>,
    ) => {
      const storage = app.get(StorageService);
      const put = jest.spyOn(storage, 'put');
      const photo = await pngPhoto();
      try {
        const res = await whileAnotherRequestHolds(
          async (tx) => {
            await tx.$queryRaw`SELECT id FROM workspaces WHERE id = ${workspaceId} FOR UPDATE`;
            await change(tx);
          },
          () =>
            api(who).upload(`/projects/${target.pid}/files`, photo, '늦은.png', {
              kind: 'REFERENCE',
            }),
        );
        expect(put).toHaveBeenCalled();
        for (const [key] of put.mock.calls) await expect(storage.read(key)).rejects.toThrow();
        expect(await prisma.file.count({ where: { projectId: target.projectId } })).toBe(0);
        return res;
      } finally {
        put.mockRestore();
      }
    };

    it('그 사이 보관됐으면 409이고 파일이 남지 않는다', async () => {
      const p = await createProject('보관과 겹친 업로드');
      const res = await uploadWhile(p, 'owner', (tx) =>
        tx.project.update({ where: { id: p.projectId }, data: { archivedAt: new Date() } }),
      );
      expect(res.status).toBe(409);
      expect(errorCode(res)).toBe('PROJECT_ARCHIVED');
    });

    it('그 사이 광고주에서 빠졌으면 404이고 파일이 남지 않는다', async () => {
      const p = await createProject('참여 해제와 겹친 업로드');
      await prisma.projectMember.create({
        data: { projectId: p.projectId, userId: users.client.id, role: 'CLIENT' },
      });
      const res = await uploadWhile(p, 'client', (tx) =>
        tx.projectMember.deleteMany({ where: { projectId: p.projectId, userId: users.client.id } }),
      );
      expect(res.status).toBe(404);
    });
  });

  describe('요청을 확인한 뒤 워크스페이스 삭제가 먼저 끝난 경우', () => {
    /**
     * "앞선 요청"이 워크스페이스를 삭제 표시한 채(커밋 전) API 요청을 보낸다. API는 트랜잭션 밖 확인(requireProject)에서
     * 아직 삭제되지 않은 값을 보고 진행하다가 워크스페이스 행 잠금에서 기다린다. 그 뒤 삭제를 커밋하면
     * "확인한 뒤, 쓰기 직전에 삭제가 먼저 끝난" 순서가 매번 같게 만들어진다.
     * 이 파일의 다른 테스트가 같은 워크스페이스를 쓰므로 끝나면 삭제 표시를 되돌린다.
     */
    const sendWhileWorkspaceDeleted = async (send: () => request.Test) => {
      try {
        // 객체로 감싸 돌려준다. 약속(Promise)을 그대로 돌려주면 트랜잭션이 그 요청이 끝나기를 기다린 뒤에야 커밋하는데,
        // 요청은 이 트랜잭션의 잠금을 기다리므로 서로 기다리게 된다
        const { pending } = await other.$transaction(
          async (tx) => {
            await tx.workspace.update({
              where: { id: workspaceId },
              data: { deletedAt: new Date() },
            });
            const pending = send().then((r) => r);
            await waitUntilBlocked(tx, pending);
            return { pending };
          },
          { timeout: 10_000 },
        );
        return await pending;
      } finally {
        await prisma.workspace.update({ where: { id: workspaceId }, data: { deletedAt: null } });
      }
    };

    it('파일 업로드는 404이고 파일 행이 생기지 않는다', async () => {
      const p = await createProject('삭제와 겹친 업로드');
      const photo = await pngPhoto();
      const res = await sendWhileWorkspaceDeleted(() =>
        api('owner').upload(`/projects/${p.pid}/files`, photo, '삭제중.png', { kind: 'REFERENCE' }),
      );
      expect(res.status).toBe(404);
      expect(await prisma.file.count({ where: { projectId: p.projectId } })).toBe(0);
    });

    it('프로젝트 수정은 404이고 값이 바뀌지 않는다', async () => {
      const p = await createProject('삭제와 겹친 수정');
      const res = await sendWhileWorkspaceDeleted(() =>
        api('owner').patch(`/projects/${p.pid}`, { title: '바뀌면 안 되는 제목' }),
      );
      expect(res.status).toBe(404);
      const row = await prisma.project.findUniqueOrThrow({ where: { id: p.projectId } });
      expect(row.title).toBe('삭제와 겹친 수정');
    });
  });
});
