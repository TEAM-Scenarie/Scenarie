// AI 모델 고르기 e2e: 모델 목록, 고른 모델로 생성(버전에 모델·단가가 적히고 예약 단가가 모델 단가),
// 예상 사용량(모델 단가), 다시 만들기·고쳐서 새로 만들기는 처음 모델 그대로, 꺼진 모델은 400.
// ai_models는 서비스 전체에 하나뿐인 표라 다른 테스트 파일과 함께 돈다: 이 파일은 기본 모델(is_default)을 만들지 않고
// (고르지 않은 요청의 단가가 바뀌지 않게, ai-model.service.ts pick), 이름이 겹치지 않는 모델만 만들고 끝나면 지운다.
// 실행: npm run test:e2e   (MySQL·Redis 필요)
import { getQueueToken } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types';
import { PrismaService } from '../src/core/infra/prisma/prisma.service';
import { AiModelService } from '../src/domains/ai-models/ai-model.service';
import { AuthService } from '../src/domains/auth/auth.service';
import { GENERATION_QUEUE } from '../src/core/infra/queue/queues';
import { DraftService } from '../src/domains/drafts/draft.service';

process.env.AI_MOCK_DELAY_MS = '30';
process.env.AI_IMAGE_SIZE = '256x256';

const run = Date.now();
let seq = 0;
const publicId = () => `01AIM${String(run).slice(-12)}${String(++seq).padStart(9, '0')}`;

