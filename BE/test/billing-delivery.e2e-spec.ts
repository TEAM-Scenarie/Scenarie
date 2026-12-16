// 3차 e2e 테스트: AI 사용량 원장, 건별 결제, 납품, 공유 링크.
// 실제 앱·DB·Redis 작업 큐·워커로 실행하고, AI 생성만 가짜 생성기(AI_PROVIDER=mock), 메일은 모아서 확인한다.
// 실행: npm run test:e2e   (MySQL·Redis 필요: npm run db:up)
import { getQueueToken } from '@nestjs/bullmq';
import { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { Queue } from 'bullmq';
import { Server } from 'node:http';
import sharp from 'sharp';
import request from 'supertest';
import type { App } from 'supertest/types';
import { IMAGE_GENERATOR, ImageGenerator } from '../src/core/infra/ai/image-generator';
import { Mail, MailService } from '../src/core/infra/mail/mail.service';
import { PrismaService } from '../src/core/infra/prisma/prisma.service';
import { DELIVERY_NOTICE_QUEUE } from '../src/core/infra/queue/queues';
import { StorageService } from '../src/core/infra/storage/storage.service';
import { AuthService } from '../src/domains/auth/auth.service';
import { GenerationService } from '../src/domains/drafts/generation.service';
import { sendDeclaredUpload } from './declared-upload';
import { waitUntilBlocked } from './lock-wait';

process.env.AI_PROVIDER = 'mock';
process.env.AI_MOCK_DELAY_MS = '50';
process.env.AI_IMAGE_SIZE = '256x256';
process.env.AI_IMAGE_UNIT_PRICE_KRW = '500';
process.env.DELIVERY_FILE_MAX_BYTES = String(1024 * 1024); // 1MB (크기 초과를 확인하려고 작게)

const run = Date.now();
let seq = 0;
const publicId = () => `01BIL${String(run).slice(-12)}${String(++seq).padStart(9, '0')}`;
const mails: Mail[] = [];

// 앞부분만 MP4 형식인 가짜 영상 (형식 판별은 앞부분 바이트로 한다)
const fakeMp4 = (size: number) =>
  Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypmp42'), Buffer.alloc(size)]);

interface Version {
  id: string;
  status: string;
  reviewStatus: string;
}
interface Delivery {
  id: string;
  round: number;
  status: string;
  note: string | null;
  files: { id: string; kind: string; mimeType: string }[];
  decidedBy: { name: string } | null;
}
interface Quota {
  used: number;
  reserved: number;
  free: number;
}

describe('사용량·정산·납품·공유 (e2e)', () => {
  let app: NestExpressApplication;
  let http: App;
  let prisma: PrismaService;
  // 토큰: owner(OWNER), member(담당자 MEMBER), client(광고주)
  const t: Record<'owner' | 'member' | 'client', string> = { owner: '', member: '', client: '' };
  let wid = '';
  let pid = '';
  const users = {} as Record<keyof typeof t, { id: bigint; publicId: string }>;

  const api = (who: keyof typeof t) => ({
    get: (path: string) =>
      request(http).get(`/api/v1${path}`).set('Authorization', `Bearer ${t[who]}`),
    post: (path: string, body?: object) =>
      request(http).post(`/api/v1${path}`).set('Authorization', `Bearer ${t[who]}`).send(body),
    put: (path: string, body: object) =>
      request(http).put(`/api/v1${path}`).set('Authorization', `Bearer ${t[who]}`).send(body),
    del: (path: string) =>
      request(http).delete(`/api/v1${path}`).set('Authorization', `Bearer ${t[who]}`),
    upload: (path: string, file: Buffer, name: string) =>
      request(http)
        .post(`/api/v1${path}`)
        .set('Authorization', `Bearer ${t[who]}`)
        .attach('file', file, name),
  });
  const data = <T>(res: request.Response) => (res.body as { data: T }).data;
  const errorCode = (res: request.Response) => (res.body as { error: { code: string } }).error.code;
  const projectStatus = async () =>
    data<{ status: string }>(await api('owner').get(`/projects/${pid}`)).status;
  // 서명 URL은 절대 주소라서 supertest에는 경로+쿼리만 넘긴다
  const fetchUrl = (url: string) => {
    const u = new URL(url);
    return request(http).get(u.pathname + u.search);
  };
  // 이 워크스페이스에 새 프로젝트를 만든다 (진행 중 주문이 한 건뿐이라 주문 테스트마다 새 프로젝트에서)
  const newProject = async (title: string, clientName = '노을향') =>
    data<{ id: string }>(
      await api('owner').post(`/workspaces/${wid}/projects`, { title, clientName }).expect(201),
    ).id;
  /**
   * 납품·결정 알림 메일은 커밋된 뒤 큐 작업으로 나간다 (알림 대기열, delivery-reminder.service.ts record·relay).
   * 메일 서버 오류 뒤 다시 시도를 기다리는(지연된) 작업이 있으면 앞당겨 실행시키며 기다린다
   */
  const waitForDeliveryMail = async (check: () => boolean, what: string) => {
    const queue = app.get<Queue>(getQueueToken(DELIVERY_NOTICE_QUEUE));
    for (let i = 0; i < 100; i++) {
      for (const job of await queue.getDelayed()) await job.promote();
      if (check()) return;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error(`기다린 메일이 오지 않음: ${what}`);
  };

  async function waitDone(vid: string): Promise<Version> {
    for (let i = 0; i < 100; i++) {
      const v = data<Version>(await api('owner').get(`/draft-versions/${vid}`).expect(200));
      if (v.status === 'READY' || v.status === 'FAILED') return v;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error('시안 생성이 끝나지 않음');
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
    const auth = app.get(AuthService);
    jest.spyOn(MailService.prototype, 'send').mockImplementation((m: Mail) => {
      mails.push(m);
      return Promise.resolve();
    });

    for (const who of Object.keys(t) as (keyof typeof t)[]) {
      const u = await prisma.user.create({
        data: {
          publicId: publicId(),
          email: `bil-${who}.${run}@example.com`,
          name: who,
          emailVerifiedAt: new Date(),
        },
      });
      users[who] = u;
      t[who] = (await auth.startSession(u, {})).accessToken;
    }

    const ws = data<{ id: string }>(
      await api('owner').post('/workspaces', { name: 'bil', businessType: 'STUDIO' }),
    );
    wid = ws.id;
    const wsRow = await prisma.workspace.findUniqueOrThrow({ where: { publicId: wid } });
    await prisma.workspaceMember.create({
      data: { workspaceId: wsRow.id, userId: users.member.id, role: 'MEMBER' },
    });
    pid = data<{ id: string }>(
      await api('owner').post(`/workspaces/${wid}/projects`, {
        title: '향수 촬영',
        clientName: '노을향',
        assigneeIds: [users.member.publicId],
      }),
    ).id;
    const projectRow = await prisma.project.findUniqueOrThrow({ where: { publicId: pid } });
    await prisma.projectMember.create({
      data: { projectId: projectRow.id, userId: users.client.id, role: 'CLIENT' },
    });
    await api('owner')
      .put(`/projects/${pid}/brief`, { productName: '노을 향수', color: ['주황'] })
      .expect(200);
  });

  afterAll(async () => {
    jest.restoreAllMocks();
    await app?.close(); // 앱 시작에 실패했으면 app이 없다 (원래 오류가 가려지지 않게)
  });

  // ---------- AI 사용량 ----------

  let approvedVersionId = '';
  let failedVersionId = '';

  it('예상 사용량 → 생성 성공 장수만 확정', async () => {
    const est = data<{ amountKrw: number; quota: Quota; allowed: boolean }>(
      await api('owner').get(`/projects/${pid}/drafts/estimate?imageCount=2`).expect(200),
    );
    expect(est).toMatchObject({ amountKrw: 1000, allowed: true });
    expect(est.quota).toMatchObject({ used: 0, reserved: 0 });
    // MEMBER(담당자)에게는 요청할 수 있는지만 (단가·금액·계정 합계는 MANAGER 이상, usage.model.ts)
    const memberEst = data<Record<string, unknown>>(
      await api('member').get(`/projects/${pid}/drafts/estimate?imageCount=2`).expect(200),
    );
    expect(memberEst).toMatchObject({
      imageCount: 2,
      allowed: true,
      unitPriceKrw: null,
      amountKrw: null,
      quota: null,
    });

    const v = data<Version>(
      await api('member')
        .post(`/projects/${pid}/drafts`, { title: '노을빛', imageCount: 2 })
        .expect(201),
    );
    expect((await waitDone(v.id)).status).toBe('READY');
    approvedVersionId = v.id;

    const summary = data<{
      confirmed: { images: number; amountKrw: number };
      quota: Quota;
      byProject: { projectId: string; images: number }[];
    }>(await api('owner').get('/me/usage').expect(200)); // 사용량은 계정(대표) 단위
    expect(summary.confirmed).toMatchObject({ images: 2, freeImages: 0, amountKrw: 1000 });
    expect(summary.quota).toMatchObject({ used: 2, reserved: 0 });
    expect(summary.byProject).toEqual([expect.objectContaining({ projectId: pid, images: 2 })]);

    // 다른 사람은 대표의 사용량을 볼 수 없다: /me는 자기 계정 것뿐 (생성한 적이 없어 비어 있다)
    const theirs = await api('member').get('/me/usage').expect(200);
    expect((theirs.body as { data: { confirmed: { images: number } } }).data.confirmed.images).toBe(
      0,
    );
  });

  it('생성에 실패하면 청구하지 않고 예약을 돌려준다', async () => {
    const v = data<Version>(
      await api('owner')
        .post(`/projects/${pid}/drafts`, {
          title: '실패',
          instructions: '[mock-reject]',
          imageCount: 3,
        })
        .expect(201),
    );
    expect((await waitDone(v.id)).status).toBe('FAILED');
    failedVersionId = v.id;
    const summary = data<{
      confirmed: { images: number };
      released: { images: number };
      quota: Quota;
    }>(await api('owner').get('/me/usage'));
    expect(summary.confirmed.images).toBe(2);
    expect(summary.released.images).toBe(3);
    expect(summary.quota).toMatchObject({ used: 2, reserved: 0 });
  });

  // ---------- 건별 결제 ----------

  it('시안 승인 전에는 납품을 시작할 수 없다', async () => {
    const res = await api('member')
      .post(`/projects/${pid}/deliveries`, { title: '최종본' })
      .expect(409);
    expect(errorCode(res)).toBe('INVALID_DELIVERY_STATE');

    await api('member').post(`/draft-versions/${approvedVersionId}/review`).expect(200);
    await api('client').post(`/draft-versions/${approvedVersionId}/approve`, {}).expect(200);
    expect(await projectStatus()).toBe('APPROVED');
  });

  // ---------- 납품 ----------

  let round1 = '';
  let round2 = '';
  it('준비 중인 회차는 광고주에게 보이지 않고, 파일 형식·크기를 검사한다', async () => {
    const d = data<Delivery>(
      await api('member').post(`/projects/${pid}/deliveries`, { title: '최종본' }).expect(201),
    );
    expect(d).toMatchObject({ round: 1, status: 'PREPARING' });
    expect(await projectStatus()).toBe('PRODUCTION');
    round1 = d.id;

    await api('member').post(`/projects/${pid}/deliveries`, { title: '또' }).expect(409); // 진행 중 회차
    await api('member').post(`/deliveries/${round1}/send`, {}).expect(409); // 파일 없음

    const video = data<{ id: string; kind: string; mimeType: string }>(
      await api('member')
        .upload(`/deliveries/${round1}/files`, fakeMp4(2048), '광고.mp4')
        .expect(201),
    );
    expect(video).toMatchObject({ kind: 'DELIVERABLE', mimeType: 'video/mp4' });
    await api('member')
      .upload(`/deliveries/${round1}/files`, Buffer.from('hello'), 'a.txt')
      .expect(415);
    expect(
      errorCode(
        await api('member')
          .upload(`/deliveries/${round1}/files`, fakeMp4(1024 * 1024 + 1), 'big.mp4')
          .expect(413),
      ),
    ).toBe('FILE_TOO_LARGE');
    await api('client').upload(`/deliveries/${round1}/files`, fakeMp4(10), 'c.mp4').expect(404);

    expect(data<unknown[]>(await api('client').get(`/projects/${pid}/deliveries`))).toEqual([]);
    await api('client').get(`/deliveries/${round1}`).expect(404);
    await api('client').get(`/files/${video.id}/download`).expect(404);
    // 일반 파일 목록에는 납품 파일이 섞이지 않고, 종류로 골라 볼 수도 없다
    const files = data<{ kind: string }[]>(await api('owner').get(`/projects/${pid}/files`));
    expect(files.some((f) => f.kind === 'DELIVERABLE')).toBe(false);
    await api('client').get(`/projects/${pid}/files?kind=DELIVERABLE`).expect(400);
  });

  it('납품 → 광고주 수정 요청 → 다음 회차 납품 → 수령 확인', async () => {
    const sent = data<Delivery>(
      await api('member').post(`/deliveries/${round1}/send`, { note: '보정 완료본' }).expect(200),
    );
    expect(sent).toMatchObject({ status: 'SENT', note: '보정 완료본' });
    expect(await projectStatus()).toBe('DELIVERED');
    await waitForDeliveryMail(
      () => mails.some((m) => m.to.startsWith('bil-client') && m.subject.includes('1회차 납품')),
      '납품 알림',
    );

    await api('member').upload(`/deliveries/${round1}/files`, fakeMp4(10), 'late.mp4').expect(409);
    await api('member').del(`/files/${sent.files[0].id}`).expect(409); // 납품한 파일은 삭제 불가

    const seen = data<Delivery[]>(await api('client').get(`/projects/${pid}/deliveries`));
    expect(seen.map((x) => x.id)).toEqual([round1]);
    await api('client').get(`/files/${sent.files[0].id}/download`).expect(200);

    await api('member').post(`/deliveries/${round1}/accept`, {}).expect(403); // 광고주만
    const revision = data<Delivery>(
      await api('client')
        .post(`/deliveries/${round1}/request-revision`, { note: '색감을 조금 더 따뜻하게' })
        .expect(200),
    );
    expect(revision.status).toBe('REVISION_REQUESTED');
    expect(await projectStatus()).toBe('PRODUCTION');
    await waitForDeliveryMail(
      () => mails.some((m) => m.to.startsWith('bil-member') && m.text.includes('색감')),
      '수정 요청 알림',
    );

    const d2 = data<Delivery>(
      await api('member').post(`/projects/${pid}/deliveries`, { title: '최종본 수정' }).expect(201),
    );
    expect(d2.round).toBe(2);
    round2 = d2.id;
    const photo = await sharp({
      create: { width: 32, height: 32, channels: 3, background: '#f80' },
    })
      .png()
      .toBuffer();
    await api('member').upload(`/deliveries/${round2}/files`, photo, '컷1.png').expect(201);
    await api('member').post(`/deliveries/${round2}/send`, {}).expect(200);
    const accepted = data<Delivery>(
      await api('client').post(`/deliveries/${round2}/accept`, { note: '감사합니다' }).expect(200),
    );
    expect(accepted).toMatchObject({ status: 'ACCEPTED', decidedBy: { name: 'client' } });
    await api('client').post(`/deliveries/${round2}/accept`, {}).expect(409); // 두 번 확인 불가

    const activities = data<{ action: string }[]>(
      await api('client').get(`/projects/${pid}/activities?size=100`),
    );
    expect(activities.map((a) => a.action)).toEqual(
      expect.arrayContaining(['delivery.sent', 'delivery.accepted', 'delivery.revision_requested']),
    );
    expect(activities.some((a) => a.action === 'delivery.file_added')).toBe(false); // 팀 내부 활동
  });

  // ---------- 공유 링크 ----------

  it('납품한 회차·승인된 시안만 공유되고, 로그인 없이 열람, 취소하면 404', async () => {
    await api('member').post(`/deliveries/${round1}/share-links`, {}).expect(409); // 수정 요청된 회차
    await api('client').post(`/deliveries/${round2}/share-links`, {}).expect(403); // 광고주는 만들 수 없음
    await api('member')
      .post(`/deliveries/${round2}/share-links`, { expiresInDays: 91 })
      .expect(400);

    const link = data<{ id: string; url: string; token: string }>(
      await api('member')
        .post(`/deliveries/${round2}/share-links`, { expiresInDays: 7 })
        .expect(201),
    );
    expect(link.url).toContain(`/shared/${link.token}`);

    // 로그인 없이 열람
    const shared = data<{
      type: string;
      title: string;
      project: { title: string };
      files: { url: string; thumbnailUrl: string | null }[];
    }>(await request(http).get(`/api/v1/shared/${link.token}`).expect(200));
    expect(shared).toMatchObject({
      type: 'DELIVERY',
      title: '최종본 수정 (2회차)',
      project: { title: '향수 촬영' },
    });
    expect(shared.files).toHaveLength(1);
    expect(shared.files[0].thumbnailUrl).not.toBeNull();
    const content = await fetchUrl(shared.files[0].url).expect(200);
    expect(content.headers['content-type']).toBe('image/png');

    const links = data<{ id: string; viewCount: number; active: boolean }[]>(
      await api('member').get(`/projects/${pid}/share-links`),
    );
    expect(links.find((l) => l.id === link.id)).toMatchObject({ viewCount: 1, active: true });

    // 승인된 시안 버전 공유 (실패한 버전은 공유 불가)
    const draftLink = data<{ token: string }>(
      await api('owner').post(`/draft-versions/${approvedVersionId}/share-links`, {}).expect(201),
    );
    const draftShared = data<{ type: string; files: unknown[] }>(
      await request(http).get(`/api/v1/shared/${draftLink.token}`).expect(200),
    );
    expect(draftShared).toMatchObject({ type: 'DRAFT_VERSION' });
    expect(draftShared.files).toHaveLength(2);
    expect(
      errorCode(
        await api('owner').post(`/draft-versions/${failedVersionId}/share-links`, {}).expect(409),
      ),
    ).toBe('INVALID_DRAFT_STATE');

    // 취소하면 같은 링크가 404
    await api('member').del(`/share-links/${link.id}`).expect(204);
    await request(http).get(`/api/v1/shared/${link.token}`).expect(404);
    await request(http).get('/api/v1/shared/not-a-real-token').expect(404);
  });

  it('공유 링크 유효 기간을 null로 보내면 기본 기간(30일)으로 만든다', async () => {
    const before = Date.now();
    const link = data<{ token: string; active: boolean; expiresAt: string }>(
      await api('member')
        .post(`/deliveries/${round2}/share-links`, { expiresInDays: null })
        .expect(201),
    );
    expect(link.active).toBe(true);
    const days = (new Date(link.expiresAt).getTime() - before) / (24 * 60 * 60 * 1000);
    expect(days).toBeGreaterThan(29.9);
    expect(days).toBeLessThan(30.1);
    await request(http).get(`/api/v1/shared/${link.token}`).expect(200);
  });

  // ---------- 납품 파일 저장·삭제의 경계 ----------

  // 준비 중(PREPARING) 회차를 직접 만든다. (API로 만들려면 앞 회차가 끝나야 해서 흐름이 길어진다)
  const preparingDelivery = async (round: number) => {
    const project = await prisma.project.findUniqueOrThrow({ where: { publicId: pid } });
    return prisma.delivery.create({
      data: {
        publicId: publicId(),
        projectId: project.id,
        round,
        title: `경계 확인 ${round}`,
        createdById: users.owner.id,
      },
    });
  };
  const pngPhoto = () =>
    sharp({ create: { width: 32, height: 32, channels: 3, background: '#0af' } })
      .png()
      .toBuffer();

  it('납품 파일의 썸네일 저장이 실패하면 저장소에 올린 원본도 지운다', async () => {
    const delivery = await preparingDelivery(50);
    const storage = app.get(StorageService);
    const putFile = jest.spyOn(storage, 'putFile');
    const put = jest.spyOn(storage, 'put').mockRejectedValueOnce(new Error('저장 공간 부족'));
    try {
      await api('member')
        .upload(`/deliveries/${delivery.publicId}/files`, await pngPhoto(), '컷.png')
        .expect(500);
      expect(put).toHaveBeenCalledTimes(1); // 썸네일 저장 시도
      const [originalKey] = putFile.mock.calls[0];
      await expect(storage.read(originalKey)).rejects.toThrow(); // 원본이 남지 않았다
    } finally {
      putFile.mockRestore();
      put.mockRestore();
    }
    expect(await prisma.file.count({ where: { deliveryId: delivery.id } })).toBe(0);
  });

  it('납품 처리 중인 회차의 파일 삭제는 납품이 끝난 뒤의 상태로 판단한다', async () => {
    const delivery = await preparingDelivery(51);
    const file = data<{ id: string }>(
      await api('member')
        .upload(`/deliveries/${delivery.publicId}/files`, await pngPhoto(), '컷.png')
        .expect(201),
    );

    // 납품(send)이 회차 행을 잠그고 SENT로 바꾸는 중에 삭제 요청이 들어온 상황
    let pending: Promise<request.Response> | undefined;
    await prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM deliveries WHERE id = ${delivery.id} FOR UPDATE`;
        await tx.delivery.update({
          where: { id: delivery.id },
          data: { status: 'SENT', sentAt: new Date() },
        });
        pending = api('member')
          .del(`/files/${file.id}`)
          .then((r) => r);
        // 삭제 요청이 이 트랜잭션의 잠금을 기다리는 지점까지 온 것을 확인한다 (test/lock-wait.ts)
        await waitUntilBlocked(tx, pending);
      },
      { timeout: 15_000 },
    );

    const res = await pending!;
    expect(res.status).toBe(409);
    expect(errorCode(res)).toBe('INVALID_DELIVERY_STATE');
    const row = await prisma.file.findUniqueOrThrow({ where: { publicId: file.id } });
    expect(row.deletedAt).toBeNull(); // 납품된 회차에 파일이 그대로 남는다
  });

  it('회차 설명을 공백뿐인 값으로 바꾸면 빈 글자가 아니라 null(설명 없음)로 저장된다', async () => {
    const delivery = await preparingDelivery(52);
    const patch = (note: string | null) =>
      request(http)
        .patch(`/api/v1/deliveries/${delivery.publicId}`)
        .set('Authorization', `Bearer ${t.member}`)
        .send({ note });
    expect(data<{ note: string | null }>(await patch('  보정 완료본 ').expect(200)).note).toBe(
      '보정 완료본',
    );
    expect(data<{ note: string | null }>(await patch('   ').expect(200)).note).toBeNull();
    expect(
      (await prisma.delivery.findUniqueOrThrow({ where: { id: delivery.id } })).note,
    ).toBeNull();
    // 이미 null이면 바뀐 것이 없어 기록도 남지 않는다
    const updates = await prisma.activityLog.count({
      where: { action: 'delivery.updated', targetId: delivery.id },
    });
    await patch('').expect(200);
    expect(
      await prisma.activityLog.count({
        where: { action: 'delivery.updated', targetId: delivery.id },
      }),
    ).toBe(updates);
  });

  it('Content-Length로 한도보다 큰 파일을 예고한 납품 업로드는 본문을 받기 전에 413이다', async () => {
    const delivery = await preparingDelivery(53);
    const server = http as unknown as Server;
    const path = `/api/v1/deliveries/${delivery.publicId}/files`;
    const huge = 50 * 1024 * 1024; // DELIVERY_FILE_MAX_BYTES(이 테스트 1MB)보다 훨씬 큼
    const tooLarge = await sendDeclaredUpload(server, path, t.member, huge);
    expect(tooLarge.status).toBe(413);
    expect(tooLarge.body.error).toMatchObject({
      code: 'FILE_TOO_LARGE',
      message: '납품 파일 크기 한도(최대 1MB)를 넘었어요.', // 한도를 문구에 넣는다
    });
    // 광고주에게 준비 중 회차는 없는 것과 같다 (크기보다 공개 범위가 먼저)
    expect((await sendDeclaredUpload(server, path, t.client, huge)).status).toBe(404);
  });

  it('종료된 프로젝트에 회차를 만들면 종료를 알리는 409이다', async () => {
    const closed = await newProject('종료된 건', '빛솔');
    await prisma.project.update({ where: { publicId: closed }, data: { status: 'CLOSED' } });
    const res = await api('owner')
      .post(`/projects/${closed}/deliveries`, { title: '추가' })
      .expect(409);
    // 종료된 프로젝트는 읽기 전용이라 쓰기 공통 확인(access.service.ts)에서 PROJECT_CLOSED로 끝난다
    expect(res.body).toMatchObject({ error: { code: 'PROJECT_CLOSED' } });
  });

  it('참여자가 아닌 사람에게 있는 회차와 없는 회차는 같은 404로 보인다', async () => {
    const outsider = await prisma.user.create({
      data: {
        publicId: publicId(),
        email: `bil-outsider.${run}@example.com`,
        name: 'outsider',
        emailVerifiedAt: new Date(),
      },
    });
    const token = (await app.get(AuthService).startSession(outsider, {})).accessToken;
    const get = (did: string) =>
      request(http).get(`/api/v1/deliveries/${did}`).set('Authorization', `Bearer ${token}`);
    const existing = await get(round1).expect(404);
    const missing = await get(publicId()).expect(404);
    expect(existing.body).toEqual(missing.body);
    expect(existing.body).toMatchObject({
      error: { code: 'NOT_FOUND', message: '납품을 찾을 수 없어요.' },
    });
  });

  // ---------- 삭제된 프로젝트의 생성 작업 ----------

  it('프로젝트가 삭제되면 대기 중이던 생성 작업은 AI를 호출하지 않고 취소되고 예약은 반환된다', async () => {
    // 워커보다 먼저 삭제되도록, 큐를 거치지 않고 작업 행을 직접 만들어 워커가 하는 일(run)을 호출한다
    const draft = await prisma.draft.findFirstOrThrow({ where: { project: { publicId: pid } } });
    const version = await prisma.draftVersion.create({
      data: {
        publicId: publicId(),
        draftId: draft.id,
        version: 99,
        prompt: 'queued before delete',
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
    const project = await prisma.project.findUniqueOrThrow({ where: { publicId: pid } });
    await prisma.usageEntry.create({
      data: {
        workspaceId: project.workspaceId,
        userId: users.owner.id, // 청구 계정 = 작업실 대표
        projectId: project.id,
        generationJobId: job.id,
        type: 'RESERVE',
        quantity: 1,
        unitPriceKrw: 500,
        amountKrw: 500,
      },
    });
    await prisma.project.update({ where: { id: project.id }, data: { deletedAt: new Date() } });

    const generator = app.get<ImageGenerator>(IMAGE_GENERATOR);
    const generate = jest.spyOn(generator, 'generate');
    await app.get(GenerationService).run(job.publicId, 1, 3);

    expect(generate).not.toHaveBeenCalled();
    expect(await prisma.generationJob.findUniqueOrThrow({ where: { id: job.id } })).toMatchObject({
      status: 'CANCELLED',
      errorCode: 'PROJECT_DELETED',
    });
    expect(
      await prisma.usageEntry.findUnique({
        where: { generationJobId_type: { generationJobId: job.id, type: 'RELEASE' } },
      }),
    ).toMatchObject({ quantity: 1 });
  });
});
