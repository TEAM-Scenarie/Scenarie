// AI 시안·사용량 묶음 e2e 테스트: 생성 취소, 이미지를 고른 승인, 의견 공개 범위 없음,
// 계정별 단가, 사용량 상세 내역·CSV. 요금제는 계정(대표) 단위라 사용량을 세는 테스트는 대표 계정을 새로 만든다 (freshOwner).
// 실제 앱·DB·Redis 작업 큐·워커로 실행하고, AI 생성만 가짜 생성기(AI_PROVIDER=mock)를 쓴다. 메일은 모아서 확인한다.
// 시안 생성 요청은 같은 IP 분당 10회 제한이 있어, 새 API가 아닌 생성 요청은 서비스를 직접 부른다 (createDraft).
// 실행: npm run test:e2e   (MySQL·Redis 필요: npm run db:up)
import { getQueueToken } from '@nestjs/bullmq';
import { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { GenerationJob, Prisma } from '../src/generated/prisma/client';
import { Queue } from 'bullmq';
import sharp from 'sharp';
import request from 'supertest';
import type { App } from 'supertest/types';
import { kstMonthRange, currentKstMonth } from '../src/core/common/utils/month';
import { AppException } from '../src/core/errors';
import {
  GenerateImagesInput,
  IMAGE_GENERATOR,
  ImageGenerator,
} from '../src/core/infra/ai/image-generator';
import { Mail, MailService } from '../src/core/infra/mail/mail.service';
import { PrismaService } from '../src/core/infra/prisma/prisma.service';
import { GENERATION_QUEUE, GenerationJobData } from '../src/core/infra/queue/queues';
import { AuthService } from '../src/domains/auth/auth.service';
import { DraftService } from '../src/domains/drafts/draft.service';
import { GenerationService } from '../src/domains/drafts/generation.service';
import { FileService } from '../src/domains/files/file.service';
import { UsageService } from '../src/domains/usage/usage.service';

process.env.AI_PROVIDER = 'mock';
process.env.AI_MOCK_DELAY_MS = '50';
process.env.AI_IMAGE_SIZE = '256x256';
process.env.AI_IMAGE_UNIT_PRICE_KRW = '500';

const run = Date.now();
let seq = 0;
const publicId = () => `01DUP${String(run).slice(-12)}${String(++seq).padStart(9, '0')}`;
const mails: Mail[] = [];

type Who = 'owner' | 'manager' | 'assignee' | 'member' | 'teamClient' | 'client' | 'outsider';

interface Image {
  fileId: string;
  index: number;
}
interface Version {
  id: string;
  status: string;
  reviewStatus: string;
  images: Image[];
  job: { status: string; errorCode: string | null; errorMessage: string | null } | null;
  approval: { imageIndex: number | null; image: Image | null; note: string | null } | null;
  commentCount: number;
  draft: { id: string; status: string };
}
interface Comment {
  id: string;
  body: string;
}
interface Ctx {
  wid: string;
  pid: string;
  workspaceId: bigint;
  projectId: bigint;
}

describe('AI 시안·사용량 묶음 (e2e)', () => {
  let app: NestExpressApplication;
  let http: App;
  let prisma: PrismaService;
  let drafts: DraftService;
  let usage: UsageService;
  let queue: Queue<GenerationJobData>;
  const t = {} as Record<Who, string>;
  const users = {} as Record<Who, { id: bigint; publicId: string; email: string }>;

  const api = (who: Who) => ({
    get: (path: string) =>
      request(http).get(`/api/v1${path}`).set('Authorization', `Bearer ${t[who]}`),
    post: (path: string, body?: object) =>
      request(http).post(`/api/v1${path}`).set('Authorization', `Bearer ${t[who]}`).send(body),
    patch: (path: string, body: object) =>
      request(http).patch(`/api/v1${path}`).set('Authorization', `Bearer ${t[who]}`).send(body),
    put: (path: string, body: object) =>
      request(http).put(`/api/v1${path}`).set('Authorization', `Bearer ${t[who]}`).send(body),
  });
  const data = <T>(res: request.Response) => (res.body as { data: T }).data;
  const errorCode = (res: request.Response) => (res.body as { error: { code: string } }).error.code;
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  async function until<T>(read: () => Promise<T>, done: (v: T) => boolean): Promise<T> {
    for (let i = 0; i < 150; i++) {
      const v = await read();
      if (done(v)) return v;
      await sleep(100);
    }
    throw new Error('기다리던 상태가 되지 않음');
  }
  const version = async (vid: string, who: Who = 'owner') =>
    data<Version>(await api(who).get(`/draft-versions/${vid}`).expect(200));
  // 끝날 때까지는 DB에서 상태만 보고, 끝난 뒤 API로 한 번 읽는다.
  // API로 0.1초마다 읽으면 생성이 느린 실행(첫 실행 등)에서 같은 API의 분당 요청 한도(120회)를 넘어 429가 난다
  const waitDone = async (vid: string) => {
    await until(
      () =>
        prisma.draftVersion.findUniqueOrThrow({
          where: { publicId: vid },
          select: { status: true },
        }),
      (v) => ['READY', 'FAILED', 'CANCELLED'].includes(v.status),
    );
    return version(vid);
  };
  const jobRow = (id: bigint) => prisma.generationJob.findUniqueOrThrow({ where: { id } });
  const usageTypes = async (jobId: bigint) =>
    (
      await prisma.usageEntry.findMany({
        where: { generationJobId: jobId },
        orderBy: { id: 'asc' },
      })
    ).map((e) => `${e.type}:${e.quantity}`);
  const liveImages = (versionId: bigint) =>
    prisma.file.count({ where: { draftVersionId: versionId, deletedAt: null } });

  /**
   * 대표('owner')를 새 계정으로 바꾼다. 요금제·사용량은 계정 단위라 앞선 테스트가 쓴 장수·단가가 섞이지 않게
   * 사용량을 세는 테스트 앞에서 부른다. 그 뒤 newProject는 새 대표의 작업실을 만든다
   */
  async function freshOwner() {
    const u = await prisma.user.create({
      data: {
        publicId: publicId(),
        email: `dup-owner.${run}.${seq}@example.com`,
        name: 'owner',
        emailVerifiedAt: new Date(),
      },
    });
    users.owner = u;
    t.owner = (await app.get(AuthService).startSession(u, {})).accessToken;
  }

  /** 워크스페이스 + 프로젝트 + 브리프. 팀원(manager·assignee·member·teamClient)과 광고주를 붙인다 */
  async function newProject(name: string, title = name): Promise<Ctx> {
    const ws = data<{ id: string }>(
      await api('owner').post('/workspaces', { name, businessType: 'STUDIO' }).expect(201),
    );
    const pid = data<{ id: string }>(
      await api('owner')
        .post(`/workspaces/${ws.id}/projects`, { title, clientName: '광고주' })
        .expect(201),
    ).id;
    const project = await prisma.project.findUniqueOrThrow({ where: { publicId: pid } });
    const wsId = project.workspaceId;
    await prisma.workspaceMember.createMany({
      data: [
        { workspaceId: wsId, userId: users.manager.id, role: 'MANAGER' },
        { workspaceId: wsId, userId: users.assignee.id, role: 'MEMBER' },
        { workspaceId: wsId, userId: users.member.id, role: 'MEMBER' },
        { workspaceId: wsId, userId: users.teamClient.id, role: 'MEMBER' },
      ],
    });
    await prisma.projectMember.createMany({
      data: [
        { projectId: project.id, userId: users.assignee.id, role: 'ASSIGNEE' },
        // 워크스페이스 MEMBER이면서 이 프로젝트의 광고주로도 등록된 사람 (볼 수는 있지만 편집 권한은 없음)
        { projectId: project.id, userId: users.teamClient.id, role: 'CLIENT' },
        { projectId: project.id, userId: users.client.id, role: 'CLIENT' },
      ],
    });
    await api('owner')
      .put(`/projects/${pid}/brief`, { productName: name, color: ['파랑'] })
      .expect(200);
    return { wid: ws.id, pid, workspaceId: wsId, projectId: project.id };
  }

  /** 시안 생성 요청 (서비스 직접 호출: 생성 요청 API의 IP 제한을 피하려고) */
  const createDraft = (
    ctx: Ctx,
    body: { title: string; imageCount?: number; instructions?: string },
  ) => drafts.createDraft(users.owner.id, ctx.pid, body);

  async function readyVersion(
    ctx: Ctx,
    imageCount: number,
    title = '준비된 시안',
  ): Promise<Version> {
    const created = await createDraft(ctx, { title, imageCount });
    const v = await waitDone(created.id);
    expect(v.status).toBe('READY');
    return v;
  }

  /**
   * 생성 요청 API가 만드는 것과 같은 행(묶음·버전 QUEUED·작업 QUEUED·사용량 예약)을 DB에 직접 만든다.
   * 큐에는 넣지 않으므로 워커가 가져가지 않는다 (대기 중인 작업을 테스트에서 붙잡아 두려고)
   */
  async function queuedRow(ctx: Ctx, requestedBy: Who = 'owner') {
    const draft = await prisma.draft.create({
      data: {
        publicId: publicId(),
        projectId: ctx.projectId,
        title: '대기 중 작업',
        createdById: users[requestedBy].id,
      },
    });
    const v = await prisma.draftVersion.create({
      data: {
        publicId: publicId(),
        draftId: draft.id,
        version: 1,
        prompt: 'queued row',
        referenceFileIds: [],
        imageCount: 1,
        requestedById: users[requestedBy].id,
      },
    });
    const job = await prisma.generationJob.create({
      data: {
        publicId: publicId(),
        draftVersionId: v.id,
        provider: 'mock',
        requestedById: users[requestedBy].id,
      },
    });
    await prisma.usageEntry.create({
      data: {
        workspaceId: ctx.workspaceId,
        userId: users.owner.id,
        projectId: ctx.projectId,
        generationJobId: job.id,
        type: 'RESERVE',
        quantity: 1,
        unitPriceKrw: 500,
        amountKrw: 500,
      },
    });
    return { vid: v.publicId, versionId: v.id, jobId: job.id, jobPublicId: job.publicId };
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
    drafts = app.get(DraftService);
    usage = app.get(UsageService);
    queue = app.get<Queue<GenerationJobData>>(getQueueToken(GENERATION_QUEUE));
    jest.spyOn(MailService.prototype, 'send').mockImplementation((m: Mail) => {
      mails.push(m);
      return Promise.resolve();
    });

    const auth = app.get(AuthService);
    const whos: Who[] = [
      'owner',
      'manager',
      'assignee',
      'member',
      'teamClient',
      'client',
      'outsider',
    ];
    for (const who of whos) {
      const u = await prisma.user.create({
        data: {
          publicId: publicId(),
          email: `dup-${who.toLowerCase()}.${run}@example.com`,
          name: who,
          emailVerifiedAt: new Date(),
        },
      });
      users[who] = u;
      t[who] = (await auth.startSession(u, {})).accessToken;
    }
  });

  afterAll(async () => {
    jest.restoreAllMocks();
    await app?.close();
  });

  // ---------- 1. 생성 취소 ----------

  describe('생성 취소 POST /draft-versions/:vid/cancel', () => {
    const systemCancel = (jobId: bigint) =>
      app.get(GenerationService).cancel(jobId, { errorCode: 'CANCELLED', errorMessage: '정리' });
    let ctx: Ctx;
    beforeAll(async () => {
      ctx = await newProject('생성 취소');
    });

    it('대기 중인 생성: 큐에서 지우고 작업·버전 CANCELLED, 예약 반환, 활동 기록. 다시 시도할 수 있다', async () => {
      const row = await queuedRow(ctx);
      // 워커가 가져가지 않게 한참 뒤로 미뤄 둔 작업 (큐 상태: delayed)
      await queue.add(
        'generate',
        { jobId: row.jobPublicId },
        { jobId: row.jobPublicId, delay: 60 * 60_000 },
      );

      const v = data<Version>(
        await api('owner').post(`/draft-versions/${row.vid}/cancel`).expect(200),
      );
      expect(v.status).toBe('CANCELLED');
      expect(v.job).toMatchObject({ status: 'CANCELLED', errorCode: 'CANCELLED' });
      expect(await queue.getJob(row.jobPublicId)).toBeUndefined();
      expect(await usageTypes(row.jobId)).toEqual(['RESERVE:1', 'RELEASE:1']);
      const log = await prisma.activityLog.findFirstOrThrow({
        where: { action: 'draft_version.cancelled', targetId: row.versionId },
      });
      expect(log.actorId).toBe(users.owner.id);
      // 광고주의 활동 기록에는 나오지 않는다
      const clientLogs = data<{ action: string }[]>(
        await api('client').get(`/projects/${ctx.pid}/activities`).expect(200),
      );
      expect(clientLogs.map((a) => a.action)).not.toContain('draft_version.cancelled');

      // 두 번째 취소는 이미 취소된 버전이라 200이고 아무것도 바꾸지 않는다 (반환·활동 기록 한 번)
      expect(
        data<Version>(await api('owner').post(`/draft-versions/${row.vid}/cancel`).expect(200))
          .status,
      ).toBe('CANCELLED');
      expect(await usageTypes(row.jobId)).toEqual(['RESERVE:1', 'RELEASE:1']);
      expect(
        await prisma.activityLog.count({
          where: { action: 'draft_version.cancelled', targetId: row.versionId },
        }),
      ).toBe(1);

      // 취소한 버전은 재시도로 다시 만들 수 있다 (새 작업 + 새 예약)
      await api('owner').post(`/draft-versions/${row.vid}/retry`).expect(200);
      expect((await waitDone(row.vid)).status).toBe('READY');
    });

    it('공급사 호출 중에는 취소할 수 없고, 끝까지 만들어 청구한다', async () => {
      const generator = app.get<ImageGenerator>(IMAGE_GENERATOR);
      const original = generator.generate.bind(generator);
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      jest
        .spyOn(generator, 'generate')
        .mockImplementationOnce(async (input: GenerateImagesInput) => {
          await gate; // 취소가 들어올 때까지 공급사 응답을 붙잡아 둔다
          return original(input);
        });

      const created = await createDraft(ctx, { title: '생성 중 취소', imageCount: 2 });
      await until(
        () =>
          prisma.draftVersion.findUniqueOrThrow({
            where: { publicId: created.id },
            select: { status: true },
          }),
        (v) => v.status === 'GENERATING', // API가 아니라 DB로 본다 (waitDone 주석: 분당 요청 한도)
      );
      const row = await prisma.draftVersion.findUniqueOrThrow({
        where: { publicId: created.id },
        include: { jobs: true },
      });
      const jobId = row.jobs[0].id;

      try {
        expect(
          errorCode(await api('assignee').post(`/draft-versions/${created.id}/cancel`).expect(409)),
        ).toBe('INVALID_DRAFT_STATE');
      } finally {
        release();
      }

      const job = await until<GenerationJob>(
        () => jobRow(jobId),
        (j) => j.status !== 'RUNNING',
      );
      expect(job).toMatchObject({ status: 'SUCCEEDED', model: 'mock-v1' });
      expect(await liveImages(row.id)).toBe(2);
      expect(await usageTypes(jobId)).toEqual(['RESERVE:2', 'CONFIRM:2']);
    });

    it('이미지를 저장한 직후 취소가 들어오면 결과 반영이 거절되고, 그 시도에서 저장한 이미지를 지운다', async () => {
      const files = app.get(FileService);
      const save = files.saveDraftImage.bind(files);
      jest
        .spyOn(files, 'saveDraftImage')
        .mockImplementationOnce(async (params: Parameters<FileService['saveDraftImage']>[0]) => {
          const id = await save(params);
          // 이미지 저장과 결과 반영(SUCCEEDED) 사이에 취소가 커밋되는 상황
          const v = await prisma.draftVersion.findUniqueOrThrow({
            where: { id: params.draftVersionId },
          });
          const running = await prisma.generationJob.findFirstOrThrow({
            where: { draftVersionId: v.id },
          });
          await systemCancel(running.id);
          return id;
        });

      const created = await createDraft(ctx, { title: '저장 직후 취소', imageCount: 1 });
      const row = await prisma.draftVersion.findUniqueOrThrow({
        where: { publicId: created.id },
        include: { jobs: true },
      });
      const job = await until<GenerationJob>(
        () => jobRow(row.jobs[0].id),
        (j) => j.model !== null,
      );
      expect(job.status).toBe('CANCELLED');
      expect((await version(created.id)).status).toBe('CANCELLED');
      expect(await liveImages(row.id)).toBe(0);
      expect(await usageTypes(job.id)).toEqual(['RESERVE:1', 'RELEASE:1']);
    });

    it('권한: 광고주·담당 아닌 MEMBER는 404, 편집 권한 없는 참여자는 403, 요청한 본인·담당자는 취소할 수 있다', async () => {
      const row = await queuedRow(ctx);
      await api('client').post(`/draft-versions/${row.vid}/cancel`).expect(404);
      await api('member').post(`/draft-versions/${row.vid}/cancel`).expect(404);
      expect(
        errorCode(await api('teamClient').post(`/draft-versions/${row.vid}/cancel`).expect(403)),
      ).toBe('FORBIDDEN');
      expect(await usageTypes(row.jobId)).toEqual(['RESERVE:1']); // 아무것도 바뀌지 않음
      await api('assignee').post(`/draft-versions/${row.vid}/cancel`).expect(200);

      // 편집 권한은 없어도 생성을 요청한 본인이면 취소할 수 있다
      const own = await queuedRow(ctx, 'teamClient');
      await api('teamClient').post(`/draft-versions/${own.vid}/cancel`).expect(200);
    });

    it('이미 만들어진 버전은 409, 보관된 프로젝트에서도 진행 중인 생성은 취소된다', async () => {
      const ready = await readyVersion(ctx, 1);
      expect(
        errorCode(await api('owner').post(`/draft-versions/${ready.id}/cancel`).expect(409)),
      ).toBe('INVALID_DRAFT_STATE');

      const archivedCtx = await newProject('보관 중 취소');
      const row = await queuedRow(archivedCtx);
      await api('owner').post(`/projects/${archivedCtx.pid}/archive`).expect(200);
      await api('owner').post(`/draft-versions/${row.vid}/cancel`).expect(200);
      expect(await usageTypes(row.jobId)).toEqual(['RESERVE:1', 'RELEASE:1']);
    });

    /**
     * 워커가 이미지를 저장했지만 결과를 반영하기 전인 상태를 만든다:
     * 작업 RUNNING·버전 GENERATING + 그 버전에 시안 이미지 한 장 (워커가 저장 직후 멈춘 것과 같은 DB 상태)
     */
    async function savedButUnapplied() {
      const row = await queuedRow(ctx);
      await prisma.generationJob.update({
        where: { id: row.jobId },
        data: { status: 'RUNNING', startedAt: new Date(), attempts: 1 },
      });
      await prisma.draftVersion.update({
        where: { id: row.versionId },
        data: { status: 'GENERATING' },
      });
      const buffer = await sharp({
        create: { width: 16, height: 16, channels: 3, background: '#3366ff' },
      })
        .png()
        .toBuffer();
      const fileId = await app.get(FileService).saveDraftImage({
        project: { id: ctx.projectId, publicId: ctx.pid },
        draftVersionId: row.versionId,
        versionNumber: 1,
        index: 0,
        uploadedById: users.owner.id,
        buffer,
      });
      const file = await prisma.file.findUniqueOrThrow({ where: { id: fileId } });
      return { ...row, filePublicId: file.publicId };
    }

    it('결과 반영 전에 저장된 이미지는 버전 상세에 나오지 않고 내려받을 수 없으며, 취소하면 함께 지워진다', async () => {
      const row = await savedButUnapplied();
      // 생성 중: 저장 도중의 이미지는 팀에게도 보이지 않는다
      const generating = await version(row.vid);
      expect(generating.status).toBe('GENERATING');
      expect(generating.images).toEqual([]);
      await api('owner').get(`/files/${row.filePublicId}/download`).expect(404);
      await api('assignee')
        .get(`/files/${row.filePublicId}/download?variant=thumbnail`)
        .expect(404);

      // 취소: 예약 전체 반환과 함께 그 버전의 이미지도 지운다 (워커가 정리하지 못한 경우에도 남지 않게)
      await api('owner').post(`/draft-versions/${row.vid}/cancel`).expect(409);
      await systemCancel(row.jobId);
      expect(await usageTypes(row.jobId)).toEqual(['RESERVE:1', 'RELEASE:1']);
      expect(await liveImages(row.versionId)).toBe(0);
      const cancelled = await version(row.vid);
      expect(cancelled).toMatchObject({ status: 'CANCELLED', images: [] });
      await api('owner').get(`/files/${row.filePublicId}/download`).expect(404);

      // 큐가 같은 작업을 다시 넘겨줘도 아무것도 바뀌지 않는다
      await app.get(GenerationService).run(row.jobPublicId, 2, 3);
      expect(await liveImages(row.versionId)).toBe(0);
      expect(await usageTypes(row.jobId)).toEqual(['RESERVE:1', 'RELEASE:1']);
    });

    it('끝나지 않은 작업을 실패로 정리할 때도 결과 반영 전에 저장된 이미지를 지운다', async () => {
      const row = await savedButUnapplied();
      expect(await app.get(GenerationService).failUnfinished(row.jobPublicId)).toBe(true);
      expect(await liveImages(row.versionId)).toBe(0);
      expect(await usageTypes(row.jobId)).toEqual(['RESERVE:1', 'RELEASE:1']);
      expect(await version(row.vid)).toMatchObject({ status: 'FAILED', images: [] });
      await api('owner').get(`/files/${row.filePublicId}/download`).expect(404);
    });

    it('READY가 아닌 버전에 이미지 행이 남아 있어도 버전 상세·다운로드에 나오지 않는다', async () => {
      // 버전 상태가 끝난 뒤 이미지가 저장된 경우 (취소 커밋 뒤 워커의 저장이 끝나고 정리 전에 멈춤)
      const row = await savedButUnapplied();
      await prisma.draftVersion.update({
        where: { id: row.versionId },
        data: { status: 'CANCELLED' },
      });
      expect(await liveImages(row.versionId)).toBe(1);
      expect((await version(row.vid)).images).toEqual([]);
      await api('owner').get(`/files/${row.filePublicId}/download`).expect(404);
    });
  });

  // ---------- 2. 이미지를 고른 승인 ----------

  describe('이미지를 지정한 승인', () => {
    it('없는 이미지 번호는 400이고 상태가 바뀌지 않으며, 고른 이미지는 승인 기록·버전 상세·공유 링크에 나온다', async () => {
      const ctx = await newProject('이미지 승인');
      const v = await readyVersion(ctx, 2);
      await api('owner').post(`/draft-versions/${v.id}/review`).expect(200);

      // 형식 범위 밖(0~3)
      await api('client').post(`/draft-versions/${v.id}/approve`, { imageIndex: 4 }).expect(400);
      // 형식은 맞지만 이 버전에는 0·1번만 있다
      const missing = await api('client')
        .post(`/draft-versions/${v.id}/approve`, { imageIndex: 2 })
        .expect(400);
      expect(errorCode(missing)).toBe('VALIDATION_FAILED');
      const unchanged = await version(v.id);
      expect(unchanged).toMatchObject({ reviewStatus: 'IN_REVIEW', approval: null });
      expect(unchanged.draft.status).toBe('OPEN');

      const approved = data<Version>(
        await api('client')
          .post(`/draft-versions/${v.id}/approve`, { note: '두 번째 컷', imageIndex: 1 })
          .expect(200),
      );
      expect(approved.approval).toMatchObject({ imageIndex: 1, note: '두 번째 컷' });
      expect(approved.approval?.image?.fileId).toBe(v.images[1].fileId);
      const record = await prisma.approval.findFirstOrThrow({
        where: { draftVersion: { publicId: v.id } },
      });
      expect(record.imageIndex).toBe(1);
      const log = await prisma.activityLog.findFirstOrThrow({
        where: { action: 'draft_version.approved', projectId: ctx.projectId },
      });
      expect(log.payload).toMatchObject({ imageIndex: 1 });

      const link = data<{ token: string }>(
        await api('owner').post(`/draft-versions/${v.id}/share-links`, {}).expect(201),
      );
      const shared = data<{ coverFileId: string | null; files: { id: string }[] }>(
        await request(http).get(`/api/v1/shared/${link.token}`).expect(200),
      );
      expect(shared.coverFileId).toBe(v.images[1].fileId);
      expect(shared.files.map((f) => f.id)).toContain(shared.coverFileId);
    });

    it('imageIndex에 빈 문자열·true/false를 보내면 0·1번 이미지로 바뀌지 않고 400이다', async () => {
      const ctx = await newProject('승인 형식');
      const v = await readyVersion(ctx, 2);
      await api('owner').post(`/draft-versions/${v.id}/review`).expect(200);
      for (const imageIndex of ['', ' ', false, true]) {
        expect(
          errorCode(
            await api('client').post(`/draft-versions/${v.id}/approve`, { imageIndex }).expect(400),
          ),
        ).toBe('VALIDATION_FAILED');
      }
      expect(await version(v.id)).toMatchObject({ reviewStatus: 'IN_REVIEW', approval: null });
      // null은 생략과 같이 버전 전체 승인
      const approved = data<Version>(
        await api('client')
          .post(`/draft-versions/${v.id}/approve`, { imageIndex: null })
          .expect(200),
      );
      expect(approved.approval).toMatchObject({ imageIndex: null, image: null });
    });

    it('워크스페이스 멤버이면서 광고주인 사람의 승인·수정 요청 응답은 버전 상세 조회와 같은 팀 화면이다', async () => {
      const ctx = await newProject('겸직 광고주');
      type TeamDetail = Version & { prompt: string | null };
      const changed = await readyVersion(ctx, 1, '수정 요청');
      await api('owner').post(`/draft-versions/${changed.id}/review`).expect(200);
      await api('owner')
        .post(`/draft-versions/${changed.id}/comments`, { body: '팀끼리' })
        .expect(201);
      const res = data<TeamDetail>(
        await api('teamClient')
          .post(`/draft-versions/${changed.id}/request-changes`, { note: '배경 교체' })
          .expect(200),
      );
      const seen = data<TeamDetail>(
        await api('teamClient').get(`/draft-versions/${changed.id}`).expect(200),
      );
      expect(res.prompt).not.toBeNull();
      expect(res.job).not.toBeNull();
      expect(res.commentCount).toBe(2); // 팀 의견 + 수정 요청
      expect(res).toEqual(seen);

      const approvedV = await readyVersion(ctx, 1, '승인');
      await api('owner').post(`/draft-versions/${approvedV.id}/review`).expect(200);
      const approved = data<TeamDetail>(
        await api('teamClient').post(`/draft-versions/${approvedV.id}/approve`, {}).expect(200),
      );
      expect(approved.prompt).not.toBeNull();
      expect(approved.job).not.toBeNull();
      // 워크스페이스 멤버가 아닌 광고주는 지금처럼 광고주 화면
      const other = await readyVersion(ctx, 1, '광고주 승인');
      await api('owner').post(`/draft-versions/${other.id}/review`).expect(200);
      const byClient = data<TeamDetail>(
        await api('client').post(`/draft-versions/${other.id}/approve`, {}).expect(200),
      );
      expect(byClient).toMatchObject({ prompt: null, job: null });
    });

    it('imageIndex를 생략하면 지금처럼 버전 전체를 승인하고 대표 이미지는 없다', async () => {
      const ctx = await newProject('전체 승인');
      const v = await readyVersion(ctx, 1);
      await api('owner').post(`/draft-versions/${v.id}/review`).expect(200);
      const approved = data<Version>(
        await api('client').post(`/draft-versions/${v.id}/approve`, {}).expect(200),
      );
      expect(approved.approval).toMatchObject({ imageIndex: null, image: null });
      const link = data<{ token: string }>(
        await api('owner').post(`/draft-versions/${v.id}/share-links`, {}).expect(201),
      );
      const shared = data<{ coverFileId: string | null }>(
        await request(http).get(`/api/v1/shared/${link.token}`).expect(200),
      );
      expect(shared.coverFileId).toBeNull();
    });
  });

  // ---------- 3. 의견 공개 범위 없음 ----------

  describe('의견 (공개 범위 없음)', () => {
    it('의견은 버전을 볼 수 있는 참여자 모두가 본다. visibility 칸은 받지 않는다', async () => {
      const ctx = await newProject('의견 공개');
      const v = await readyVersion(ctx, 1);
      const post = (who: Who, body: object) =>
        api(who).post(`/draft-versions/${v.id}/comments`, body);

      // 검토 요청 전 의견도 공개 뒤에는 광고주가 본다 (버전을 볼 수 있으면 의견도 다 본다)
      await post('owner', { body: '원가가 높음' }).expect(201);
      await post('owner', { body: 'x', visibility: 'INTERNAL' }).expect(400);
      // 검토 요청 전 버전은 광고주에게 없다 (404)
      await post('client', { body: '미리' }).expect(404);

      await api('owner').post(`/draft-versions/${v.id}/review`).expect(200);
      await post('manager', { body: '확인 부탁드려요' }).expect(201);
      await post('client', { body: '좋아요' }).expect(201);
      await api('client')
        .post(`/draft-versions/${v.id}/request-changes`, { note: '배경 교체' })
        .expect(200);

      const all = ['원가가 높음', '확인 부탁드려요', '좋아요', '[수정 요청] 배경 교체'];
      for (const who of ['client', 'assignee', 'teamClient'] as const) {
        const view = data<Comment[]>(
          await api(who).get(`/draft-versions/${v.id}/comments`).expect(200),
        );
        expect(view.map((c) => c.body)).toEqual(all);
        expect(view[0]).not.toHaveProperty('visibility');
      }
      expect((await version(v.id, 'client')).commentCount).toBe(4);
      expect((await version(v.id, 'assignee')).commentCount).toBe(4);
    });

    it('의견의 imageIndex는 요청 장수가 아니라 버전에 실제로 있는 이미지 번호로 확인한다', async () => {
      const ctx = await newProject('이미지 의견');
      // 4장을 요청했는데 2장만 만들어진 버전 (요청 장수만 4로 바꿔 같은 상태를 만든다)
      const v = await readyVersion(ctx, 2);
      await prisma.draftVersion.update({ where: { publicId: v.id }, data: { imageCount: 4 } });
      const post = (vid: string, body: object) =>
        api('owner').post(`/draft-versions/${vid}/comments`, body);

      const missing = await post(v.id, { body: '네 번째 컷', imageIndex: 3 }).expect(400);
      expect(errorCode(missing)).toBe('VALIDATION_FAILED');
      expect(
        data<{ imageIndex: number }>(
          await post(v.id, { body: '두 번째 컷', imageIndex: 1 }).expect(201),
        ).imageIndex,
      ).toBe(1);

      // 이미지가 없는 버전(생성 대기 중)에는 번호를 단 의견을 받지 않고, 번호 없는 의견은 받는다
      const queued = await queuedRow(ctx);
      expect(errorCode(await post(queued.vid, { body: '첫 컷', imageIndex: 0 }).expect(400))).toBe(
        'VALIDATION_FAILED',
      );
      await post(queued.vid, { body: '버전 전체' }).expect(201);
      // null도 생략과 같은 뜻(버전 전체 의견). 의견 응답의 imageIndex(null)를 그대로 보내도 된다
      for (const vid of [v.id, queued.vid]) {
        expect(
          data<{ imageIndex: number | null }>(
            await post(vid, { body: '전체 의견(null)', imageIndex: null }).expect(201),
          ).imageIndex,
        ).toBeNull();
      }
      // 빈 문자열은 0번 이미지로 바뀌지 않고 400
      expect(errorCode(await post(v.id, { body: 'x', imageIndex: '' }).expect(400))).toBe(
        'VALIDATION_FAILED',
      );
      expect(
        await prisma.draftComment.count({
          where: { draftVersionId: { in: [queued.versionId] }, imageIndex: { not: null } },
        }),
      ).toBe(0);

      // 정리: 큐에 넣지 않은 작업이라 실패로 끝내 둔다 (예약도 반환)
      await app.get(GenerationService).failUnfinished(queued.jobPublicId);
    });
  });

  // ---------- 4. 계정별 단가 ----------

  describe('계정별 단가', () => {
    beforeEach(freshOwner);

    it('운영자가 정한 단가가 예약·예상 사용량·조회 응답에 적용되고, 고객 API로는 바꿀 수 없다', async () => {
      const ctx = await newProject('계약 조건');
      type Summary = { plan: Record<string, unknown> };
      let summary = data<Summary>(await api('owner').get('/me/usage').expect(200));
      expect(summary.plan).toEqual({
        unitPriceKrw: 500,
        unitPriceSource: 'DEFAULT',
        edition: 'FREE', // 라이선스가 없는 계정 = 무료 (판 기본값이 비어 있어 출처는 서버 기본값)
        discountPercent: 0,
      });

      const shown = await usage.setUnitPrice(users.owner.publicId, 700.5);
      expect(shown.plan).toMatchObject({ unitPriceKrw: 700.5 });
      summary = data<Summary>(await api('owner').get('/me/usage').expect(200));
      expect(summary.plan).toEqual({
        unitPriceKrw: 700.5,
        unitPriceSource: 'ACCOUNT',
        edition: 'FREE',
        discountPercent: 0,
      });
      const estimate = data<{ unitPriceKrw: number; amountKrw: number }>(
        await api('manager').get(`/projects/${ctx.pid}/drafts/estimate?imageCount=2`).expect(200),
      );
      expect(estimate).toMatchObject({ unitPriceKrw: 700.5, amountKrw: 1401 });
      // 담당자(MEMBER)에게는 단가·금액·계정 장수를 감추고 요청할 수 있는지만 준다 (usage.model.ts UsageEstimate)
      expect(
        data<unknown>(
          await api('assignee')
            .get(`/projects/${ctx.pid}/drafts/estimate?imageCount=2`)
            .expect(200),
        ),
      ).toMatchObject({ unitPriceKrw: null, amountKrw: null, quota: null, allowed: true });

      const v = await createDraft(ctx, { title: '단가 확인', imageCount: 2 });
      const reserve = await prisma.usageEntry.findFirstOrThrow({
        where: { type: 'RESERVE', generationJob: { draftVersion: { publicId: v.id } } },
      });
      expect(Number(reserve.unitPriceKrw)).toBe(700.5);
      expect(Number(reserve.amountKrw)).toBe(1401);
      await waitDone(v.id);

      // 잘못된 값은 거절 (소수 셋째 자리 단가, 없는 계정)
      const reject = async (p: Promise<unknown>, code: string) => {
        const e = await p.then(
          () => null,
          (err: unknown) => err,
        );
        expect(e).toBeInstanceOf(AppException);
        expect(((e as AppException).getResponse() as { code: string }).code).toBe(code);
      };
      await reject(usage.setUnitPrice(users.owner.publicId, 1.234), 'VALIDATION_FAILED');
      await reject(usage.operatorPlan('01NOTEXISTUSER000000000000'), 'USER_NOT_FOUND');

      // 고객 API(워크스페이스 수정)로는 바꿀 수 없다: 모르는 필드는 400
      await api('owner').patch(`/workspaces/${ctx.wid}`, { aiImageUnitPriceKrw: 0 }).expect(400);

      // default로 되돌리면 서버 기본값
      const reset = await usage.setUnitPrice(users.owner.publicId, null);
      expect(reset.plan).toEqual({
        unitPriceKrw: 500,
        unitPriceSource: 'DEFAULT',
        edition: 'FREE',
        discountPercent: 0,
      });
    });

    it('소수 단가의 예상 금액·월 확정 금액은 원장(Decimal)과 같은 값이다', async () => {
      const ctx = await newProject('소수 단가');
      await usage.setUnitPrice(users.owner.publicId, 0.29);
      // 0.29 × 3을 JS 숫자로 곱하면 0.8699999999999999가 된다
      const estimate = data<{ amountKrw: number }>(
        await api('owner').get(`/projects/${ctx.pid}/drafts/estimate?imageCount=3`).expect(200),
      );
      expect(estimate.amountKrw).toBe(0.87);

      // 같은 워크스페이스의 두 프로젝트에서 1장(0.29)·2장(0.58)을 확정한다. 0.29 + 0.58도 JS 숫자로는 0.87이 아니다
      const otherPid = data<{ id: string }>(
        await api('owner')
          .post(`/workspaces/${ctx.wid}/projects`, { title: '소수 단가 2', clientName: '광고주' })
          .expect(201),
      ).id;
      await api('owner')
        .put(`/projects/${otherPid}/brief`, { productName: '소수 단가 2', color: ['파랑'] })
        .expect(200);
      await readyVersion(ctx, 1, '한 장');
      await readyVersion({ ...ctx, pid: otherPid }, 2, '두 장');

      const summary = data<{
        confirmed: { images: number; amountKrw: number };
        byProject: { projectId: string; amountKrw: number }[];
      }>(await api('owner').get('/me/usage').expect(200));
      expect(summary.confirmed).toMatchObject({ images: 3, freeImages: 0, amountKrw: 0.87 });
      expect(Object.fromEntries(summary.byProject.map((p) => [p.projectId, p.amountKrw]))).toEqual({
        [ctx.pid]: 0.29,
        [otherPid]: 0.58,
      });
    });

    it('생성 작업을 큐에 넣지 못하면 503과 함께 저장된 묶음·버전 ID를 돌려줘 그 버전을 재시도할 수 있다', async () => {
      const ctx = await newProject('생성 큐 장애');
      const down = jest.spyOn(queue, 'add').mockRejectedValueOnce(new Error('redis unavailable'));
      let failed!: request.Response;
      try {
        failed = await api('owner')
          .post(`/projects/${ctx.pid}/drafts`, { title: '큐 실패', imageCount: 4 })
          .expect(503);
      } finally {
        down.mockRestore();
      }
      const error = (
        failed.body as {
          error: { code: string; details: { draftId: string; versionId: string }[] };
        }
      ).error;
      expect(error.code).toBe('QUEUE_UNAVAILABLE');
      const [target] = error.details;
      const stored = await version(target.versionId);
      expect(stored).toMatchObject({ status: 'FAILED', draft: { id: target.draftId } });
      expect(stored.job?.errorCode).toBe('QUEUE_UNAVAILABLE');
      await api('owner').post(`/draft-versions/${target.versionId}/retry`).expect(200);
      expect((await waitDone(target.versionId)).status).toBe('READY');
      expect(await prisma.draft.count({ where: { projectId: ctx.projectId } })).toBe(1);
    });
  });

  // ---------- 4-1. 큐 등록 오류 뒤의 정리, 사용량 조회 시점 ----------

  describe('큐 등록 오류 뒤의 정리와 사용량 조회 시점', () => {
    beforeEach(freshOwner);
    /** 생성 요청 서비스가 던진 오류의 응답 본문 (서비스를 직접 부르므로 HTTP 응답 대신 예외를 본다) */
    const errorBody = (e: unknown) => {
      expect(e).toBeInstanceOf(AppException);
      return (e as AppException).getResponse() as {
        code: string;
        details: { draftId: string; versionId: string }[];
      };
    };
    const jobOf = (vid: string) =>
      prisma.generationJob.findFirstOrThrow({
        where: { draftVersion: { publicId: vid } },
        orderBy: { id: 'desc' },
      });

    it('큐 등록 호출이 오류를 냈어도 워커가 이미 처리·정산한 작업이면 결과를 덮어쓰지 않고 정상 응답한다', async () => {
      const ctx = await newProject('큐 응답 유실');
      const realAdd = queue.add.bind(queue);
      const lost = jest
        .spyOn(queue, 'add')
        .mockImplementationOnce(async (...args: Parameters<typeof queue.add>) => {
          // 명령은 Redis에서 실행됐고 워커가 생성·정산까지 끝냈는데, 호출한 쪽에는 응답 대신 오류가 온 경우
          await realAdd(...args);
          await until(
            () => prisma.generationJob.findUniqueOrThrow({ where: { publicId: args[1].jobId } }),
            (j) => j.status === 'SUCCEEDED',
          );
          throw new Error('connection closed before the reply arrived');
        });
      let created!: Awaited<ReturnType<typeof createDraft>>;
      try {
        created = await createDraft(ctx, { title: '응답 유실', imageCount: 2 });
      } finally {
        lost.mockRestore();
      }

      // 응답은 지금의 버전 상세 (이미 READY)
      expect(created.status).toBe('READY');
      const job = await jobOf(created.id);
      expect(job).toMatchObject({ status: 'SUCCEEDED', errorCode: null });
      // 확정만 남고 반환은 기록되지 않는다 (예약 2장 = 확정 2장)
      expect(await usageTypes(job.id)).toEqual(['RESERVE:2', 'CONFIRM:2']);
      const v = await version(created.id);
      expect(v.status).toBe('READY');
      expect(v.images).toHaveLength(2);
    });

    it('큐 등록 호출이 오류를 냈어도 워커가 이미 실행 중인 작업이면 정상 응답하고, 생성이 끝나면 확정만 남는다', async () => {
      const ctx = await newProject('큐 응답 유실 실행 중');
      const generator = app.get<ImageGenerator>(IMAGE_GENERATOR);
      const original = generator.generate.bind(generator);
      let finish!: () => void;
      const gate = new Promise<void>((r) => (finish = r));
      const slow = jest
        .spyOn(generator, 'generate')
        .mockImplementationOnce(async (input: GenerateImagesInput) => {
          await gate; // 큐 등록 오류의 정리가 끝날 때까지 공급사 응답을 붙잡아 둔다
          return original(input);
        });
      const realAdd = queue.add.bind(queue);
      const lost = jest
        .spyOn(queue, 'add')
        .mockImplementationOnce(async (...args: Parameters<typeof queue.add>) => {
          await realAdd(...args);
          await until(
            () => prisma.generationJob.findUniqueOrThrow({ where: { publicId: args[1].jobId } }),
            (j) => j.status === 'RUNNING',
          );
          throw new Error('connection closed before the reply arrived');
        });
      let created!: Awaited<ReturnType<typeof createDraft>>;
      try {
        created = await createDraft(ctx, { title: '실행 중 응답 유실', imageCount: 2 });
      } finally {
        lost.mockRestore();
        finish();
      }
      expect(created.status).toBe('GENERATING');
      expect(created.job?.status).toBe('RUNNING');

      expect((await waitDone(created.id)).status).toBe('READY');
      slow.mockRestore();
      const job = await jobOf(created.id);
      expect(job.status).toBe('SUCCEEDED');
      expect(await usageTypes(job.id)).toEqual(['RESERVE:2', 'CONFIRM:2']);
    });

    it('큐 등록이 오류를 내고 아무도 시작하지 않은 작업이면 503, 작업·버전 FAILED, 예약은 한 번 전부 반환된다. 뒤늦게 큐에 있던 작업이 실행돼도 바뀌지 않는다', async () => {
      const ctx = await newProject('큐 등록 실패');
      const down = jest.spyOn(queue, 'add').mockRejectedValueOnce(new Error('redis unavailable'));
      let failure: unknown;
      try {
        await createDraft(ctx, { title: '등록 실패', imageCount: 2 }).catch((e: unknown) => {
          failure = e;
        });
      } finally {
        down.mockRestore();
      }
      const body = errorBody(failure);
      expect(body.code).toBe('QUEUE_UNAVAILABLE');
      const [target] = body.details;
      const job = await jobOf(target.versionId);
      expect(job).toMatchObject({ status: 'FAILED', errorCode: 'QUEUE_UNAVAILABLE' });
      expect((await version(target.versionId)).status).toBe('FAILED');
      expect(await usageTypes(job.id)).toEqual(['RESERVE:2', 'RELEASE:2']);

      // 등록 여부가 불확실했을 뿐 실제로는 큐에 들어가 있었던 경우: 워커가 실행해도 이미 끝난 작업이라 아무것도 하지 않는다
      await queue.add('generate', { jobId: job.publicId }, { jobId: job.publicId });
      await until(
        async () => (await queue.getJob(job.publicId))?.getState(),
        (s) => s === 'completed',
      );
      expect(await jobRow(job.id)).toMatchObject({
        status: 'FAILED',
        errorCode: 'QUEUE_UNAVAILABLE',
      });
      expect((await version(target.versionId)).status).toBe('FAILED');
      expect(await usageTypes(job.id)).toEqual(['RESERVE:2', 'RELEASE:2']);
    });

    /**
     * 이 워크스페이스의 사용량 합계를 읽는 DB 호출(원장 aggregate·groupBy, raw SQL) 중 첫 번째가 끝난 직후,
     * 결과를 돌려주기 전에 commit()을 실행해 커밋한다. 그 뒤의 읽기는 커밋이 끝난 다음에 실행된다.
     * → "한 번의 조회 안에서 읽는 사이에 생성 결과 반영이 커밋되는" 순서를 매번 같게 만든다.
     * 트랜잭션 안의 읽기도 같이 본다: $transaction 콜백이 받는 tx를 감싸 같은 호출을 가로챈다.
     * 다른 워크스페이스에 대한 읽기(다른 테스트의 워커 등)는 그대로 통과시킨다.
     * @returns 커밋이 실제로 끼어들었는지 확인하는 함수와 원래대로 되돌리는 함수
     */
    // accountId: 사용량 합계를 읽는 SQL·조회의 청구 계정(대표) id. 그 id가 들어간 읽기만 가로챈다
    function commitAfterFirstRead(accountId: bigint, commit: () => Promise<void>) {
      let first = true;
      let committed!: () => void;
      const done = new Promise<void>((r) => (committed = r));
      const concerns = (args: unknown[]) =>
        args.some(
          (a) =>
            a === accountId ||
            (typeof a === 'object' &&
              a !== null &&
              (a as { where?: { userId?: unknown } }).where?.userId === accountId),
        );
      const intercept = async <T>(args: unknown[], read: () => PromiseLike<T>): Promise<T> => {
        if (!concerns(args)) return read();
        if (first) {
          first = false;
          const result = await read();
          await commit();
          committed();
          return result;
        }
        await done;
        return read();
      };
      type Reader = (this: unknown, ...args: unknown[]) => PromiseLike<unknown>;
      // 가로채기 전의 원래 함수 (this를 묶지 않은 채로 둔다).
      // 트랜잭션 tx는 없는 속성을 원래 클라이언트에서 찾으므로, 아래 spyOn이 바꾼 prisma.$queryRaw가 tx.$queryRaw로도 보인다.
      // 원래 함수를 부른 쪽(this)으로 실행해야 tx의 읽기가 트랜잭션 밖(새 연결)으로 새지 않는다
      const rawFn = Reflect.get(prisma, '$queryRaw') as Reader;
      const aggregateFn = Reflect.get(prisma.usageEntry, 'aggregate') as Reader;
      const groupByFn = Reflect.get(prisma.usageEntry, 'groupBy') as Reader;
      const wrapDelegate = (delegate: object) =>
        new Proxy(delegate, {
          get(target, prop) {
            const value = Reflect.get(target, prop, target) as unknown;
            if (prop !== 'aggregate' && prop !== 'groupBy') return value;
            return (...args: unknown[]) =>
              intercept(args, () => (value as Reader).apply(target, args));
          },
        });
      const wrapClient = (client: object) =>
        new Proxy(client, {
          get(target, prop) {
            if (prop === 'usageEntry')
              return wrapDelegate(Reflect.get(target, prop, target) as object);
            if (prop === '$queryRaw') {
              return (...args: unknown[]) => intercept(args, () => rawFn.apply(target, args));
            }
            const value = Reflect.get(target, prop, target) as unknown;
            return typeof value === 'function'
              ? (value as (...a: unknown[]) => unknown).bind(target)
              : value;
          },
        });

      const realTx = prisma.$transaction.bind(prisma) as (
        arg: unknown,
        opts?: unknown,
      ) => Promise<unknown>;
      const spies = [
        jest
          .spyOn(prisma, '$transaction')
          .mockImplementation((arg: unknown, opts?: unknown) =>
            typeof arg === 'function'
              ? realTx((tx: object) => (arg as (t: object) => unknown)(wrapClient(tx)), opts)
              : realTx(arg, opts),
          ),
        jest.spyOn(prisma, '$queryRaw').mockImplementation(function (
          this: unknown,
          ...args: unknown[]
        ) {
          return intercept(args, () => rawFn.apply(this, args));
        } as never),
        jest.spyOn(prisma.usageEntry, 'aggregate').mockImplementation(function (
          this: unknown,
          ...args: unknown[]
        ) {
          return intercept(args, () => aggregateFn.apply(this, args));
        } as never),
        jest.spyOn(prisma.usageEntry, 'groupBy').mockImplementation(function (
          this: unknown,
          ...args: unknown[]
        ) {
          return intercept(args, () => groupByFn.apply(this, args));
        } as never),
      ];
      return {
        fired: () => !first,
        restore: () => spies.forEach((s) => s.mockRestore()),
      };
    }

    /** 가로채기 전의 트랜잭션 함수 (commitAfterFirstRead를 켜기 전에 만들어 둔다: 커밋은 가로채지 않는다) */
    type RunTx = (
      fn: (tx: Prisma.TransactionClient) => Promise<void>,
      opts?: { maxWait?: number },
    ) => Promise<void>;
    const originalTx = () => prisma.$transaction.bind(prisma) as unknown as RunTx;

    /**
     * DB 연결 풀에 연결을 미리 여러 개 열어 둔다.
     * 조회 트랜잭션이 연결 하나를 쥔 채 커밋 트랜잭션을 시작하므로 연결이 하나 더 필요하다. 그 연결을 그때 새로 열면
     * (로컬 환경에 따라 수 초) 트랜잭션 시작 대기 시간(maxWait)을 넘거나 조회 트랜잭션의 제한 시간을 써 버릴 수 있다.
     */
    const warmPool = () =>
      Promise.all([1, 2, 3, 4].map(() => prisma.$queryRaw`SELECT SLEEP(0.2) AS s`));

    /** 실행 중(RUNNING)인 1장짜리 작업과 그 예약. 큐에는 넣지 않으므로 워커가 건드리지 않는다 */
    async function runningRow(ctx: Ctx) {
      const row = await queuedRow(ctx);
      await prisma.generationJob.update({
        where: { id: row.jobId },
        data: { status: 'RUNNING', startedAt: new Date() },
      });
      return row;
    }

    /** 생성 결과 반영과 같은 커밋: 작업 SUCCEEDED + 확정 기록 (generation.service.ts run의 결과 반영 트랜잭션) */
    const succeed = (jobId: bigint, runTx: RunTx) => () =>
      runTx(
        async (tx) => {
          await tx.generationJob.update({
            where: { id: jobId },
            data: { status: 'SUCCEEDED', finishedAt: new Date() },
          });
          await usage.settle(tx, jobId, 1);
        },
        { maxWait: 10_000 },
      );

    it('예상 사용량의 확정·생성 중 장수는 같은 순간의 값이다: 조회 도중 생성 결과 반영이 커밋돼도 그 작업이 빠지거나 두 번 세지지 않는다', async () => {
      const ctx = await newProject('조회 시점 예상');
      const row = await runningRow(ctx);
      await warmPool();
      const hook = commitAfterFirstRead(users.owner.id, succeed(row.jobId, originalTx()));
      let estimate!: Awaited<ReturnType<DraftService['estimate']>>;
      try {
        estimate = await drafts.estimate(users.owner.id, ctx.pid, 1);
      } finally {
        hook.restore();
      }
      // 커밋이 실제로 조회 도중에 끼어들었다
      expect(hook.fired()).toBe(true);
      expect(await usageTypes(row.jobId)).toEqual(['RESERVE:1', 'CONFIRM:1']);
      // 반영 전(확정 0 + 생성 중 1)이든 반영 뒤(확정 1 + 생성 중 0)든 합은 1장
      expect(estimate.quota!.used + estimate.quota!.reserved).toBe(1);
      expect(estimate.allowed).toBe(true);
    });

    it('월 사용량 응답의 확정 장수와 장수 현황(used·reserved)은 같은 순간의 값이다', async () => {
      const ctx = await newProject('조회 시점 요약');
      const first = await runningRow(ctx);
      await succeed(first.jobId, originalTx())();
      const row = await runningRow(ctx);
      await warmPool();
      const hook = commitAfterFirstRead(users.owner.id, succeed(row.jobId, originalTx()));
      let summary!: Awaited<ReturnType<UsageService['summary']>>;
      try {
        summary = await usage.summary(users.owner.id);
      } finally {
        hook.restore();
      }
      expect(hook.fired()).toBe(true);
      expect(await usageTypes(row.jobId)).toEqual(['RESERVE:1', 'CONFIRM:1']);
      // 확정 1장 + 실행 중 1장. 어느 순간을 읽었든 확정 합계와 quota.used가 같고, 합은 2장이다
      expect(summary.confirmed.images).toBe(summary.quota.used);
      expect(summary.quota.used + summary.quota.reserved).toBe(2);
    });

    it('확정 장수는 한국 시간 월 경계로 자르고, 지난달에는 생성 중 장수를 세지 않는다', async () => {
      const ctx = await newProject('월 경계');
      const month = currentKstMonth();
      const { start } = kstMonthRange(month);
      const lastMonth = currentKstMonth(new Date(start.getTime() - 1));
      // 지난달 마지막 순간에 확정된 1장, 이번 달 첫 순간에 확정된 1장, 지금 실행 중인 1장
      for (const at of [new Date(start.getTime() - 1), start]) {
        const row = await queuedRow(ctx);
        await prisma.generationJob.update({
          where: { id: row.jobId },
          data: { status: 'SUCCEEDED' },
        });
        await prisma.usageEntry.create({
          data: {
            workspaceId: ctx.workspaceId,
            userId: users.owner.id,
            projectId: ctx.projectId,
            generationJobId: row.jobId,
            type: 'CONFIRM',
            quantity: 1,
            unitPriceKrw: 500,
            amountKrw: 500,
            createdAt: at,
          },
        });
      }
      await runningRow(ctx);

      const now = await usage.quota(prisma, users.owner.id, month);
      expect(now).toMatchObject({ used: 1, reserved: 1 });
      const before = await usage.quota(prisma, users.owner.id, lastMonth);
      expect(before).toMatchObject({ used: 1, reserved: 0 });
    });
  });

  // ---------- 5. 사용량 상세 내역·CSV ----------

  describe('사용량 상세 내역·CSV', () => {
    let ctx: Ctx;
    // 조회할 달은 테스트 파일을 읽어 들인 순간이 아니라, 원장 행이 실제로 기록된 시각에서 구한다 (beforeAll).
    // 실행 도중 한국 시간으로 달이 바뀌어도(말일 자정) 행이 남은 달과 조회하는 달이 어긋나지 않게 하려는 것이다.
    let month = '';
    interface Entry {
      type: string;
      quantity: number;
      unitPriceKrw: number;
      amountKrw: number;
      billedAmountKrw: number;
      project: { id: string; title: string };
      draft: { title: string };
      draftVersion: { id: string; version: number };
      requestedBy: { name: string };
      generationJobId: string;
    }
    const csv = (who: Who, query = '') =>
      api(who)
        .get(`/me/usage/entries.csv${query}`)
        .buffer(true)
        .parse((res, cb) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          // 서버가 응답 도중 연결을 끊으면 끝(end) 대신 오류로 알린다 (결과는 한 번만 알린다)
          let settled = false;
          const settle = (err: Error | null, body: Buffer | null) => {
            if (settled) return;
            settled = true;
            cb(err, body);
          };
          res.on('end', () => settle(null, Buffer.concat(chunks)));
          res.on('error', (e: Error) => settle(e, null));
          res.on('aborted', () => settle(new Error('aborted'), null));
        });

    beforeAll(async () => {
      await freshOwner(); // 내역은 계정 단위라 이 묶음만의 대표 계정으로 센다
      // 고객이 입력한 제목에 수식·쉼표·따옴표가 섞인 경우
      ctx = await newProject('사용량 내역', '=SUM(1,2) "특가"');
      await readyVersion(ctx, 2, '성공 시안');
      const failed = await createDraft(ctx, {
        title: '실패 시안',
        imageCount: 1,
        instructions: '[mock-reject]',
      });
      expect((await waitDone(failed.id)).status).toBe('FAILED');
      const latest = await prisma.usageEntry.findFirstOrThrow({
        where: { projectId: ctx.projectId },
        orderBy: { createdAt: 'desc' },
      });
      month = currentKstMonth(latest.createdAt);
    });

    it('원장 행을 최신부터 페이지 단위로 보여준다 (계정 주인 본인)', async () => {
      const page1 = await api('owner').get(`/me/usage/entries?month=${month}&size=3`).expect(200);
      const items = data<Entry[]>(page1);
      expect((page1.body as { meta: object }).meta).toEqual({ page: 1, size: 3, total: 4 });
      expect(items).toHaveLength(3);
      // 최신부터: 실패 작업의 반환 → 실패 작업의 예약 → 성공 작업의 확정
      expect(items.map((e) => `${e.type}:${e.quantity}`)).toEqual([
        'RELEASE:1',
        'RESERVE:1',
        'CONFIRM:2',
      ]);
      // 청구 금액은 확정 행에만 (예약·반환 행의 amountKrw는 장수 × 단가일 뿐 청구가 아니다)
      expect(items.map((e) => e.billedAmountKrw)).toEqual([0, 0, 1000]);
      expect(items[1].amountKrw).toBe(500);
      expect(items[2]).toMatchObject({
        unitPriceKrw: 500,
        amountKrw: 1000,
        billedAmountKrw: 1000,
        project: { id: ctx.pid, title: '=SUM(1,2) "특가"' },
        draft: { title: '성공 시안' },
        draftVersion: { version: 1 },
        requestedBy: { name: 'owner' },
      });
      expect(items[2]).not.toHaveProperty('costKrw');
      // 월을 생략하면 이번 달이다. 실행 도중 달이 바뀌었으면 기록이 남은 달을 직접 지정한다
      const monthQuery = currentKstMonth() === month ? '' : `&month=${month}`;
      const page2 = data<Entry[]>(
        await api('owner').get(`/me/usage/entries?size=3&page=2${monthQuery}`).expect(200),
      );
      expect(page2.map((e) => e.type)).toEqual(['RESERVE']);

      // 다른 달은 비어 있다
      const other = await api('owner').get(`/me/usage/entries?month=2020-01`);
      expect((other.body as { meta: { total: number } }).meta.total).toBe(0);
    });

    it('남의 사용량은 볼 수 없다: 작업실 멤버여도 /me는 자기 계정 것뿐 (대표의 내역이 보이지 않음). 잘못된 월 400', async () => {
      const mine = await api('member').get('/me/usage/entries').expect(200);
      expect((mine.body as { meta: { total: number } }).meta.total).toBe(0);
      await api('owner').get('/me/usage/entries?month=2026-13').expect(400);
      await api('owner').get('/me/usage/entries.csv?month=13').expect(400);
      await request(http).get('/api/v1/me/usage/entries').expect(401);
    });

    it('CSV: { data }로 감싸지 않은 파일, UTF-8 BOM, 시간 순, 수식 방지·따옴표 처리', async () => {
      const res = await csv('owner', `?month=${month}`).expect(200);
      expect(res.headers['content-type']).toBe('text/csv; charset=utf-8');
      expect(res.headers['content-disposition']).toBe(
        `attachment; filename="scenarie-usage-${month}.csv"`,
      );
      expect(res.headers['cache-control']).toBe('no-store');
      const body = res.body as Buffer;
      expect([...body.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
      const text = body.subarray(3).toString('utf8');
      expect(text.startsWith('{')).toBe(false);
      const lines = text.split('\r\n');
      expect(lines.pop()).toBe(''); // 마지막 줄도 CRLF로 끝난다
      expect(lines[0]).toBe(
        '시각(한국 시간),구분,예약 장수,확정 장수,반환 장수,무료 장수,장당 단가(원),청구 금액(원),자료 프롬프트 변환 AI(원),작업실,프로젝트,시안,버전,요청자,프로젝트 ID,시안 버전 ID,생성 작업 ID',
      );
      expect(lines).toHaveLength(5);
      // 시간 순: 성공 작업 예약 → 확정 → 실패 작업 예약 → 반환
      expect(lines.slice(1).map((l) => l.split(',')[1])).toEqual(['예약', '확정', '예약', '반환']);
      // 프로젝트 제목: 수식 방지(') + 쉼표·따옴표 때문에 큰따옴표로 감싸고 안의 따옴표는 두 번
      expect(lines[2]).toContain(`,"'=SUM(1,2) ""특가""",성공 시안,v1,owner,${ctx.pid},`);
      expect(lines[2]).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2},확정,,2,,0,500,1000,/);
      // 예약·반환 행의 청구 금액 칸은 비어 있다 → 엑셀 열 합계(SUM) = 청구 합계 = 월별 사용량의 확정 금액
      expect(lines[1]).toContain(',예약,2,,,,500,,');
      expect(lines[4]).toContain(',반환,,,1,,500,,');
      const billed = lines.slice(1).reduce((n, l) => n + Number(l.split(',')[7] || 0), 0);
      const summary = data<{ confirmed: { amountKrw: number } }>(
        await api('owner').get(`/me/usage?month=${month}`).expect(200),
      );
      expect(billed).toBe(1000);
      expect(billed).toBe(summary.confirmed.amountKrw);
    });

    it('CSV: 행을 읽는 도중 DB 오류가 나면 응답을 끝맺지 않고 끊는다 (일부만 담긴 파일이 정상 완료로 끝나지 않음)', async () => {
      // 머리글을 보낸 뒤 첫 묶음을 읽는 순간 DB 오류가 나는 상황
      const findMany = jest
        .spyOn(prisma.usageEntry, 'findMany')
        .mockRejectedValueOnce(new Error('DB 연결이 끊어졌습니다'));
      try {
        const outcome = await new Promise<string>((resolve) => {
          csv('owner', `?month=${month}`).end((err, res) => {
            if (err) return resolve('failed');
            resolve(`completed ${res.status}`);
          });
        });
        expect(findMany).toHaveBeenCalled();
        expect(outcome).toBe('failed');
      } finally {
        findMany.mockRestore();
      }
      // 다음 요청은 평소처럼 끝까지 받는다
      const ok = await csv('owner', `?month=${month}`).expect(200);
      expect((ok.body as Buffer).subarray(3).toString('utf8').split('\r\n')).toHaveLength(6);
    });

    it('CSV: 한 번에 읽는 행 수(1000)를 넘는 달도 빠짐·중복 없이 모두 내보낸다', async () => {
      // 2025년 1월(한국 시간)에 원장 행 1001개를 직접 만든다
      const draft = await prisma.draft.create({
        data: {
          publicId: publicId(),
          projectId: ctx.projectId,
          title: '대량',
          createdById: users.owner.id,
        },
      });
      const v = await prisma.draftVersion.create({
        data: {
          publicId: publicId(),
          draftId: draft.id,
          version: 1,
          prompt: 'bulk',
          referenceFileIds: [],
          imageCount: 1,
          requestedById: users.owner.id,
          status: 'READY',
        },
      });
      const count = 1001;
      const jobIds = Array.from({ length: count }, () => publicId());
      await prisma.generationJob.createMany({
        data: jobIds.map((id) => ({
          publicId: id,
          draftVersionId: v.id,
          provider: 'mock',
          requestedById: users.owner.id,
          status: 'SUCCEEDED' as const,
        })),
      });
      const jobs = await prisma.generationJob.findMany({
        where: { publicId: { in: jobIds } },
        orderBy: { id: 'asc' },
      });
      const { start } = kstMonthRange('2025-01');
      await prisma.usageEntry.createMany({
        data: jobs.map((j, i) => ({
          workspaceId: ctx.workspaceId,
          userId: users.owner.id,
          projectId: ctx.projectId,
          generationJobId: j.id,
          type: 'CONFIRM' as const,
          quantity: 1,
          unitPriceKrw: 500,
          amountKrw: 500,
          createdAt: new Date(start.getTime() + i * 1000),
        })),
      });

      const res = await csv('owner', '?month=2025-01').expect(200);
      const lines = (res.body as Buffer).subarray(3).toString('utf8').split('\r\n').slice(1, -1);
      expect(lines).toHaveLength(count);
      const jobColumn = lines.map((l) => l.split(',').pop());
      expect(new Set(jobColumn).size).toBe(count);
      expect(jobColumn).toEqual(jobs.map((j) => j.publicId)); // 시간 순 = 기록 순
      expect(lines[0].startsWith('2025-01-01 00:00:00,확정,')).toBe(true);

      const last = await api('owner')
        .get(`/me/usage/entries?month=2025-01&size=100&page=11`)
        .expect(200);
      expect((last.body as { meta: { total: number } }).meta.total).toBe(count);
      expect(data<Entry[]>(last)).toHaveLength(1);
    });
  });
});