describe('AI 모델 고르기 (e2e)', () => {
  let app: NestExpressApplication;
  let http: App;
  let prisma: PrismaService;
  let drafts: DraftService;
  let models: AiModelService;
  let owner: { id: bigint };
  let token = '';
  let pid = '';
  const made: bigint[] = [];
  const modelIds: string[] = [];

  const api = () => ({
    get: (path: string) =>
      request(http).get(`/api/v1${path}`).set('Authorization', `Bearer ${token}`),
    post: (path: string, body?: object) =>
      request(http).post(`/api/v1${path}`).set('Authorization', `Bearer ${token}`).send(body),
  });
  const data = <T>(res: request.Response) => (res.body as { data: T }).data;
  const until = async (vid: string) => {
    for (let i = 0; i < 150; i++) {
      const v = await prisma.draftVersion.findUniqueOrThrow({ where: { publicId: vid } });
      if (['READY', 'FAILED', 'CANCELLED'].includes(v.status)) return v;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error('생성이 끝나지 않음');
  };
  const reserveOf = (versionPublicId: string) =>
    prisma.usageEntry.findFirstOrThrow({
      where: { type: 'RESERVE', generationJob: { draftVersion: { publicId: versionPublicId } } },
      orderBy: { id: 'desc' },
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
    drafts = app.get(DraftService);
    models = app.get(AiModelService);
    owner = await prisma.user.create({
      data: {
        publicId: publicId(),
        email: `aim-owner.${run}@example.com`,
        name: 'owner',
        emailVerifiedAt: new Date(),
      },
    });
    token = (await app.get(AuthService).startSession(owner as never, {})).accessToken;
    const ws = data<{ id: string }>(
      await api()
        .post('/workspaces', { name: '모델 스튜디오', businessType: 'STUDIO' })
        .expect(201),
    );
    pid = data<{ id: string }>(
      await api()
        .post(`/workspaces/${ws.id}/projects`, { title: '모델 시험', clientName: '광고주' })
        .expect(201),
    ).id;
    await request(http)
      .put(`/api/v1/projects/${pid}/brief`)
      .set('Authorization', `Bearer ${token}`)
      .send({ productName: '캔들', color: ['베이지'] })
      .expect(200);
    made.push((await prisma.workspace.findUniqueOrThrow({ where: { publicId: ws.id } })).id);
  });

  afterAll(async () => {
    if (modelIds.length) await prisma.aiModel.deleteMany({ where: { publicId: { in: modelIds } } });
    if (made.length) await prisma.workspace.deleteMany({ where: { id: { in: made } } });
    await app?.close();
  });

  const addModel = async (
    over: Partial<{ unitPriceKrw: number | null; listPriceKrw: number; enabled: boolean }> = {},
  ) => {
    const m = await models.adminCreate({
      model: `test/aim-${run}-${++seq}`,
      label: `시험 모델 ${seq}`,
      unitPriceKrw: over.unitPriceKrw === undefined ? 777 : over.unitPriceKrw,
      listPriceKrw: over.listPriceKrw,
      enabled: over.enabled ?? true,
    });
    modelIds.push(m.id);
    return m;
  };

  it('목록은 켜진 모델만, 단가 없이. 고른 모델로 만들면 버전에 모델이 적히고 예약 단가가 모델 단가다', async () => {
    const on = await addModel({ unitPriceKrw: 777 });
    const off = await addModel({ enabled: false });
    const list = data<{ id: string; label: string; unitPriceKrw?: unknown }[]>(
      await api().get('/ai-models').expect(200),
    );
    expect(list.some((m) => m.id === on.id)).toBe(true);
    expect(list.some((m) => m.id === off.id)).toBe(false);
    expect(list.find((m) => m.id === on.id)).not.toHaveProperty('unitPriceKrw');

    const v = await drafts.createDraft(owner.id, pid, {
      title: '모델 시안',
      imageCount: 2,
      modelId: on.id,
    });
    expect(v.model).toEqual({ label: on.label });
    const row = await prisma.draftVersion.findUniqueOrThrow({ where: { publicId: v.id } });
    expect(row.imageModel).toBe(on.model);
    const reserve = await reserveOf(v.id);
    expect(Number(reserve.unitPriceKrw)).toBe(777);
    expect(Number(reserve.amountKrw)).toBe(1554);
    await until(v.id);
    // 워커가 공급사에 보낸 모델 = 고른 모델 (가짜 생성기도 작업 행에 요청 모델을 남기지는 않으므로 버전 값으로 본다)
  });

  it('꺼진 모델·없는 모델은 400, 예상 사용량은 고른 모델 단가로', async () => {
    const off = await addModel({ enabled: false });
    await expect(
      drafts.createDraft(owner.id, pid, { title: '꺼진', modelId: off.id }),
    ).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'VALIDATION_FAILED' }) as object,
    });
    const on = await addModel({ unitPriceKrw: 300 });
    const est = data<{ unitPriceKrw: number; amountKrw: number; allowed: boolean }>(
      await api().get(`/projects/${pid}/drafts/estimate?imageCount=3&modelId=${on.id}`).expect(200),
    );
    expect(est.unitPriceKrw).toBe(300);
    expect(est.amountKrw).toBe(900);
    // 모델 드롭다운용 단가는 한 번에: estimate의 단가와 같은 값
    const prices = data<{ modelId: string; unitPriceKrw: number | null }[]>(
      await api().get(`/projects/${pid}/drafts/model-prices`).expect(200),
    );
    expect(prices.find((p) => p.modelId === on.id)?.unitPriceKrw).toBe(300);
    expect(prices.some((p) => p.modelId === off.id)).toBe(false);
  });

  it('단가를 비우면 기준 단가로 청구한다. 둘 다 비울 수는 없다 (판마다 단가가 없어서)', async () => {
    // 둘 다 없는 모델은 만들 수 없고, 있는 모델도 둘 다 비우게 바꿀 수 없다 (400)
    await expect(addModel({ unitPriceKrw: null })).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'VALIDATION_FAILED' }) as object,
    });
    const m = await addModel({ unitPriceKrw: null, listPriceKrw: 85 });
    await expect(models.adminUpdate(m.id, { listPriceKrw: null })).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'VALIDATION_FAILED' }) as object,
    });
    const est = data<{ unitPriceKrw: number }>(
      await api().get(`/projects/${pid}/drafts/estimate?imageCount=1&modelId=${m.id}`).expect(200),
    );
    expect(est.unitPriceKrw).toBe(85);
    // 운영자가 단가를 정하면 그 값이 먼저
    await models.adminUpdate(m.id, { unitPriceKrw: 120 });
    const est2 = data<{ unitPriceKrw: number }>(
      await api().get(`/projects/${pid}/drafts/estimate?imageCount=1&modelId=${m.id}`).expect(200),
    );
    expect(est2.unitPriceKrw).toBe(120);
  });

  it('고쳐서 새로 만들기는 같은 모델을 지금 단가로, 다시 만들기(재시도)는 그 버전의 단가 그대로', async () => {
    const m = await addModel({ unitPriceKrw: 500 });
    const v1 = await drafts.createDraft(owner.id, pid, {
      title: '이어 가기',
      imageCount: 1,
      modelId: m.id,
    });
    const done = await until(v1.id);
    expect(done.status).toBe('READY');
    await models.adminUpdate(m.id, { unitPriceKrw: 9000 });
    // 고쳐서 새로 만들기 창의 예상 사용량은 같은 모델의 지금 단가 (관리자가 바꾼 9000)
    const est = data<{ unitPriceKrw: number }>(
      await api()
        .get(`/projects/${pid}/drafts/estimate?imageCount=1&versionId=${v1.id}`)
        .expect(200),
    );
    expect(est.unitPriceKrw).toBe(9000);
    const v2 = await drafts.createVersion(owner.id, v1.draft.id, {
      instructions: '더 밝게',
      sourceVersionId: v1.id,
    });
    expect(v2.model).toEqual({ label: m.label });
    const r2 = await reserveOf(v2.id);
    expect(Number(r2.unitPriceKrw)).toBe(9000);
    await until(v2.id);
    // 다시 만들기: 취소한 버전을 다시 만들면 그 버전에 적힌 단가 그대로 (만든 때 9000)
    // 시작하기 전에만 취소할 수 있어, 워커가 가져가지 않게 큐를 잠깐 멈춘다
    const queue = app.get<Queue>(getQueueToken(GENERATION_QUEUE));
    await queue.pause();
    const v3 = await drafts.createVersion(owner.id, v1.draft.id, {
      instructions: '취소할 것',
      sourceVersionId: v1.id,
    });
    await drafts.cancel(owner.id, v3.id);
    await queue.resume();
    await drafts.retry(owner.id, v3.id);
    await models.adminUpdate(m.id, { unitPriceKrw: 7000 });
    const r3 = await reserveOf(v3.id);
    expect(Number(r3.unitPriceKrw)).toBe(9000);
    await until(v3.id);
  });

  it('관리자: 기본 모델은 하나만 (새 기본을 정하면 앞 기본이 꺼진다), 모델 이름이 겹치면 400', async () => {
    // 켜진 기본 모델은 함께 도는 다른 테스트의 '고르지 않은 요청' 단가를 바꾼다: 꺼진 모델로만 본다 (pick은 켜진 기본만 쓴다)
    const a = await addModel({ enabled: false });
    const b = await addModel({ enabled: false });
    try {
      await models.adminUpdate(a.id, { isDefault: true });
      await models.adminUpdate(b.id, { isDefault: true });
      const rows = await prisma.aiModel.findMany({ where: { publicId: { in: [a.id, b.id] } } });
      expect(rows.find((r) => r.publicId === a.id)?.isDefault).toBe(false);
      expect(rows.find((r) => r.publicId === b.id)?.isDefault).toBe(true);
    } finally {
      await prisma.aiModel.updateMany({
        where: { publicId: { in: [a.id, b.id] } },
        data: { isDefault: false },
      });
    }
    await expect(
      models.adminCreate({ model: a.model, label: '겹침', unitPriceKrw: 1 }),
    ).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'VALIDATION_FAILED' }) as object,
    });
  });

  it('관리자: 모델 지우기 — 기본 모델은 400, 지워도 그 모델로 만든 시안은 복사해 둔 모델·단가로 다시 만든다', async () => {
    const d = await addModel({ enabled: false });
    try {
      await models.adminUpdate(d.id, { isDefault: true });
      await expect(models.adminDelete(d.id)).rejects.toMatchObject({
        response: expect.objectContaining({ code: 'VALIDATION_FAILED' }) as object,
      });
    } finally {
      await prisma.aiModel.updateMany({ where: { publicId: d.id }, data: { isDefault: false } });
    }
    // 쓴 적 있는 모델도 행을 지운다: 시안 버전이 모델 이름·이름표·단가를 복사해 두고 있어서
    const m = await addModel({ unitPriceKrw: 640 });
    const v1 = await drafts.createDraft(owner.id, pid, {
      title: '지울 모델',
      imageCount: 1,
      modelId: m.id,
    });
    await until(v1.id);
    const gone = await models.adminDelete(m.id);
    expect(gone).toMatchObject({ id: m.id, model: m.model, unitPriceKrw: 640 });
    expect(await prisma.aiModel.findUnique({ where: { publicId: m.id } })).toBeNull();
    // 사용자 목록에서 빠진다
    const list = data<{ id: string }[]>(await api().get('/ai-models').expect(200));
    expect(list.some((x) => x.id === m.id)).toBe(false);
    // 고쳐서 새로 만들기: 목록에 없으니 복사해 둔 값(640)으로 이어 간다
    const v2 = await drafts.createVersion(owner.id, v1.draft.id, {
      instructions: '한 번 더',
      sourceVersionId: v1.id,
    });
    expect(Number((await reserveOf(v2.id)).unitPriceKrw)).toBe(640);
    await until(v2.id);
    // 없는 모델은 404
    await expect(models.adminDelete(m.id)).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'NOT_FOUND' }) as object,
    });
  });
});
