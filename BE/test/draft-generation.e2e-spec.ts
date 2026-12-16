// AI 시안 생성·사용량 정합성 e2e 테스트.
// 동시에 들어온 요청, 작업 큐가 작업을 끝내지 못한 경우, 승인·보관된 묶음, 생성 실패 문구처럼
// 정상 흐름(drafts.e2e-spec.ts) 밖의 상황에서 DB 상태와 사용량 원장이 맞게 남는지 확인한다.
// 실제 앱·DB·Redis 작업 큐·워커로 실행하고, AI 생성만 가짜 생성기(AI_PROVIDER=mock)를 쓴다.
// 실행: npm run test:e2e   (MySQL·Redis 필요: npm run db:up)
import { getQueueToken } from '@nestjs/bullmq';
import { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { GenerationJob, Prisma } from '../src/generated/prisma/client';
import { Queue, RedisOptions } from 'bullmq';
import { AddressInfo, connect, createServer, Socket } from 'node:net';
import request from 'supertest';
import type { App } from 'supertest/types';
import { IMAGE_GENERATOR, ImageGenerator } from '../src/core/infra/ai/image-generator';
import { MailService } from '../src/core/infra/mail/mail.service';
import { Db, PrismaService } from '../src/core/infra/prisma/prisma.service';
import { StorageService } from '../src/core/infra/storage/storage.service';
import { GENERATION_QUEUE, GenerationJobData } from '../src/core/infra/queue/queues';
import { AuthService } from '../src/domains/auth/auth.service';
import { VersionDetail } from '../src/domains/drafts/draft.model';
import { DraftService } from '../src/domains/drafts/draft.service';
import {
  ABORTED_GENERATION_MESSAGE,
  INTERNAL_GENERATION_MESSAGE,
} from '../src/domains/drafts/generation-error';
import { GenerationSweeper } from '../src/domains/drafts/generation-sweeper';
import { GenerationService } from '../src/domains/drafts/generation.service';
import { GenerationWorker } from '../src/domains/drafts/generation.worker';
import { thumbnailKeyOf } from '../src/domains/files/file.model';
import { FileService } from '../src/domains/files/file.service';
import { UsageService } from '../src/domains/usage/usage.service';
import { waitUntilBlocked } from './lock-wait';

process.env.AI_PROVIDER = 'mock';
process.env.AI_MOCK_DELAY_MS = '50';
process.env.AI_IMAGE_SIZE = '256x256';
process.env.AI_IMAGE_UNIT_PRICE_KRW = '500';

const run = Date.now();
let seq = 0;
const publicId = () => `01GEN${String(run).slice(-12)}${String(++seq).padStart(9, '0')}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Version {
  id: string;
  status: string;
  reviewStatus: string;
  imageCount: number;
  job: { status: string; errorCode: string | null; errorMessage: string | null } | null;
  draft: { id: string; status: string };
  images?: unknown[];
}

/** 테스트마다 따로 쓰는 워크스페이스·프로젝트 (사용량이 서로 섞이지 않게) */
interface Ctx {
  pid: string;
  workspaceId: bigint;
  projectId: bigint;
}

/** 큐를 거치지 않고 DB에 직접 만든 "대기 중" 생성 작업 */
interface QueuedRow {
  versionPublicId: string;
  versionId: bigint;
  jobId: bigint;
  jobPublicId: string;
}

describe('AI 시안 생성·사용량 정합성 (e2e)', () => {
  let app: NestExpressApplication;
  let http: App;
  let prisma: PrismaService;
  let generation: GenerationService;
  let queue: Queue<GenerationJobData>;
  // 토큰: owner(OWNER), client(광고주)
  const t: Record<'owner' | 'client', string> = { owner: '', client: '' };
  const users = {} as Record<keyof typeof t, { id: bigint; publicId: string }>;

  const api = (who: keyof typeof t) => ({
    get: (path: string) =>
      request(http).get(`/api/v1${path}`).set('Authorization', `Bearer ${t[who]}`),
    post: (path: string, body?: object) =>
      request(http).post(`/api/v1${path}`).set('Authorization', `Bearer ${t[who]}`).send(body),
    put: (path: string, body: object) =>
      request(http).put(`/api/v1${path}`).set('Authorization', `Bearer ${t[who]}`).send(body),
  });
  const data = <T>(res: request.Response) => (res.body as { data: T }).data;
  const errorCode = (res: request.Response) => (res.body as { error: { code: string } }).error.code;

  async function waitDone(vid: string): Promise<Version> {
    for (let i = 0; i < 100; i++) {
      const v = data<Version>(await api('owner').get(`/draft-versions/${vid}`).expect(200));
      if (v.status === 'READY' || v.status === 'FAILED') return v;
      await sleep(100);
    }
    throw new Error('시안 생성이 끝나지 않음');
  }

  /** 생성 작업 행이 조건을 만족할 때까지 DB를 다시 읽는다 */
  async function waitJob(id: bigint, done: (j: GenerationJob) => boolean): Promise<GenerationJob> {
    for (let i = 0; i < 100; i++) {
      const job = await prisma.generationJob.findUniqueOrThrow({ where: { id } });
      if (done(job)) return job;
      await sleep(100);
    }
    throw new Error('생성 작업 상태가 바뀌지 않음');
  }

  /** 새 대표 계정으로 바꾼다 (사용량은 계정 합계라 앞선 테스트가 쓴 장수가 섞이지 않게) */
  async function freshOwner() {
    const u = await prisma.user.create({
      data: {
        publicId: publicId(),
        email: `gen-owner.${run}.${publicId()}@example.com`,
        name: 'owner',
        emailVerifiedAt: new Date(),
      },
    });
    users.owner = u;
    t.owner = (await app.get(AuthService).startSession(u, {})).accessToken;
  }

  async function newProject(name: string): Promise<Ctx> {
    await freshOwner();
    const ws = data<{ id: string }>(
      await api('owner').post('/workspaces', { name, businessType: 'STUDIO' }).expect(201),
    );
    const pid = data<{ id: string }>(
      await api('owner')
        .post(`/workspaces/${ws.id}/projects`, { title: name, clientName: '광고주' })
        .expect(201),
    ).id;
    const project = await prisma.project.findUniqueOrThrow({ where: { publicId: pid } });
    await prisma.projectMember.create({
      data: { projectId: project.id, userId: users.client.id, role: 'CLIENT' },
    });
    await api('owner')
      .put(`/projects/${pid}/brief`, { productName: name, color: ['파랑'] })
      .expect(200);
    return { pid, workspaceId: project.workspaceId, projectId: project.id };
  }

  /**
   * 생성 요청 API가 만드는 것과 같은 행(묶음·버전 QUEUED·작업 QUEUED·사용량 예약)을 DB에 직접 만든다.
   * 큐에는 넣지 않으므로 워커가 가져가지 않는다 (큐·워커가 하는 일을 테스트에서 직접 일으키기 위해)
   */
  async function queuedRow(ctx: Ctx, opts: { reserve?: boolean } = {}): Promise<QueuedRow> {
    const draft = await prisma.draft.create({
      data: {
        publicId: publicId(),
        projectId: ctx.projectId,
        title: '직접 만든 작업',
        createdById: users.owner.id,
      },
    });
    const version = await prisma.draftVersion.create({
      data: {
        publicId: publicId(),
        draftId: draft.id,
        version: 1,
        prompt: 'queued row',
        referenceFileIds: [],
        imageCount: 1,
        requestedById: users.owner.id,
      },
    });
    const job = await prisma.generationJob.create({
      data: {
        publicId: publicId(),
        draftVersionId: version.id,
        provider: 'mock',
        requestedById: users.owner.id,
      },
    });
    if (opts.reserve !== false) {
      await prisma.usageEntry.create({
        data: {
          workspaceId: ctx.workspaceId,
          userId: users.owner.id, // 청구 계정 = 작업실 대표
          projectId: ctx.projectId,
          generationJobId: job.id,
          type: 'RESERVE',
          quantity: 1,
          unitPriceKrw: 500,
          amountKrw: 500,
        },
      });
    }
    return {
      versionPublicId: version.publicId,
      versionId: version.id,
      jobId: job.id,
      jobPublicId: job.publicId,
    };
  }

  const releaseOf = (jobId: bigint) =>
    prisma.usageEntry.findUnique({
      where: { generationJobId_type: { generationJobId: jobId, type: 'RELEASE' } },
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
    generation = app.get(GenerationService);
    queue = app.get<Queue<GenerationJobData>>(getQueueToken(GENERATION_QUEUE));
    // 검토 요청 알림 메일은 보내지 않는다
    jest.spyOn(MailService.prototype, 'send').mockResolvedValue(undefined);

    const auth = app.get(AuthService);
    for (const who of Object.keys(t) as (keyof typeof t)[]) {
      const u = await prisma.user.create({
        data: {
          publicId: publicId(),
          email: `gen-${who}.${run}@example.com`,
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
    await app?.close(); // 앱 시작에 실패했으면 app이 없다 (원래 오류가 가려지지 않게)
  });

  // ---------- 잠금 순서 ----------

  /**
   * 워크스페이스 행을 다른 트랜잭션에서 잠가 둔 채 요청들을 시작하고, 요청들이 모두 그 잠금을 기다리게 된 뒤 잠금을 푼다.
   * 요청들이 같은 지점에서 출발하므로 "동시에 들어온 요청"의 겹침을 매번 같은 모양으로 만든다.
   * 기다리는 요청 수는 DB의 잠금 대기 정보에서 "이 트랜잭션이 막고 있는 요청"으로 센다 (test/lock-wait.ts).
   * 같은 테스트 DB를 함께 쓰는 다른 테스트 파일의 문장은 섞이지 않는다.
   * 정해진 시간 안에 다 모이지 않으면 실패한다: 순차로 처리돼도 결과가 "모두 성공"으로 같아서, 겹침 없이 통과할 수 있기 때문이다.
   */
  async function startWhileWorkspaceLocked<T>(
    workspaceId: bigint,
    waiting: number,
    start: () => Promise<T>[],
  ): Promise<PromiseSettledResult<T>[]> {
    let locked!: (tx: Prisma.TransactionClient) => void;
    const isLocked = new Promise<Prisma.TransactionClient>((r) => (locked = r));
    let unlock!: () => void;
    const unlocked = new Promise<void>((r) => (unlock = r));
    const holder = prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM workspaces WHERE id = ${workspaceId} FOR UPDATE`;
        locked(tx);
        await unlocked;
      },
      { timeout: 20_000 },
    );
    const holderTx = await isLocked;
    const requests = start();
    const pending = Promise.allSettled(requests);
    try {
      await waitUntilBlocked(holderTx, requests, { count: waiting, fallbackMs: 2_000 });
    } finally {
      unlock();
      await holder;
    }
    return pending;
  }

  /** 같은 프로젝트에 첫 시안 요청 두 개 + 브리프 저장을 겹쳐 보내고, 모두 정상 처리됐는지 확인한다 */
  async function expectOverlappingWritesSucceed(ctx: Ctx): Promise<void> {
    const drafts = app.get(DraftService);
    const results = await startWhileWorkspaceLocked<unknown>(ctx.workspaceId, 3, () => [
      drafts.createDraft(users.owner.id, ctx.pid, { title: '겹친 요청 1', imageCount: 1 }),
      drafts.createDraft(users.owner.id, ctx.pid, { title: '겹친 요청 2', imageCount: 1 }),
      api('owner')
        .put(`/projects/${ctx.pid}/brief`, { productName: '겹친 저장', color: ['빨강'] })
        .then((res) => res.status),
    ]);
    const failures = results.filter((r) => r.status === 'rejected');
    expect(failures).toEqual([]);
    const [first, second, brief] = results as PromiseFulfilledResult<unknown>[];
    expect(brief.value).toBe(200);

    // 두 요청 모두 묶음·예약이 남고, 프로젝트는 첫 시안 요청으로 DRAFTING이 됐다 (자동 전이 기록은 한 번)
    expect(await prisma.draft.count({ where: { projectId: ctx.projectId } })).toBe(2);
    expect(
      await prisma.usageEntry.count({ where: { projectId: ctx.projectId, type: 'RESERVE' } }),
    ).toBe(2);
    const project = await prisma.project.findUniqueOrThrow({ where: { id: ctx.projectId } });
    expect(project.status).toBe('DRAFTING');
    expect(
      await prisma.activityLog.count({
        where: { projectId: ctx.projectId, action: 'project.status_changed' },
      }),
    ).toBe(1);
    for (const v of [first, second]) {
      expect((await waitDone((v.value as Version).id)).status).toBe('READY');
    }
  }

  it('같은 프로젝트의 첫 시안 요청과 브리프 저장이 겹쳐도 모두 처리된다', async () => {
    const ctx = await newProject('겹친 쓰기');
    await expectOverlappingWritesSucceed(ctx);
  });

  // ---------- 작업을 끝내는 트랜잭션·버전 행 잠금과 생성 요청 ----------

  /** 성공·실패를 값으로 바꾼다 (Promise.allSettled와 같은 모양) */
  const settle = <T>(p: Promise<T>): Promise<PromiseSettledResult<T>> =>
    p.then(
      (value) => ({ status: 'fulfilled' as const, value }),
      (reason: unknown) => ({ status: 'rejected' as const, reason }),
    );

  /**
   * 생성 작업을 끝내는 트랜잭션(end: 취소·실패 정리)을 사용량 반환 직전에 멈춰 두고, 그동안 같은 프로젝트에 새 시안을 요청한다.
   * 요청이 끝나거나 DB 잠금(작업 행 INSERT)을 기다리게 되면 멈춘 트랜잭션을 마저 진행한다. 둘 다 정상 처리돼야 한다.
   */
  async function expectEndingJobAndNewDraftSucceed(
    ctx: Ctx,
    row: QueuedRow,
    end: () => Promise<boolean>,
  ): Promise<void> {
    const usage = app.get(UsageService);
    const release = usage.release.bind(usage);
    // 멈춘 트랜잭션(db)을 밖으로 넘겨, 새 요청이 그 트랜잭션의 잠금을 기다리게 됐는지 확인하는 데 쓴다
    let paused!: (db: Db) => void;
    const isPaused = new Promise<Db>((r) => (paused = r));
    let resume!: () => void;
    const resumed = new Promise<void>((r) => (resume = r));
    const spy = jest.spyOn(usage, 'release').mockImplementationOnce(async (db, jobId) => {
      paused(db);
      await resumed;
      return release(db, jobId);
    });
    const ending = settle(end());
    const endingTx = await isPaused;

    const creating = settle(
      app
        .get(DraftService)
        .createDraft(users.owner.id, ctx.pid, { title: '정리 중 요청', imageCount: 1 }),
    );
    // 새 요청이 끝나거나, 멈춘 트랜잭션의 잠금(작업 행 INSERT 등)을 기다리게 될 때까지 (어느 쪽도 아니면 실패)
    try {
      await waitUntilBlocked(endingTx, creating);
    } finally {
      resume();
    }
    const [ended, created] = await Promise.all([ending, creating]);
    spy.mockRestore();

    expect(ended).toEqual({ status: 'fulfilled', value: true });
    expect(created.status).toBe('fulfilled');
    // 끝낸 작업은 예약이 반환됐다
    expect(await releaseOf(row.jobId)).toMatchObject({ quantity: 1 });
    // 새 시안은 정상적으로 만들어진다
    const v = (created as PromiseFulfilledResult<VersionDetail>).value;
    expect((await waitDone(v.id)).status).toBe('READY');
  }

  it('생성 취소 트랜잭션이 진행 중일 때 같은 프로젝트에 새 시안을 요청해도 둘 다 처리된다', async () => {
    const ctx = await newProject('취소 중 생성');
    const row = await queuedRow(ctx);
    await expectEndingJobAndNewDraftSucceed(ctx, row, () =>
      generation.cancel(row.jobId, {
        errorCode: 'CANCELLED',
        errorMessage: '만들기를 멈췄어요.',
        actorId: users.owner.id,
      }),
    );
    expect(
      (await prisma.draftVersion.findUniqueOrThrow({ where: { id: row.versionId } })).status,
    ).toBe('CANCELLED');
  });

  it('끝나지 않은 작업의 실패 정리가 진행 중일 때 같은 프로젝트에 새 시안을 요청해도 둘 다 처리된다', async () => {
    const ctx = await newProject('정리 중 생성');
    const row = await queuedRow(ctx);
    await expectEndingJobAndNewDraftSucceed(ctx, row, () =>
      generation.failUnfinished(row.jobPublicId),
    );
    expect(
      (await prisma.draftVersion.findUniqueOrThrow({ where: { id: row.versionId } })).status,
    ).toBe('FAILED');
  });

  it('작업 정리는 더 나중에 만든 생성 작업이 있는 버전의 상태를 바꾸지 않는다', async () => {
    const ctx = await newProject('나중 작업');
    const row = await queuedRow(ctx);
    // 같은 버전에 더 나중에 만든 작업 (재시도로 새 작업이 생긴 상태). 실제 재시도처럼 예약도 함께 남긴다
    const later = await prisma.generationJob.create({
      data: {
        publicId: publicId(),
        draftVersionId: row.versionId,
        provider: 'mock',
        requestedById: users.owner.id,
      },
    });
    await prisma.usageEntry.create({
      data: {
        workspaceId: ctx.workspaceId,
        userId: users.owner.id,
        projectId: ctx.projectId,
        generationJobId: later.id,
        type: 'RESERVE',
        quantity: 1,
        unitPriceKrw: 500,
        amountKrw: 500,
      },
    });
    expect(await generation.failUnfinished(row.jobPublicId)).toBe(true);
    expect(
      (await prisma.draftVersion.findUniqueOrThrow({ where: { id: row.versionId } })).status,
    ).toBe('QUEUED');
    // 나중 작업을 끝내면 그 작업이 버전의 마지막 작업이라 버전도 끝난다
    expect(await generation.failUnfinished(later.publicId)).toBe(true);
    expect(
      (await prisma.draftVersion.findUniqueOrThrow({ where: { id: row.versionId } })).status,
    ).toBe('FAILED');
  });

  /**
   * 버전 행을 먼저 배타 잠금으로 잡은 트랜잭션(holder)이 그 행을 쥔 동안, 그 버전을 원본으로 수정 시안을 요청한다.
   * 요청이 DB 잠금을 기다리게 된 뒤 holder가 다음 행(next)을 잠그고 커밋한다. 둘 다 정상 처리돼야 한다.
   * holder는 버전 행을 먼저 잡는 경로의 잠금 순서를 따른다 (승인: 버전 → 묶음, 생성 결과 반영: 버전 → 프로젝트)
   */
  async function expectVersionLockAndNewVersionSucceed(
    name: string,
    next: (
      tx: Prisma.TransactionClient,
      ids: { draftId: bigint; projectId: bigint },
    ) => Promise<unknown>,
  ): Promise<void> {
    const ctx = await newProject(name);
    const v1 = await waitDone(
      data<Version>(
        await api('owner')
          .post(`/projects/${ctx.pid}/drafts`, { title: name, imageCount: 1 })
          .expect(201),
      ).id,
    );
    expect(v1.status).toBe('READY');
    const source = await prisma.draftVersion.findUniqueOrThrow({ where: { publicId: v1.id } });

    let locked!: (tx: Prisma.TransactionClient) => void;
    const isLocked = new Promise<Prisma.TransactionClient>((r) => (locked = r));
    let proceed!: () => void;
    const proceeding = new Promise<void>((r) => (proceed = r));
    const holder = settle(
      prisma.$transaction(
        async (tx) => {
          await tx.$queryRaw`SELECT id FROM draft_versions WHERE id = ${source.id} FOR UPDATE`;
          locked(tx);
          await proceeding;
          await next(tx, { draftId: source.draftId, projectId: ctx.projectId });
          return true;
        },
        { timeout: 20_000 },
      ),
    );
    const holderTx = await isLocked;

    const creating = settle(
      app.get(DraftService).createVersion(users.owner.id, v1.draft.id, {
        instructions: '더 밝게',
        sourceVersionId: v1.id,
        imageCount: 1,
      }),
    );
    // 수정 시안 요청이 이 트랜잭션이 잡은 원본 버전 행 잠금을 기다리게 될 때까지 (test/lock-wait.ts)
    try {
      await waitUntilBlocked(holderTx, creating);
    } finally {
      proceed();
    }
    const [held, created] = await Promise.all([holder, creating]);

    expect(held).toEqual({ status: 'fulfilled', value: true });
    expect(created.status).toBe('fulfilled');
    const v2 = (created as PromiseFulfilledResult<VersionDetail>).value;
    expect(v2.version).toBe(2);
    expect((await waitDone(v2.id)).status).toBe('READY');
  }

  it('원본 버전을 승인하는 트랜잭션과 그 버전으로 수정 시안 요청이 겹쳐도 둘 다 처리된다', async () => {
    // 승인의 잠금 순서: 버전 행 → 묶음 행
    await expectVersionLockAndNewVersionSucceed(
      '승인과 수정 시안',
      (tx, { draftId }) => tx.$queryRaw`SELECT id FROM drafts WHERE id = ${draftId} FOR UPDATE`,
    );
  });

  it('원본 버전의 생성 결과를 반영하는 트랜잭션과 그 버전으로 수정 시안 요청이 겹쳐도 둘 다 처리된다', async () => {
    // 생성 결과 반영·실패·취소의 잠금 순서: (작업 행 →) 버전 행 → 사용량·활동 기록 INSERT의 프로젝트 행 공유 잠금
    await expectVersionLockAndNewVersionSucceed(
      '결과 반영과 수정 시안',
      (tx, { projectId }) =>
        tx.$queryRaw`SELECT id FROM projects WHERE id = ${projectId} FOR SHARE`,
    );
  });

  // ---------- Redis 연결이 끊긴 경우 ----------

  it('Redis 연결이 끊기면 큐에 작업을 넣는 호출은 기다리지 않고 바로 실패하고, 워커는 다시 연결될 때까지 기다리는 연결을 쓴다', async () => {
    // 앱의 생성 큐와 같은 연결 옵션으로, 중간에 끊을 수 있는 TCP 중계 서버를 거쳐 테스트 Redis에 붙는다
    const target = new URL(process.env.REDIS_URL!);
    const sockets: Socket[] = [];
    const relay = createServer((client) => {
      const upstream = connect(Number(target.port || 6379), target.hostname);
      for (const s of [client, upstream]) {
        sockets.push(s);
        s.on('error', () => undefined);
      }
      client.pipe(upstream).pipe(client);
    });
    await new Promise<void>((resolve) => relay.listen(0, '127.0.0.1', resolve));
    const { port } = relay.address() as AddressInfo;
    const appConnection = queue.opts.connection as RedisOptions;
    // 이름이 다른 큐를 써서, 혹시 들어가더라도 앱의 워커가 가져가지 않게 한다
    const probe = new Queue('connection-probe', {
      prefix: queue.opts.prefix,
      connection: { ...appConnection, host: '127.0.0.1', port },
    });
    probe.on('error', () => undefined); // 연결 끊김 오류 이벤트 (처리하지 않으면 프로세스 오류가 된다)
    try {
      await probe.waitUntilReady();
      const client = await probe.client;

      // Redis가 내려간 상황: 중계 서버를 닫고 열린 연결을 모두 끊는다
      relay.close();
      for (const s of sockets) s.destroy();
      for (let i = 0; i < 50 && client.status === 'ready'; i++) await sleep(20);
      expect(client.status).not.toBe('ready');

      const started = Date.now();
      const outcome = await Promise.race([
        probe.add('probe', {}).then(
          () => 'added',
          () => 'rejected',
        ),
        sleep(3_000).then(() => 'still waiting'),
      ]);
      expect(outcome).toBe('rejected');
      expect(Date.now() - started).toBeLessThan(1_000);
    } finally {
      (await probe.client).disconnect();
      await probe.close().catch(() => undefined);
    }

    // 워커는 같은 큐 설정을 이어받지만, 끊긴 동안 명령을 모아 두었다가 다시 연결되면 보내는 연결로 바뀌어 있다
    expect(app.get(GenerationWorker).worker.opts.connection).toMatchObject({
      enableOfflineQueue: true,
      maxRetriesPerRequest: null,
    });
  });

  // ---------- 작업 큐가 끝내지 못한 작업 ----------

  let cleanupCtx: Ctx;

  it('마지막 시도가 생성 단계 밖에서 실패해도 작업·버전은 FAILED, 예약은 반환되고 재시도할 수 있다', async () => {
    cleanupCtx = await newProject('작업 정리');
    const row = await queuedRow(cleanupCtx);
    // 생성 전에 하는 삭제 확인이 일시적인 DB 오류로 실패하는 상황 (시도 1번짜리 작업 = 이번이 마지막 시도)
    const gone = jest
      .spyOn(
        generation as unknown as { isProjectGone: (id: bigint) => Promise<boolean> },
        'isProjectGone',
      )
      .mockRejectedValueOnce(new Error('일시적인 DB 오류'));
    await queue.add(
      'generate',
      { jobId: row.jobPublicId },
      { jobId: row.jobPublicId, attempts: 1 },
    );

    const job = await waitJob(row.jobId, (j) => j.status === 'FAILED');
    gone.mockRestore();
    expect(job).toMatchObject({
      errorCode: 'GENERATION_ABORTED',
      errorMessage: ABORTED_GENERATION_MESSAGE,
    });
    const v = data<Version>(
      await api('owner').get(`/draft-versions/${row.versionPublicId}`).expect(200),
    );
    expect(v.status).toBe('FAILED');
    expect(await releaseOf(row.jobId)).toMatchObject({ quantity: 1 });

    // FAILED가 되었으므로 재시도 API로 다시 만들 수 있다
    await api('owner').post(`/draft-versions/${row.versionPublicId}/retry`).expect(200);
    expect((await waitDone(row.versionPublicId)).status).toBe('READY');
  });

  it('주기 점검은 큐에서 사라진 오래된 작업만 실패로 정리하고, 큐에 남아 있거나 최근 작업은 그대로 둔다', async () => {
    const lost = await queuedRow(cleanupCtx); // 큐에 없음 + 오래됨 → 정리
    const waiting = await queuedRow(cleanupCtx); // 큐에서 대기 중 + 오래됨 → 그대로
    const recent = await queuedRow(cleanupCtx); // 큐에 없음 + 최근 → 그대로 (큐에 넣기 직전일 수 있음)

    const longAgo = new Date(Date.now() - 60 * 60_000);
    await prisma.generationJob.update({
      where: { id: lost.jobId },
      data: { status: 'RUNNING', updatedAt: longAgo },
    });
    await prisma.draftVersion.update({
      where: { id: lost.versionId },
      data: { status: 'GENERATING' },
    });
    await prisma.generationJob.update({
      where: { id: waiting.jobId },
      data: { updatedAt: longAgo },
    });
    // 워커가 가져가지 않도록 한참 뒤로 미뤄 둔 작업 (큐 상태: delayed)
    await queue.add(
      'generate',
      { jobId: waiting.jobPublicId },
      { jobId: waiting.jobPublicId, delay: 60 * 60_000 },
    );

    try {
      await app.get(GenerationSweeper).sweep();

      expect(
        await prisma.generationJob.findUniqueOrThrow({ where: { id: lost.jobId } }),
      ).toMatchObject({ status: 'FAILED', errorCode: 'GENERATION_ABORTED' });
      expect(
        await prisma.draftVersion.findUniqueOrThrow({ where: { id: lost.versionId } }),
      ).toMatchObject({ status: 'FAILED' });
      expect(await releaseOf(lost.jobId)).toMatchObject({ quantity: 1 });

      for (const kept of [waiting, recent]) {
        expect(
          await prisma.generationJob.findUniqueOrThrow({ where: { id: kept.jobId } }),
        ).toMatchObject({ status: 'QUEUED' });
        expect(await releaseOf(kept.jobId)).toBeNull();
      }
    } finally {
      await (await queue.getJob(waiting.jobPublicId))?.remove();
      await generation.failUnfinished(waiting.jobPublicId);
      await generation.failUnfinished(recent.jobPublicId);
    }
  });

  // ---------- 같은 작업의 중복 실행 ----------

  it('같은 작업이 두 번 동시에 실행돼도 이미지 없는 READY 버전이 남지 않는다', async () => {
    const ctx = await newProject('중복 실행');
    const row = await queuedRow(ctx);
    const files = app.get(FileService);
    const realSave = files.saveDraftImage.bind(files);
    // 순서: A가 이미지를 저장 → B가 시작해 이전 이미지를 정리(A의 이미지 삭제)하고 자기 이미지를 저장하려는 순간
    //       → A가 결과 반영을 시도 → B가 이어서 저장·반영
    let calls = 0;
    let runB: Promise<void> | undefined;
    let bCleared!: () => void;
    const bClearedP = new Promise<void>((r) => (bCleared = r));
    let aDone!: () => void;
    const aDoneP = new Promise<void>((r) => (aDone = r));
    const save = jest.spyOn(files, 'saveDraftImage').mockImplementation(async (params) => {
      calls++;
      if (calls === 1) {
        const id = await realSave(params); // A의 이미지
        runB = generation.run(row.jobPublicId, 1, 3); // 큐가 같은 작업을 다시 넘겨준 상황
        await bClearedP;
        return id;
      }
      if (calls === 2) {
        bCleared(); // B는 이미 이전 이미지 정리를 마쳤다
        await aDoneP;
      }
      return realSave(params);
    });
    try {
      await generation.run(row.jobPublicId, 1, 3);
      aDone();
      await runB;
    } finally {
      save.mockRestore();
    }
    const v = data<Version>(
      await api('owner').get(`/draft-versions/${row.versionPublicId}`).expect(200),
    );
    expect(v.status).toBe('READY');
    expect(v.images).toHaveLength(1);
    expect(
      await prisma.file.count({
        where: { draftVersionId: row.versionId, kind: 'DRAFT_IMAGE', deletedAt: null },
      }),
    ).toBe(1);
  });

  it.each([
    ['다음 이미지 저장에서 실패', true],
    ['다음 이미지 저장을 시도', false],
  ])(
    '같은 작업의 실행이 겹쳐 진 실행이 한 장 저장한 뒤 이긴 실행이 반영하고 진 실행이 %s해도, 이긴 실행의 이미지만 요청 장수대로 남는다',
    async (_name, failNext) => {
      const ctx = await newProject(`중복 실행 섞임 ${String(failNext)}`);
      const row = await queuedRow(ctx);
      // 요청 2장 (예약도 2장으로 맞춘다)
      await prisma.draftVersion.update({ where: { id: row.versionId }, data: { imageCount: 2 } });
      await prisma.usageEntry.update({
        where: { generationJobId_type: { generationJobId: row.jobId, type: 'RESERVE' } },
        data: { quantity: 2, amountKrw: 1000 },
      });
      const files = app.get(FileService);
      const storage = app.get(StorageService);
      const generator = app.get<ImageGenerator>(IMAGE_GENERATOR);
      // 어느 실행의 이미지인지: 먼저 생성한 실행(A)과 나중 실행(B)이 받은 이미지 Buffer로 구분한다
      const owner = new Map<Buffer, 'A' | 'B'>();
      const realGenerate = generator.generate.bind(generator);
      let generated = 0;
      const generate = jest.spyOn(generator, 'generate').mockImplementation(async (input) => {
        const result = await realGenerate(input);
        const who = generated++ === 0 ? 'A' : 'B';
        for (const image of result.images) owner.set(image, who);
        return result;
      });
      const realSave = files.saveDraftImage.bind(files);
      const saved: Record<'A' | 'B', bigint[]> = { A: [], B: [] };
      // 순서: A가 이전 이미지 정리 후 첫 저장 직전에 B 시작 → B도 정리 후 B0 저장
      //       → A가 A0·A1 저장 후 결과 반영 → B가 다음 이미지(B1) 저장에서 실패하거나 저장을 시도
      let runB: Promise<void> | undefined;
      let bSaved!: () => void;
      const bSavedP = new Promise<void>((r) => (bSaved = r));
      let aDone!: () => void;
      const aDoneP = new Promise<void>((r) => (aDone = r));
      const save = jest.spyOn(files, 'saveDraftImage').mockImplementation(async (params) => {
        const who = owner.get(params.buffer);
        if (who === 'A' && params.index === 0) {
          runB = generation.run(row.jobPublicId, 1, 3); // 큐가 같은 작업을 다시 넘겨준 상황
          await bSavedP;
        }
        if (who === 'B' && params.index === 1) {
          await aDoneP;
          if (failNext) throw new Error('저장 공간 부족');
        }
        const id = await realSave(params);
        if (who) saved[who].push(id);
        if (who === 'B' && params.index === 0) bSaved();
        return id;
      });
      try {
        await generation.run(row.jobPublicId, 1, 3);
        aDone();
        await runB; // 재시도가 남았지만 작업이 이미 끝나 정상 반환한다
      } finally {
        save.mockRestore();
        generate.mockRestore();
      }

      const v = data<Version & { images: { sortOrder?: number }[] }>(
        await api('owner').get(`/draft-versions/${row.versionPublicId}`).expect(200),
      );
      expect(v.status).toBe('READY');
      expect(v.job?.status).toBe('SUCCEEDED');
      expect(v.images).toHaveLength(2);
      // 남은 이미지는 모두 A의 것이고 순서(sortOrder)가 겹치지 않는다
      const live = await prisma.file.findMany({
        where: { draftVersionId: row.versionId, kind: 'DRAFT_IMAGE', deletedAt: null },
        orderBy: { sortOrder: 'asc' },
      });
      expect(live.map((f) => f.id).sort()).toEqual([...saved.A].sort());
      expect(live.map((f) => f.sortOrder)).toEqual([0, 1]);
      // B가 저장한 이미지는 B0 한 장뿐이고(B1은 행이 생기지 않음), DB에서 지워지고 저장소에서도 지워진다
      expect(saved.B).toHaveLength(1);
      const lost = await prisma.file.findMany({ where: { id: { in: saved.B } } });
      expect(lost).toHaveLength(1);
      for (const f of lost) {
        expect(f.deletedAt).not.toBeNull();
        await expect(storage.size(f.storageKey)).rejects.toThrow();
        await expect(storage.size(thumbnailKeyOf(f.storageKey))).rejects.toThrow();
      }
      for (const f of live) expect(await storage.size(f.storageKey)).toBeGreaterThan(0);
      // 청구는 남은 장수와 같다
      const confirm = await prisma.usageEntry.findUnique({
        where: { generationJobId_type: { generationJobId: row.jobId, type: 'CONFIRM' } },
      });
      expect(confirm?.quantity).toBe(2);
    },
  );

  // ---------- 생성 실패 문구 ----------

  it('생성 이외 단계(이미지 저장 등)의 오류 원문은 버전 상세의 job.errorMessage에 나오지 않는다', async () => {
    const ctx = await newProject('실패 문구');
    const row = await queuedRow(ctx);
    const internal =
      "ENOENT: no such file or directory, open '/srv/scenarie/uploads/private/a.png'";
    const save = jest
      .spyOn(app.get(FileService), 'saveDraftImage')
      .mockRejectedValue(new Error(internal));
    try {
      // 재시도가 남은 시도 → QUEUED로 돌아가고 큐가 다시 시도하도록 예외를 던진다
      await expect(generation.run(row.jobPublicId, 1, 3)).rejects.toThrow();
      let v = data<Version>(
        await api('owner').get(`/draft-versions/${row.versionPublicId}`).expect(200),
      );
      expect(v.job).toMatchObject({
        errorCode: 'INTERNAL',
        errorMessage: INTERNAL_GENERATION_MESSAGE,
      });

      // 마지막 시도 → FAILED
      await generation.run(row.jobPublicId, 3, 3);
      const res = await api('owner').get(`/draft-versions/${row.versionPublicId}`).expect(200);
      v = data<Version>(res);
      expect(v.status).toBe('FAILED');
      expect(v.job).toMatchObject({
        errorCode: 'INTERNAL',
        errorMessage: INTERNAL_GENERATION_MESSAGE,
      });
      expect(JSON.stringify(res.body)).not.toContain('/srv/scenarie');
    } finally {
      save.mockRestore();
    }
  });

  // ---------- 승인된 묶음 ----------

  it('묶음이 승인되면 남은 버전에 수정 요청·재시도·검토 요청·새 버전을 받지 않는다', async () => {
    const ctx = await newProject('묶음 상태');
    const ready = async (res: request.Response) => {
      const v = await waitDone(data<Version>(res).id);
      expect(v.status).toBe('READY');
      return v;
    };
    // v1·v2: 검토 중, v3: 내부(검토 요청 전), v4: 생성 실패
    const v1 = await ready(
      await api('owner')
        .post(`/projects/${ctx.pid}/drafts`, { title: '묶음 상태', imageCount: 1 })
        .expect(201),
    );
    const did = v1.draft.id;
    const v2 = await ready(
      await api('owner')
        .post(`/drafts/${did}/versions`, { instructions: '더 밝게', imageCount: 1 })
        .expect(201),
    );
    const v3 = await ready(
      await api('owner')
        .post(`/drafts/${did}/versions`, { instructions: '더 어둡게', imageCount: 1 })
        .expect(201),
    );
    const v4req = data<Version>(
      await api('owner')
        .post(`/drafts/${did}/versions`, { instructions: '[mock-reject]', imageCount: 1 })
        .expect(201),
    );
    expect((await waitDone(v4req.id)).status).toBe('FAILED');
    await api('owner').post(`/draft-versions/${v1.id}/review`).expect(200);
    await api('owner').post(`/draft-versions/${v2.id}/review`).expect(200);

    await api('client').post(`/draft-versions/${v1.id}/approve`, {}).expect(200);
    const reservesBefore = await prisma.usageEntry.count({
      where: { workspaceId: ctx.workspaceId, type: 'RESERVE' },
    });

    // 수정 요청: 승인된 묶음에 남아 있던 검토 중 버전
    const changes = await api('client')
      .post(`/draft-versions/${v2.id}/request-changes`, { note: '배경 교체' })
      .expect(409);
    expect(errorCode(changes)).toBe('INVALID_DRAFT_STATE');
    // 승인할 때 같은 묶음의 검토 중 버전은 검토 끝남(SUPERSEDED)이 되고, 수정 요청으로 바뀌지 않는다
    expect(data<Version>(await api('owner').get(`/draft-versions/${v2.id}`)).reviewStatus).toBe(
      'SUPERSEDED',
    );
    expect(data<unknown[]>(await api('owner').get(`/draft-versions/${v2.id}/comments`))).toEqual(
      [],
    );

    // 재시도: 생성·차감하지 않는다
    expect(
      errorCode(await api('owner').post(`/draft-versions/${v4req.id}/retry`).expect(409)),
    ).toBe('INVALID_DRAFT_STATE');
    expect(
      await prisma.generationJob.count({ where: { draftVersion: { publicId: v4req.id } } }),
    ).toBe(1);
    expect(data<Version>(await api('owner').get(`/draft-versions/${v4req.id}`)).status).toBe(
      'FAILED',
    );

    // 새 버전·검토 요청: 요청 처음에 읽은 묶음 상태가 승인 전(OPEN)이었더라도
    // 트랜잭션 안에서 다시 확인해 거절한다 (처음 읽은 값이 승인 직전의 값인 상황을 만든다)
    const drafts = app.get(DraftService);
    type FindDraft = (did: string) => Promise<{ status: string }>;
    const findDraft = (drafts as unknown as { findDraft: FindDraft }).findDraft.bind(drafts);
    jest
      .spyOn(drafts as unknown as { findDraft: FindDraft }, 'findDraft')
      .mockImplementationOnce(async (id) => ({ ...(await findDraft(id)), status: 'OPEN' }));
    const created = await api('owner')
      .post(`/drafts/${did}/versions`, { instructions: '또 수정', imageCount: 1 })
      .expect(409);
    expect(errorCode(created)).toBe('INVALID_DRAFT_STATE');
    expect(await prisma.draftVersion.count({ where: { draft: { publicId: did } } })).toBe(4);

    const requireVersion = drafts.requireVersion.bind(drafts);
    jest.spyOn(drafts, 'requireVersion').mockImplementationOnce(async (...args) => {
      const found = await requireVersion(...args);
      const draft = { ...found.version.draft, status: 'OPEN' as const };
      return { ...found, version: { ...found.version, draft } };
    });
    expect(errorCode(await api('owner').post(`/draft-versions/${v3.id}/review`).expect(409))).toBe(
      'INVALID_DRAFT_STATE',
    );
    expect(data<Version>(await api('owner').get(`/draft-versions/${v3.id}`)).reviewStatus).toBe(
      'INTERNAL',
    );

    // 위의 어느 요청도 사용량을 예약하지 않았다
    expect(
      await prisma.usageEntry.count({ where: { workspaceId: ctx.workspaceId, type: 'RESERVE' } }),
    ).toBe(reservesBefore);
  });

  it('보관된 묶음에서도 실패한 버전은 재시도할 수 없다', async () => {
    const ctx = await newProject('보관 묶음');
    const failed = data<Version>(
      await api('owner')
        .post(`/projects/${ctx.pid}/drafts`, {
          title: '보관 묶음',
          instructions: '[mock-reject]',
          imageCount: 1,
        })
        .expect(201),
    );
    expect((await waitDone(failed.id)).status).toBe('FAILED');
    await api('owner').post(`/drafts/${failed.draft.id}/archive`).expect(200);
    expect(
      errorCode(await api('owner').post(`/draft-versions/${failed.id}/retry`).expect(409)),
    ).toBe('INVALID_DRAFT_STATE');
    expect(
      await prisma.generationJob.count({ where: { draftVersion: { publicId: failed.id } } }),
    ).toBe(1);
  });

  // ---------- 수정 시안의 원본, 묶음 목록 순서 ----------

  /** 버전 상세에서 이 묶음 테스트가 더 보는 필드 */
  type Detail = Version & { sourceVersionId: string | null; prompt: string | null };
  const detail = async (vid: string, who: keyof typeof t = 'owner') =>
    data<Detail>(await api(who).get(`/draft-versions/${vid}`).expect(200));

  it('원본을 지정하지 않은 수정 시안은 실패한 최신 버전이 아니라 이미지가 있는 최신 버전을 고친다', async () => {
    const ctx = await newProject('원본 기본값');
    const drafts = app.get(DraftService);
    const v1 = await drafts.createDraft(users.owner.id, ctx.pid, { title: '원본', imageCount: 1 });
    expect((await waitDone(v1.id)).status).toBe('READY');
    const did = v1.draft.id;
    // 공급사가 거절한 지시로 만든 v2 (FAILED)
    const v2 = await drafts.createVersion(users.owner.id, did, {
      instructions: '[mock-reject] 버린 방향',
      imageCount: 1,
    });
    expect((await waitDone(v2.id)).status).toBe('FAILED');

    const v3 = await drafts.createVersion(users.owner.id, did, { instructions: '배경을 더 밝게' });
    expect(v3.sourceVersionId).toBe(v1.id);
    expect(v3.prompt).not.toContain('버린 방향');
    expect((await waitDone(v3.id)).status).toBe('READY'); // 거절된 지시가 다시 들어가지 않아 만들어진다

    // 직접 지정하면 실패한 버전이어도 그 버전을 원본으로 삼고 지시를 넘긴다 (고른 사람의 뜻)
    const explicit = await drafts.createVersion(users.owner.id, did, {
      instructions: '다시',
      sourceVersionId: v2.id,
      imageCount: 1,
    });
    expect(explicit.sourceVersionId).toBe(v2.id);
    expect(explicit.prompt).toContain('버린 방향');
    expect((await waitDone(explicit.id)).status).toBe('FAILED');
  });

  it('이미지가 있는 버전이 하나도 없으면 최신 버전을 원본으로 하되, 실패한 지시는 이전 방향으로 넘기지 않는다', async () => {
    const ctx = await newProject('원본 없음');
    const drafts = app.get(DraftService);
    const v1 = await drafts.createDraft(users.owner.id, ctx.pid, {
      title: '첫 시안 실패',
      instructions: '[mock-reject]',
      imageCount: 1,
    });
    expect((await waitDone(v1.id)).status).toBe('FAILED');
    const v2 = await drafts.createVersion(users.owner.id, v1.draft.id, {
      instructions: '새 방향',
    });
    expect(v2.sourceVersionId).toBe(v1.id);
    expect(v2.prompt).not.toContain('Previous direction');
    expect((await waitDone(v2.id)).status).toBe('READY');
  });

  it('이어서 고친 수정 시안은 원본의 원본까지 앞선 지시를 오래된 순서로 생성기에 넘긴다', async () => {
    const ctx = await newProject('지시 누적');
    const drafts = app.get(DraftService);
    const generator = app.get<ImageGenerator>(IMAGE_GENERATOR);
    const generate = jest.spyOn(generator, 'generate');
    // 이 테스트의 버전이 생성기에 넘긴 프롬프트 (다른 작업이 섞여도 고유 표시로 찾는다)
    const promptFor = (marker: string) =>
      generate.mock.calls.map(([input]) => input.prompt).find((p) => p.includes(marker));
    try {
      const v1 = await drafts.createDraft(users.owner.id, ctx.pid, {
        title: '누적',
        instructions: 'CHAIN_V1 빨간 리본',
        imageCount: 1,
      });
      expect((await waitDone(v1.id)).status).toBe('READY');
      const did = v1.draft.id;
      const v2 = await drafts.createVersion(users.owner.id, did, {
        instructions: 'CHAIN_V2 정면 시점',
      });
      expect((await waitDone(v2.id)).status).toBe('READY');
      // 원본을 지정하지 않으면 가장 최근 READY인 v2를 고친다 → v1의 지시도 이어받아야 한다
      const v3 = await drafts.createVersion(users.owner.id, did, {
        instructions: 'CHAIN_V3 조명 더 밝게',
      });
      expect(v3.sourceVersionId).toBe(v2.id);
      expect((await waitDone(v3.id)).status).toBe('READY');

      const prompt = promptFor('CHAIN_V3');
      expect(prompt).toBeDefined();
      expect(prompt).toContain(
        'Previous directions, oldest first: 1) CHAIN_V1 빨간 리본. 2) CHAIN_V2 정면 시점.',
      );
      expect(prompt).toContain('Requested changes: CHAIN_V3 조명 더 밝게.');
      // 저장된 프롬프트도 생성기에 넘긴 것과 같다
      expect((await detail(v3.id)).prompt).toBe(prompt);

      // 원본보다 앞선 버전이 결과 없이 끝난(FAILED) 상태면 그 지시는 넘기지 않는다
      // (직접 고른 원본이 아니라 거슬러 올라가다 만난 버전이므로. 상태만 바꿔 그 경우를 만든다)
      await prisma.draftVersion.update({
        where: { publicId: v2.id },
        data: { status: 'FAILED' },
      });
      const v4 = await drafts.createVersion(users.owner.id, did, {
        instructions: 'CHAIN_V4 배경 흰색',
        sourceVersionId: v3.id,
      });
      expect((await waitDone(v4.id)).status).toBe('READY');
      const p4 = promptFor('CHAIN_V4');
      expect(p4).toContain(
        'Previous directions, oldest first: 1) CHAIN_V1 빨간 리본. 2) CHAIN_V3 조명 더 밝게.',
      );
      expect(p4).not.toContain('CHAIN_V2');
    } finally {
      generate.mockRestore();
    }
  });

  it('광고주에게는 공개되지 않은 원본 버전의 ID를 주지 않는다', async () => {
    const ctx = await newProject('원본 공개 범위');
    const drafts = app.get(DraftService);
    const v1 = await drafts.createDraft(users.owner.id, ctx.pid, { title: '내부', imageCount: 1 });
    expect((await waitDone(v1.id)).status).toBe('READY');
    const v2 = await drafts.createVersion(users.owner.id, v1.draft.id, { instructions: '수정' });
    expect((await waitDone(v2.id)).status).toBe('READY');
    await api('owner').post(`/draft-versions/${v2.id}/review`).expect(200);

    // v1은 검토 요청 전(INTERNAL)이라 광고주에게 404인 버전
    await api('client').get(`/draft-versions/${v1.id}`).expect(404);
    expect((await detail(v2.id, 'client')).sourceVersionId).toBeNull();
    expect((await detail(v2.id, 'owner')).sourceVersionId).toBe(v1.id);

    // 원본도 검토 요청하면 광고주에게도 원본 ID가 보인다
    await api('owner').post(`/draft-versions/${v1.id}/review`).expect(200);
    expect((await detail(v2.id, 'client')).sourceVersionId).toBe(v1.id);
  });

  it('묶음 목록은 새 버전·검토 요청이 있었던 묶음을 앞에 둔다 (최근 변경 순)', async () => {
    const ctx = await newProject('목록 순서');
    const drafts = app.get(DraftService);
    const a = await drafts.createDraft(users.owner.id, ctx.pid, { title: 'A', imageCount: 1 });
    await sleep(20);
    const b = await drafts.createDraft(users.owner.id, ctx.pid, { title: 'B', imageCount: 1 });
    await waitDone(a.id);
    await waitDone(b.id);
    type DraftRow = { title: string; updatedAt: string };
    const list = async () =>
      data<{ items: DraftRow[] }>(await api('owner').get(`/projects/${ctx.pid}/drafts`).expect(200))
        .items;
    expect((await list()).map((d) => d.title)).toEqual(['B', 'A']);

    // 오래된 묶음 A의 버전을 검토 요청하면 A가 앞으로 오고, A의 updatedAt도 바뀐다
    const before = (await list()).find((d) => d.title === 'A')!.updatedAt;
    await sleep(20);
    await api('owner').post(`/draft-versions/${a.id}/review`).expect(200);
    const afterReview = await list();
    expect(afterReview.map((d) => d.title)).toEqual(['A', 'B']);
    expect(afterReview[0].updatedAt > before).toBe(true);

    // B에 수정 시안을 요청하면 B가 다시 앞으로
    await sleep(20);
    const b2 = await drafts.createVersion(users.owner.id, b.draft.id, { instructions: '수정' });
    expect((await list()).map((d) => d.title)).toEqual(['B', 'A']);
    await waitDone(b2.id);

    // 커서 페이지: 한 개씩 나눠 받아도 순서 그대로 빠짐·겹침 없이 오고, 마지막 페이지의 nextCursor는 null
    type Page = { items: DraftRow[]; nextCursor: string | null; archivedCount: number };
    const page = async (cursor?: string) =>
      data<Page>(
        await api('owner')
          .get(`/projects/${ctx.pid}/drafts`)
          .query({ limit: 1, ...(cursor && { cursor }) })
          .expect(200),
      );
    const p1 = await page();
    expect(p1.items.map((d) => d.title)).toEqual(['B']);
    expect(p1.nextCursor).toEqual(expect.any(String));
    const p2 = await page(p1.nextCursor!);
    expect(p2.items.map((d) => d.title)).toEqual(['A']);
    expect(p2.nextCursor).toBeNull();
    expect(p2.archivedCount).toBe(0);
    // 깨진 커서는 첫 페이지로, 범위를 넘은 limit은 400
    expect((await page('깨진값')).items.map((d) => d.title)).toEqual(['B']);
    await api('owner').get(`/projects/${ctx.pid}/drafts`).query({ limit: 101 }).expect(400);
  });

  // ---------- 공급사가 쓸 수 없는 이미지를 돌려준 경우 ----------

  it('공급사가 이미지가 아닌 형식(PDF)이나 깨진 이미지를 주면 다시 호출하지 않고 PROVIDER_BAD_RESPONSE로 실패한다', async () => {
    const ctx = await newProject('잘못된 결과');
    const generator = app.get<ImageGenerator>(IMAGE_GENERATOR);
    const outputs: Record<string, Buffer> = {
      pdf: Buffer.from('%PDF-1.4\n%fake\n'),
      // PNG 시그니처 뒤에 이미지가 아닌 바이트 (형식은 PNG로 판별되지만 읽을 수 없다)
      brokenPng: Buffer.concat([
        Buffer.from('89504e470d0a1a0a', 'hex'),
        Buffer.from('not an image'),
      ]),
    };
    for (const [name, buffer] of Object.entries(outputs)) {
      const row = await queuedRow(ctx);
      const generate = jest
        .spyOn(generator, 'generate')
        .mockResolvedValue({ images: [buffer], model: 'test-model' });
      try {
        // 재시도가 남은 첫 시도여도 예외를 던지지 않고(큐가 다시 시도하지 않음) 바로 실패로 끝낸다
        await generation.run(row.jobPublicId, 1, 3);
        expect(generate).toHaveBeenCalledTimes(1);
      } finally {
        generate.mockRestore();
      }
      const job = await prisma.generationJob.findUniqueOrThrow({ where: { id: row.jobId } });
      expect({ name, status: job.status, errorCode: job.errorCode }).toEqual({
        name,
        status: 'FAILED',
        errorCode: 'PROVIDER_BAD_RESPONSE',
      });
      expect(
        (await prisma.draftVersion.findUniqueOrThrow({ where: { id: row.versionId } })).status,
      ).toBe('FAILED');
      expect(
        await prisma.file.count({ where: { draftVersionId: row.versionId, deletedAt: null } }),
      ).toBe(0);
      expect(await releaseOf(row.jobId)).toMatchObject({ quantity: 1 }); // 청구 없음
    }
  });

  // ---------- 참조 사진 ----------

  it('참조 사진을 쓰지 않는 생성기면 사진을 읽지 않고, 쓰는 생성기여도 읽지 못한 사진은 빼고 생성한다', async () => {
    const ctx = await newProject('참조 사진');
    // DB 행은 있지만 저장소에는 내용이 없는 제품 사진
    const photo = await prisma.file.create({
      data: {
        publicId: publicId(),
        projectId: ctx.projectId,
        uploadedById: users.owner.id,
        kind: 'PRODUCT_PHOTO',
        originalName: 'missing.png',
        mimeType: 'image/png',
        sizeBytes: 10,
        storageKey: `projects/${ctx.pid}/files/missing-${run}.png`,
        checksumSha256: '0'.repeat(64),
      },
    });
    const storage = app.get(StorageService);
    const generator = app.get<ImageGenerator>(IMAGE_GENERATOR);
    const generate = jest.spyOn(generator, 'generate');
    const read = jest.spyOn(storage, 'read');
    const withReference = async () => {
      const row = await queuedRow(ctx);
      await prisma.draftVersion.update({
        where: { id: row.versionId },
        data: { referenceFileIds: [photo.publicId] },
      });
      return row;
    };
    try {
      // 1) 지금의 생성기(mock)는 참조 사진을 쓰지 않는다 → 저장소를 읽지 않는다
      expect(generator.usesReferences).toBeFalsy();
      const first = await withReference();
      await generation.run(first.jobPublicId, 1, 3);
      expect(read).not.toHaveBeenCalled();
      expect(generate.mock.calls[0][0].references).toEqual([]);
      expect(
        (await prisma.draftVersion.findUniqueOrThrow({ where: { id: first.versionId } })).status,
      ).toBe('READY');

      // 2) 참조 사진을 쓰는 생성기: 읽지 못한 사진은 빼고 생성해 작업이 실패하지 않는다
      Object.defineProperty(generator, 'usesReferences', { value: true, configurable: true });
      const second = await withReference();
      await generation.run(second.jobPublicId, 1, 3);
      expect(read).toHaveBeenCalled();
      expect(generate.mock.calls[1][0].references).toEqual([]);
      expect(
        (await prisma.draftVersion.findUniqueOrThrow({ where: { id: second.versionId } })).status,
      ).toBe('READY');
    } finally {
      delete (generator as { usesReferences?: boolean }).usesReferences;
      generate.mockRestore();
      read.mockRestore();
    }
  });
});
