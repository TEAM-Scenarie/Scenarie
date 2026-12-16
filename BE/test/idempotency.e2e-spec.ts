// 중복 요청 방지(Idempotency-Key 헤더) e2e 테스트: 시안 생성·새 버전·재시도·견적 요청.
// 실제 앱·DB·Redis 작업 큐·워커로 실행하고, AI 생성만 가짜 생성기(AI_PROVIDER=mock)를 쓴다.
// 실행: npm run test:e2e   (MySQL·Redis 필요: npm run db:up)
//
// [rate limit]  시안 생성 API는 같은 IP에서 API마다 분당 10회다. 이 파일의 POST /projects/:pid/drafts 호출은 10회 안으로 맞추고,
//   재시도할 실패 버전처럼 API로 만들 필요가 없는 준비는 서비스를 직접 부른다.
import { NestExpressApplication } from '@nestjs/platform-express';
import { ThrottlerStorage, ThrottlerStorageService } from '@nestjs/throttler';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types';
import { IDEMPOTENCY_TTL_MS } from '../src/core/common/idempotency/idempotency-key';
import { pruneExpiredIdempotencyKeys } from '../src/core/common/idempotency/idempotency.sweeper';
import { MailService } from '../src/core/infra/mail/mail.service';
import { PrismaService } from '../src/core/infra/prisma/prisma.service';
import { AuthService } from '../src/domains/auth/auth.service';
import { DraftService } from '../src/domains/drafts/draft.service';

process.env.AI_PROVIDER = 'mock';
process.env.AI_MOCK_DELAY_MS = '30';
process.env.AI_IMAGE_SIZE = '256x256';
process.env.AI_IMAGE_UNIT_PRICE_KRW = '500';

const run = Date.now();
let seq = 0;
const publicId = () => `01IDM${String(run).slice(-12)}${String(++seq).padStart(9, '0')}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let keySeq = 0;
/** 클릭마다 새로 만드는 키 (프론트는 UUID를 쓴다) */
const newKey = () => `idem-${run}-${++keySeq}`;

interface Version {
  id: string;
  status: string;
  draft: { id: string };
}

describe('중복 요청 방지 Idempotency-Key (e2e)', () => {
  let app: NestExpressApplication;
  let http: App;
  let prisma: PrismaService;
  let token = '';
  let userId = 0n;
  let wid = '';
  let pid = '';
  let projectId = 0n;

  const post = (path: string, body: object, key?: string) => {
    const r = request(http).post(`/api/v1${path}`).set('Authorization', `Bearer ${token}`);
    if (key !== undefined) r.set('Idempotency-Key', key);
    return r.send(body);
  };
  const data = <T>(res: request.Response) => (res.body as { data: T }).data;
  const errorCode = (res: request.Response) => (res.body as { error: { code: string } }).error.code;
  const draftCount = () => prisma.draft.count({ where: { projectId } });
  const reserveCount = () => prisma.usageEntry.count({ where: { projectId, type: 'RESERVE' } });
  /** 버전이 원하는 상태가 될 때까지(최대 10초) 기다린 뒤 마지막으로 읽은 행을 돌려준다 */
  const waitVersion = async (versionPublicId: string, statuses: string[]) => {
    let v = await prisma.draftVersion.findUniqueOrThrow({ where: { publicId: versionPublicId } });
    for (let i = 0; i < 100 && !statuses.includes(v.status); i++) {
      await sleep(100);
      v = await prisma.draftVersion.findUniqueOrThrow({ where: { publicId: versionPublicId } });
    }
    return v;
  };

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

    const u = await prisma.user.create({
      data: {
        publicId: publicId(),
        email: `idm-owner.${run}@example.com`,
        name: 'owner',
        emailVerifiedAt: new Date(),
      },
    });
    userId = u.id;
    token = (await app.get(AuthService).startSession(u, {})).accessToken;
    wid = data<{ id: string }>(
      await post('/workspaces', { name: 'idm', businessType: 'STUDIO' }),
    ).id;
    pid = data<{ id: string }>(
      await post(`/workspaces/${wid}/projects`, { title: '중복 방지', clientName: '광고주' }),
    ).id;
    projectId = (await prisma.project.findUniqueOrThrow({ where: { publicId: pid } })).id;
    await request(http)
      .put(`/api/v1/projects/${pid}/brief`)
      .set('Authorization', `Bearer ${token}`)
      .send({ productName: '향수', color: ['파랑'] })
      .expect(200);
  });

  // 시안 생성은 같은 IP에서 분당 10회로 묶여 있다(drafts.controller.ts GENERATION_LIMIT). 이 파일은 키 동작을 보려고
  // 시안 생성을 여러 번 보내므로, 테스트마다 호출 기록을 비운다 (account-rules.e2e-spec.ts와 같은 방법)
  beforeEach(() => app.get<ThrottlerStorageService>(ThrottlerStorage).onApplicationShutdown());

  afterAll(async () => {
    // 진행 중인 생성 작업이 끝난 뒤 닫는다 (앱을 닫은 뒤 워커가 DB를 쓰지 않게)
    for (let i = 0; i < 100; i++) {
      const running = await prisma.draftVersion.count({
        where: { draft: { projectId }, status: { in: ['QUEUED', 'GENERATING'] } },
      });
      if (running === 0) break;
      await sleep(100);
    }
    jest.restoreAllMocks();
    await app?.close();
  });

  it('같은 키로 두 번 보낸 시안 생성은 한 번만 처리하고(묶음 1개·예약 1건) 같은 응답을 돌려준다', async () => {
    const key = newKey();
    const before = { drafts: await draftCount(), reserves: await reserveCount() };
    const first = await post(`/projects/${pid}/drafts`, { title: '한 번만', imageCount: 1 }, key);
    expect(first.status).toBe(201);
    expect(first.headers['idempotent-replayed']).toBeUndefined();
    const second = await post(`/projects/${pid}/drafts`, { title: '한 번만', imageCount: 1 }, key);
    expect(second.status).toBe(201);
    expect(second.headers['idempotent-replayed']).toBe('true');
    expect(second.body).toEqual(first.body); // { data } 모양까지 같다
    expect(await draftCount()).toBe(before.drafts + 1);
    expect(await reserveCount()).toBe(before.reserves + 1);
  });

  it('본문 키 순서만 다른 재전송도 같은 요청으로 본다', async () => {
    const key = newKey();
    const before = await draftCount();
    const a = await post(`/projects/${pid}/drafts`, { title: '순서', imageCount: 1 }, key);
    const b = await post(`/projects/${pid}/drafts`, { imageCount: 1, title: '순서' }, key);
    expect(a.status).toBe(201);
    expect(b.status).toBe(201);
    expect(data<Version>(b).id).toBe(data<Version>(a).id);
    expect(await draftCount()).toBe(before + 1);
  });

  it('같은 키로 동시에 보내도 한 번만 처리한다 (나중 요청은 처음 요청이 끝나기를 기다렸다가 같은 응답)', async () => {
    const key = newKey();
    const before = { drafts: await draftCount(), reserves: await reserveCount() };
    const body = { title: '동시', imageCount: 1 };
    const [a, b] = await Promise.all([
      post(`/projects/${pid}/drafts`, body, key),
      post(`/projects/${pid}/drafts`, body, key),
    ]);
    const ok = [a, b].filter((r) => r.status === 201);
    // 기다리는 시간(5초) 안에 끝나므로 둘 다 같은 결과를 받는다. 만약 늦었다면 409 IDEMPOTENCY_IN_PROGRESS만 허용
    for (const r of [a, b].filter((x) => x.status !== 201)) {
      expect(r.status).toBe(409);
      expect(errorCode(r)).toBe('IDEMPOTENCY_IN_PROGRESS');
    }
    expect(ok.length).toBeGreaterThanOrEqual(1);
    expect(new Set(ok.map((r) => data<Version>(r).id)).size).toBe(1);
    expect(await draftCount()).toBe(before.drafts + 1);
    expect(await reserveCount()).toBe(before.reserves + 1);
  });

  it('같은 키를 다른 본문·다른 경로에 쓰면 422 IDEMPOTENCY_KEY_MISMATCH, 아무것도 만들지 않는다', async () => {
    const key = newKey();
    await post(`/projects/${pid}/drafts`, { title: '처음', imageCount: 1 }, key).expect(201);
    const before = await draftCount();
    const other = await post(`/projects/${pid}/drafts`, { title: '다른 본문', imageCount: 1 }, key);
    expect(other.status).toBe(422);
    expect(errorCode(other)).toBe('IDEMPOTENCY_KEY_MISMATCH');
    expect(await draftCount()).toBe(before);
  });

  it('키 없이 두 번 보내면 지금처럼 두 번 처리한다', async () => {
    const before = await draftCount();
    await post(`/projects/${pid}/drafts`, { title: '키 없음', imageCount: 1 }).expect(201);
    await post(`/projects/${pid}/drafts`, { title: '키 없음', imageCount: 1 }).expect(201);
    expect(await draftCount()).toBe(before + 2);
  });

  it('실패(4xx)한 요청의 키는 풀려서, 고친 요청을 같은 키로 다시 보낼 수 있다', async () => {
    const key = newKey();
    // 제목이 문자열이 아님 → 400 (검증 실패). 키를 잡은 뒤 검증에서 실패한다
    const bad = await post(`/projects/${pid}/drafts`, { title: 123, imageCount: 1 }, key);
    expect(bad.status).toBe(400);
    expect(await prisma.idempotencyKey.count({ where: { userId } })).toBeGreaterThan(0);
    const ok = await post(`/projects/${pid}/drafts`, { title: '고친 요청', imageCount: 1 }, key);
    expect(ok.status).toBe(201);
  });

  it('형식이 틀린 키는 400 (공백·한글·129자)', async () => {
    for (const bad of ['has space', '한글키', 'x'.repeat(129)]) {
      // 헤더에는 바이트로 실린다 (한글은 UTF-8 바이트를 latin1 글자로 넣어 보낸다)
      const res = await post(
        `/projects/${pid}/drafts`,
        { title: '키', imageCount: 1 },
        Buffer.from(bad).toString('latin1'),
      );
      expect(res.status).toBe(400);
      expect(errorCode(res)).toBe('VALIDATION_FAILED');
    }
  });

  it('새 버전 요청·재시도도 같은 키는 한 번만 처리한다', async () => {
    const drafts = app.get(DraftService);
    // 재시도할 실패 버전 (서비스 직접 호출: 생성 API의 IP 제한을 아끼려고)
    const failed = await drafts.createDraft(userId, pid, {
      title: '실패할 시안',
      imageCount: 1,
      instructions: '[mock-reject]',
    });
    const versionRow = await waitVersion(failed.id, ['FAILED']);
    expect(versionRow.status).toBe('FAILED');
    const jobsBefore = await prisma.generationJob.count({
      where: { draftVersionId: versionRow.id },
    });

    const retryKey = newKey();
    const r1 = await post(`/draft-versions/${failed.id}/retry`, {}, retryKey);
    const r2 = await post(`/draft-versions/${failed.id}/retry`, {}, retryKey);
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(r2.body).toEqual(r1.body);
    expect(await prisma.generationJob.count({ where: { draftVersionId: versionRow.id } })).toBe(
      jobsBefore + 1,
    );

    // 새 버전: 실패 버전이 끝나기를 기다린 뒤 같은 묶음에 새 버전을 요청한다
    await waitVersion(failed.id, ['READY', 'FAILED']);
    const versionsBefore = await prisma.draftVersion.count({
      where: { draftId: versionRow.draftId },
    });
    const vKey = newKey();
    const body = { instructions: '조금 더 밝게', imageCount: 1 };
    const v1 = await post(`/drafts/${failed.draft.id}/versions`, body, vKey);
    const v2 = await post(`/drafts/${failed.draft.id}/versions`, body, vKey);
    expect(v1.status).toBe(201);
    expect(v2.status).toBe(201);
    expect(data<Version>(v2).id).toBe(data<Version>(v1).id);
    expect(await prisma.draftVersion.count({ where: { draftId: versionRow.draftId } })).toBe(
      versionsBefore + 1,
    );
  });

  it('24시간이 지난 키는 정리되고, 같은 키로 다시 보내면 새 요청으로 처리한다', async () => {
    const key = newKey();
    const first = data<{ id: string }>(
      await post(`/projects/${pid}/drafts`, { title: '만료', imageCount: 1 }, key).expect(201),
    );
    // 이 사용자의 키만 기한이 지난 것으로 옮긴다 (같은 DB를 쓰는 다른 테스트 파일의 키는 건드리지 않는다)
    await prisma.idempotencyKey.updateMany({
      where: { userId },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    // 정리 함수는 기준 시각보다 기한이 지난 행만 지운다
    expect(await pruneExpiredIdempotencyKeys(prisma)).toBeGreaterThanOrEqual(1);
    expect(await prisma.idempotencyKey.count({ where: { userId } })).toBe(0);
    const again = data<{ id: string }>(
      await post(`/projects/${pid}/drafts`, { title: '만료', imageCount: 1 }, key).expect(201),
    );
    expect(again.id).not.toBe(first.id);
    const row = await prisma.idempotencyKey.findFirstOrThrow({ where: { userId } });
    // 새 키는 만든 때부터 24시간 기억한다 (DB 시각과 앱 시각의 작은 차이는 허용)
    expect(
      Math.abs(row.expiresAt.getTime() - row.createdAt.getTime() - IDEMPOTENCY_TTL_MS),
    ).toBeLessThan(5_000);
  });
});
