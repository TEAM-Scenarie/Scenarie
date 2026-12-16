// AI 시안(2차) e2e 테스트.
// 실제 앱·DB·Redis 작업 큐·워커로 "생성 요청 → 생성 → 검토 요청 → 수정 요청 → 수정 시안 → 승인" 전체를 실행한다.
// AI 생성만 가짜 생성기(AI_PROVIDER=mock)를 쓰고, 메일은 모아서 확인한다.
// 실행: npm run test:e2e   (MySQL·Redis 필요: npm run db:up)
import { getQueueToken } from '@nestjs/bullmq';
import { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { Queue } from 'bullmq';
import sharp from 'sharp';
import request from 'supertest';
import type { App } from 'supertest/types';
import { Mail, MailService } from '../src/core/infra/mail/mail.service';
import { PrismaService } from '../src/core/infra/prisma/prisma.service';
import { DRAFT_REVIEW_NOTICE_QUEUE } from '../src/core/infra/queue/queues';
import { AuthService } from '../src/domains/auth/auth.service';
import {
  RealtimeService,
  type RealtimeMessage,
} from '../src/domains/notifications/realtime.service';

process.env.AI_PROVIDER = 'mock';
process.env.AI_MOCK_DELAY_MS = '100';
process.env.AI_IMAGE_SIZE = '512x512';

const run = Date.now();
let seq = 0;
const publicId = () => `01DRF${String(run).slice(-12)}${String(++seq).padStart(9, '0')}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const mails: Mail[] = [];

interface Version {
  id: string;
  version: number;
  status: string;
  reviewStatus: string;
  imageCount: number;
  prompt: string | null;
  images: { fileId: string; index: number; hasThumbnail: boolean }[];
  job: { status: string; errorCode: string | null } | null;
  approval: { note: string | null } | null;
  draft: { id: string; status: string };
}

describe('AI 시안 (e2e)', () => {
  let app: NestExpressApplication;
  let http: App;
  let prisma: PrismaService;
  let auth: AuthService;
  // 토큰: owner(OWNER), member(담당자 MEMBER), client(광고주)
  const t: Record<'owner' | 'member' | 'client', string> = { owner: '', member: '', client: '' };
  const users = {} as Record<keyof typeof t, { id: bigint; publicId: string; email: string }>;
  let pid = '';

  const api = (who: keyof typeof t) => ({
    get: (path: string) =>
      request(http).get(`/api/v1${path}`).set('Authorization', `Bearer ${t[who]}`),
    post: (path: string, body?: object) =>
      request(http).post(`/api/v1${path}`).set('Authorization', `Bearer ${t[who]}`).send(body),
    put: (path: string, body: object) =>
      request(http).put(`/api/v1${path}`).set('Authorization', `Bearer ${t[who]}`).send(body),
    del: (path: string) =>
      request(http).delete(`/api/v1${path}`).set('Authorization', `Bearer ${t[who]}`),
  });
  const data = <T>(res: request.Response) => (res.body as { data: T }).data;
  const errorCode = (res: request.Response) => (res.body as { error: { code: string } }).error.code;
  /** 시안 묶음 하나(GET /drafts/:did)에 보이는 버전 ID들 (최신부터) */
  const draftVersionIds = async (who: keyof typeof t, did: string) =>
    data<{ versions: { id: string }[] }>(
      await api(who).get(`/drafts/${did}`).expect(200),
    ).versions.map((v) => v.id);

  /** 버전 상태가 끝(READY·FAILED)날 때까지 다시 조회한다 — 프론트가 하는 것과 같은 방식 */
  async function waitDone(vid: string, who: keyof typeof t = 'owner'): Promise<Version> {
    for (let i = 0; i < 100; i++) {
      const v = data<Version>(await api(who).get(`/draft-versions/${vid}`).expect(200));
      if (v.status === 'READY' || v.status === 'FAILED') return v;
      await sleep(150);
    }
    throw new Error('시안 생성이 끝나지 않음');
  }

  const projectStatus = async () =>
    data<{ status: string }>(await api('owner').get(`/projects/${pid}`)).status;

  /**
   * 검토 요청 알림 메일은 요청 안에서 보내지 않고, 커밋된 뒤 큐 작업으로 나간다 (draft-review.service.ts [검토 요청 알림 메일]).
   * 메일 서버 오류 뒤 다시 시도를 기다리는(지연된) 작업은 앞당겨 실행시키며 기다린다
   */
  const waitForReviewMail = async (check: () => boolean, what: string) => {
    const queue = app.get<Queue>(getQueueToken(DRAFT_REVIEW_NOTICE_QUEUE));
    for (let i = 0; i < 150; i++) {
      for (const job of await queue.getDelayed()) await job.promote();
      if (check()) return;
      await sleep(100);
    }
    throw new Error(`기다린 메일이 오지 않음: ${what}`);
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
    auth = app.get(AuthService);
    jest.spyOn(MailService.prototype, 'send').mockImplementation((m: Mail) => {
      mails.push(m);
      return Promise.resolve();
    });

    // 사용자 3명 (로그인 API의 분당 제한을 피하려고 세션을 직접 만든다)
    for (const who of Object.keys(t) as (keyof typeof t)[]) {
      const u = await prisma.user.create({
        data: {
          publicId: publicId(),
          email: `drf-${who}.${run}@example.com`,
          name: who,
          emailVerifiedAt: new Date(),
        },
      });
      users[who] = u;
      t[who] = (await auth.startSession(u, {})).accessToken;
    }

    // 워크스페이스·프로젝트 (member는 담당자, client는 광고주로 등록)
    const ws = data<{ id: string }>(
      await api('owner').post('/workspaces', { name: 'drf', businessType: 'STUDIO' }),
    );
    const wsRow = await prisma.workspace.findUniqueOrThrow({ where: { publicId: ws.id } });
    await prisma.workspaceMember.create({
      data: { workspaceId: wsRow.id, userId: users.member.id, role: 'MEMBER' },
    });
    const p = data<{ id: string }>(
      await api('owner').post(`/workspaces/${ws.id}/projects`, {
        title: '캔들 촬영',
        clientName: '빛솔',
        assigneeIds: [users.member.publicId],
      }),
    );
    pid = p.id;
    const projectRow = await prisma.project.findUniqueOrThrow({ where: { publicId: pid } });
    await prisma.projectMember.create({
      data: { projectId: projectRow.id, userId: users.client.id, role: 'CLIENT' },
    });
  });

  afterAll(async () => {
    jest.restoreAllMocks();
    await app?.close(); // 앱 시작에 실패했으면 app이 없다 (원래 오류가 가려지지 않게)
  });

  let draftId = '';
  let v1: Version;

  /** 광고주가 보내 보는 팀 전용 동작 (수정 시안·묶음 보관·검토 요청·재시도·공유 링크 만들기) */
  const teamOnlyActions = (did: string, vid: string) => [
    () => api('client').post(`/drafts/${did}/versions`, { instructions: '더 밝게' }),
    () => api('client').post(`/drafts/${did}/archive`),
    () => api('client').post(`/draft-versions/${vid}/review`),
    () => api('client').post(`/draft-versions/${vid}/retry`),
    () => api('client').post(`/draft-versions/${vid}/share-links`, {}),
  ];

  it('브리프가 없으면 시안을 요청할 수 없다 (409 BRIEF_REQUIRED)', async () => {
    const res = await api('owner').post(`/projects/${pid}/drafts`, { title: '자연광' }).expect(409);
    expect((res.body as { error: { code: string } }).error.code).toBe('BRIEF_REQUIRED');
  });

  it('생성 요청 → 워커가 처리 → READY, 이미지 2장과 썸네일 다운로드', async () => {
    await api('owner').put(`/projects/${pid}/brief`, {
      productName: '핸드메이드 캔들',
      mood: ['따뜻한'],
      color: ['베이지', '우드톤'],
    });
    // 참조용 제품 사진 (지금 생성기는 받지 않아 프롬프트에 "reference photos" 문구가 없다)
    const photo = await sharp({
      create: { width: 64, height: 64, channels: 3, background: '#c9a' },
    })
      .png()
      .toBuffer();
    await request(http)
      .post(`/api/v1/projects/${pid}/files`)
      .set('Authorization', `Bearer ${t.owner}`)
      .field('kind', 'PRODUCT_PHOTO')
      .attach('file', photo, 'candle.png')
      .expect(201);

    const created = data<Version>(
      await api('member')
        .post(`/projects/${pid}/drafts`, { title: '따뜻한 자연광', instructions: '나무 테이블 위' })
        .expect(201),
    );
    expect(created.status).toBe('QUEUED');
    expect(created.prompt).toContain('Requested changes: 나무 테이블 위.');
    // 지금 생성기는 제품 사진을 받지 않으므로(usesReferences 없음) 프롬프트가 '참조 사진과 같게'를 요구하지 않는다
    expect(created.prompt).not.toContain('reference photos');
    draftId = created.draft.id;
    expect(await projectStatus()).toBe('DRAFTING'); // 첫 시안 요청 → 자동 전이

    v1 = await waitDone(created.id);
    expect(v1.status).toBe('READY');
    expect(v1.job?.status).toBe('SUCCEEDED');
    expect(v1.images).toHaveLength(2);
    const url = data<{ url: string }>(
      await api('owner')
        .get(`/files/${v1.images[0].fileId}/download?variant=thumbnail`)
        .expect(200),
    ).url;
    const thumb = await request(http)
      .get(new URL(url).pathname + new URL(url).search)
      .expect(200);
    expect(thumb.headers['content-type']).toBe('image/webp');
  });

  it('검토 요청 전에는 광고주에게 시안이 보이지 않는다', async () => {
    expect(
      data<{ items: unknown[] }>(await api('client').get(`/projects/${pid}/drafts`)).items,
    ).toEqual([]);
    // 묶음 하나를 직접 조회해도 공개된 버전이 없으면 없는 것으로 응답한다 (팀은 그대로 보인다)
    expect(errorCode(await api('client').get(`/drafts/${draftId}`).expect(404))).toBe('NOT_FOUND');
    expect(await draftVersionIds('member', draftId)).toEqual([v1.id]);
    await api('client').get(`/draft-versions/${v1.id}`).expect(404);
    await api('client').get(`/files/${v1.images[0].fileId}/download`).expect(404); // 이미지 파일 직접 접근도 차단
    // 팀 전용 동작도 403(권한 없음)이 아니라 404다: 403이면 공개 전 묶음·버전이 있다는 사실이 드러난다
    for (const send of teamOnlyActions(draftId, v1.id)) {
      const res = await send();
      expect({ status: res.status, code: errorCode(res) }).toEqual({
        status: 404,
        code: 'NOT_FOUND',
      });
    }
  });

  it('검토 요청 → 광고주에게 공개, 메일 알림, 프로젝트 REVIEW', async () => {
    // 광고주가 열어 둔 화면이 새로 고침 없이 시안을 받으려면, 광고주에게도 이 프로젝트의 'activity' 실시간 신호가 가야 한다
    // (FE2 useRefreshOnFocus가 그 신호로 시안 목록을 다시 읽는다)
    const sent: RealtimeMessage[] = [];
    const spy = jest
      .spyOn(app.get(RealtimeService), 'publish')
      .mockImplementation((m: RealtimeMessage[]) => {
        sent.push(...m);
        return Promise.resolve();
      });
    const reviewed = data<Version>(
      await api('member').post(`/draft-versions/${v1.id}/review`).expect(200),
    );
    for (
      let i = 0;
      i < 50 && !sent.some((m) => m.event === 'activity' && m.to.includes(users.client.publicId));
      i++
    )
      await sleep(100);
    spy.mockRestore();
    expect(
      sent.some(
        (m) =>
          m.event === 'activity' &&
          m.to.includes(users.client.publicId) &&
          (m.data as { projectId?: string }).projectId === pid,
      ),
    ).toBe(true);
    expect(reviewed.reviewStatus).toBe('IN_REVIEW');
    expect(await projectStatus()).toBe('REVIEW');
    await waitForReviewMail(
      () =>
        mails.some((m) => m.to.startsWith('drf-client') && m.subject.includes('새 시안 검토 요청')),
      '검토 요청 알림',
    );

    expect(await draftVersionIds('client', draftId)).toEqual([v1.id]);
    const seen = data<Version>(await api('client').get(`/draft-versions/${v1.id}`).expect(200));
    expect(seen.prompt).toBeNull(); // 프롬프트·작업 정보는 광고주에게 숨김
    expect(seen.job).toBeNull();
    await api('client').get(`/files/${v1.images[0].fileId}/download`).expect(200);
    // 두 번 누른 검토 요청은 200이고 아무것도 바꾸지 않는다 (활동 기록 한 번)
    await api('member').post(`/draft-versions/${v1.id}/review`).expect(200);
    expect(
      await prisma.activityLog.count({
        where: {
          action: 'draft_version.review_requested',
          targetId: (await prisma.draftVersion.findUniqueOrThrow({ where: { publicId: v1.id } }))
            .id,
        },
      }),
    ).toBe(1);
    // 공개된 뒤에는 광고주에게도 보이므로 팀 전용 동작은 403이다
    for (const send of teamOnlyActions(draftId, v1.id)) {
      const res = await send();
      expect({ status: res.status, code: errorCode(res) }).toEqual({
        status: 403,
        code: 'FORBIDDEN',
      });
    }
  });

  it('의견 → 광고주 수정 요청 → 프로젝트 DRAFTING', async () => {
    await api('client')
      .post(`/draft-versions/${v1.id}/comments`, { body: '좋아요', imageIndex: 1 })
      .expect(201);
    await api('client')
      .post(`/draft-versions/${v1.id}/comments`, { body: 'x', imageIndex: 5 })
      .expect(400);
    await api('member').post(`/draft-versions/${v1.id}/request-changes`, { note: 'x' }).expect(403); // 광고주만

    const changed = data<Version>(
      await api('client')
        .post(`/draft-versions/${v1.id}/request-changes`, { note: '배경을 더 밝게' })
        .expect(200),
    );
    expect(changed.reviewStatus).toBe('CHANGES_REQUESTED');
    expect(await projectStatus()).toBe('DRAFTING');
    const comments = data<{ body: string }[]>(
      await api('member').get(`/draft-versions/${v1.id}/comments`),
    );
    expect(comments.map((c) => c.body)).toEqual(['좋아요', '[수정 요청] 배경을 더 밝게']);
    // 기록에 의견 앞부분과 만든 시안 사진이 붙는다 (activity-log.service.ts withDetails). 광고주도 공개 의견의 앞부분은 본다
    type Act = { action: string; detail?: { text?: string; images?: { fileId: string }[] } };
    const team = data<Act[]>(await api('member').get(`/projects/${pid}/activities?size=100`));
    expect(team.find((a) => a.action === 'draft_comment.created')?.detail?.text).toBe('좋아요');
    expect(
      team.find((a) => a.action === 'draft_version.ready')?.detail?.images?.length,
    ).toBeGreaterThan(0);
    const client = data<Act[]>(await api('client').get(`/projects/${pid}/activities?size=100`));
    expect(client.find((a) => a.action === 'draft_comment.created')?.detail?.text).toBe('좋아요');
    expect(
      client.some(
        (a) => a.action === 'draft_version.ready' || a.action === 'draft_version.requested',
      ),
    ).toBe(false);
  });

  it('수정 시안 → 검토 요청 → 광고주 승인 → 프로젝트 APPROVED (같은 승인 두 번은 200)', async () => {
    const v2req = data<Version>(
      await api('member')
        .post(`/drafts/${draftId}/versions`, { instructions: '배경을 더 밝게' })
        .expect(201),
    );
    expect(v2req.version).toBe(2);
    expect(v2req.prompt).toContain('Previous direction: 나무 테이블 위.');
    const v2 = await waitDone(v2req.id);
    expect(v2.status).toBe('READY');
    // 검토 요청 전의 새 버전은 광고주의 묶음 조회에 섞이지 않는다 (팀에게는 보인다)
    expect(await draftVersionIds('client', draftId)).toEqual([v1.id]);
    expect(await draftVersionIds('member', draftId)).toEqual([v2.id, v1.id]);

    await api('member').post(`/draft-versions/${v2.id}/review`).expect(200);
    expect(await draftVersionIds('client', draftId)).toEqual([v2.id, v1.id]);
    await api('member').post(`/draft-versions/${v2.id}/approve`, {}).expect(403); // 제작자는 승인 불가
    const approved = data<Version>(
      await api('client')
        .post(`/draft-versions/${v2.id}/approve`, { note: '이 방향으로 진행해 주세요' })
        .expect(200),
    );
    expect(approved.reviewStatus).toBe('APPROVED');
    expect(approved.approval?.note).toBe('이 방향으로 진행해 주세요');
    expect(approved.draft.status).toBe('APPROVED');
    expect(await projectStatus()).toBe('APPROVED');

    // 같은 선택으로 다시 승인하면 200 (두 번 누름, 처음 승인 기록 그대로), 다른 이미지를 고르면 409
    const again = data<Version>(
      await api('client').post(`/draft-versions/${v2.id}/approve`, {}).expect(200),
    );
    expect(again.approval?.note).toBe('이 방향으로 진행해 주세요');
    await api('client').post(`/draft-versions/${v2.id}/approve`, { imageIndex: 0 }).expect(409);
    await api('member')
      .post(`/drafts/${draftId}/versions`, { instructions: '또 수정' })
      .expect(409); // 승인된 묶음
  });

  it('검토 요청 알림 메일이 메일 서버 오류로 실패해도 다시 시도해 한 통만 보낸다', async () => {
    const created = data<Version>(
      await api('member').post(`/projects/${pid}/drafts`, { title: '알림 재시도' }).expect(201),
    );
    const v = await waitDone(created.id);
    expect(v.status).toBe('READY');
    const reviewMails = () =>
      mails.filter(
        (m) =>
          m.to.startsWith('drf-client') &&
          m.subject === '[Scenarié] "캔들 촬영" 새 시안 검토 요청' &&
          m.text.includes('알림 재시도 1번째 시안이 올라왔어요'),
      );

    // 이 버전의 검토 요청 알림 첫 시도만 메일 서버 오류로 실패시킨다
    // beforeAll에서 만든 가짜 send를 그대로 받는다 (이미 가짜이면 spyOn은 그 가짜를 돌려준다). 끝나면 원래 동작으로 되돌린다
    const send = jest.spyOn(MailService.prototype, 'send');
    let failed = 0;
    send.mockImplementation((m: Mail) => {
      if (m.text.includes('알림 재시도 1번째') && failed === 0) {
        failed++;
        return Promise.reject(new Error('smtp unavailable'));
      }
      mails.push(m);
      return Promise.resolve();
    });
    try {
      await api('member').post(`/draft-versions/${v.id}/review`).expect(200);
      // 메일이 실패해도 검토 요청은 저장되고, 알림은 워커가 다시 시도해 보낸다
      await waitForReviewMail(() => reviewMails().length === 1, '다시 시도한 검토 요청 알림');
    } finally {
      send.mockImplementation((m: Mail) => {
        mails.push(m);
        return Promise.resolve();
      });
    }
    expect(failed).toBe(1);
    // 같은 검토 요청을 다시 보내면 200이지만 알림을 다시 만들지 않는다 (알림을 되살리려고 다시 요청할 필요가 없다)
    await api('member').post(`/draft-versions/${v.id}/review`).expect(200);
    // 끝난 알림은 대기열에서 지우고, 더 오는 메일이 없다
    for (let i = 0; i < 50; i++) {
      const left = await prisma.noticeOutbox.count({
        where: { payload: { path: '$.versionId', equals: v.id } },
      });
      if (left === 0) break;
      await sleep(50);
    }
    expect(
      await prisma.noticeOutbox.count({
        where: { payload: { path: '$.versionId', equals: v.id } },
      }),
    ).toBe(0);
    await sleep(300);
    expect(reviewMails()).toHaveLength(1);
  });

  it('AI 생성 실패 → FAILED, 재시도하면 다시 대기열로', async () => {
    const failed = data<Version>(
      await api('owner')
        .post(`/projects/${pid}/drafts`, { title: '실패 테스트', instructions: '[mock-reject]' })
        .expect(201),
    );
    const done = await waitDone(failed.id);
    expect(done.status).toBe('FAILED');
    expect(done.job?.errorCode).toBe('MOCK_REJECTED');
    await api('owner').post(`/draft-versions/${done.id}/review`).expect(409); // 실패한 버전은 검토 요청 불가

    const retried = data<Version>(
      await api('owner').post(`/draft-versions/${done.id}/retry`).expect(200),
    );
    expect(retried.status).toBe('QUEUED');
    await waitDone(done.id); // (같은 지시라 다시 실패하지만, 재시도 경로가 동작하는지 확인)
  });

  it('일시 오류는 자동으로 3번까지 시도한 뒤 FAILED가 된다', async () => {
    // [mock-fail] = 재시도 가능한 오류. 큐가 5초·10초 뒤 다시 시도하므로 약 15초 걸린다
    const req = data<Version>(
      await api('owner')
        .post(`/projects/${pid}/drafts`, { title: '일시 오류', instructions: '[mock-fail]' })
        .expect(201),
    );
    let v: Version;
    for (;;) {
      v = data<Version>(await api('owner').get(`/draft-versions/${req.id}`));
      if (v.status === 'FAILED') break;
      await sleep(500);
    }
    expect(v.job?.errorCode).toBe('MOCK_FAILURE');
    const job = await prisma.generationJob.findFirstOrThrow({
      where: { draftVersion: { publicId: req.id } },
      orderBy: { id: 'desc' },
    });
    expect(job.attempts).toBe(3);
  }, 40_000);

  it('imageCount를 null로 보내면 기본 장수로 만든다 (생성·수정 시안·예상 사용량)', async () => {
    const created = data<Version>(
      await api('owner')
        .post(`/projects/${pid}/drafts`, { title: '기본 장수', imageCount: null })
        .expect(201),
    );
    expect(created.imageCount).toBe(2);
    expect((await waitDone(created.id)).images).toHaveLength(2);

    // 수정 시안은 생략·null이면 원본 버전과 같은 장수
    const next = data<Version>(
      await api('owner')
        .post(`/drafts/${created.draft.id}/versions`, {
          instructions: '조금 더 밝게',
          imageCount: null,
        })
        .expect(201),
    );
    expect(next.imageCount).toBe(2);
    await waitDone(next.id);

    const est = data<{ imageCount: number }>(
      await api('owner').get(`/projects/${pid}/drafts/estimate`).expect(200),
    );
    expect(est.imageCount).toBe(2);
  });

  it('시안 이미지는 일반 파일 목록에 섞이지 않고 삭제할 수 없다', async () => {
    const files = data<{ kind: string }[]>(await api('owner').get(`/projects/${pid}/files`));
    expect(files.every((f) => f.kind !== 'DRAFT_IMAGE')).toBe(true);
    await api('owner').del(`/files/${v1.images[0].fileId}`).expect(403);
    const res = await request(http)
      .post(`/api/v1/projects/${pid}/files`)
      .set('Authorization', `Bearer ${t.owner}`)
      .field('kind', 'DRAFT_IMAGE')
      .attach('file', Buffer.from('89504e470d0a1a0a', 'hex'), 'a.png');
    expect(res.status).toBe(400); // 사용자가 DRAFT_IMAGE로 올릴 수 없음
  });

  it('의견은 쓴 사람만 지울 수 있고(남의 의견은 404), 보관된 프로젝트에서는 409', async () => {
    const version = await prisma.draftVersion.findUniqueOrThrow({ where: { publicId: v1.id } });
    const comment = async (who: keyof typeof t) =>
      (
        await prisma.draftComment.create({
          data: {
            publicId: publicId(),
            draftVersionId: version.id,
            authorId: users[who].id,
            body: `${who}의 의견`,
          },
        })
      ).publicId;
    const isDeleted = async (cid: string) =>
      (await prisma.draftComment.findUniqueOrThrow({ where: { publicId: cid } })).deletedAt !==
      null;

    const teamNote = await comment('member');
    const clientNote = await comment('client');
    // 남의 의견: 광고주가 팀 의견을, 담당자·OWNER가 광고주 의견을 지울 수 없다 (있는지도 알려주지 않음)
    expect(errorCode(await api('client').del(`/draft-comments/${teamNote}`).expect(404))).toBe(
      'NOT_FOUND',
    );
    await api('member').del(`/draft-comments/${clientNote}`).expect(404);
    await api('owner').del(`/draft-comments/${clientNote}`).expect(404);
    expect(await isDeleted(teamNote)).toBe(false);
    expect(await isDeleted(clientNote)).toBe(false);

    // 쓴 사람은 지울 수 있고, 지운 의견은 다시 지울 수 없다
    await api('client').del(`/draft-comments/${clientNote}`).expect(204);
    expect(await isDeleted(clientNote)).toBe(true);
    await api('client').del(`/draft-comments/${clientNote}`).expect(404);

    // 보관된 프로젝트의 의견은 정리된 기록으로 두고 지우지 않는다
    const archivedNote = await comment('client');
    await api('owner').post(`/projects/${pid}/archive`).expect(200);
    try {
      const res = await api('client').del(`/draft-comments/${archivedNote}`).expect(409);
      expect(errorCode(res)).toBe('PROJECT_ARCHIVED');
      expect(await isDeleted(archivedNote)).toBe(false);
    } finally {
      await api('owner').post(`/projects/${pid}/unarchive`).expect(200);
    }
    await api('client').del(`/draft-comments/${archivedNote}`).expect(204);
  });

  it('광고주로 참여한 프로젝트 목록(me/client-projects)에는 삭제된 프로젝트·워크스페이스가 나오지 않는다', async () => {
    const listed = async (who: keyof typeof t) =>
      data<{ id: string }[]>(await api(who).get('/me/client-projects').expect(200)).map(
        (p) => p.id,
      );
    /** 새 워크스페이스·프로젝트를 만들고 client를 광고주로 붙인다 */
    const clientProject = async (title: string) => {
      const ws = data<{ id: string }>(
        await api('owner').post('/workspaces', { name: title, businessType: 'STUDIO' }).expect(201),
      ).id;
      const p = data<{ id: string }>(
        await api('owner')
          .post(`/workspaces/${ws}/projects`, { title, clientName: '빛솔' })
          .expect(201),
      ).id;
      const row = await prisma.project.findUniqueOrThrow({ where: { publicId: p } });
      await prisma.projectMember.create({
        data: { projectId: row.id, userId: users.client.id, role: 'CLIENT' },
      });
      return { pid: p, projectId: row.id, workspaceId: row.workspaceId };
    };
    const gone = await clientProject('삭제될 프로젝트');
    const goneWs = await clientProject('삭제될 워크스페이스');

    // 기준: 광고주로 참여한 프로젝트는 모두 보이고, 팀원(담당자)에게는 광고주 프로젝트가 아니다
    expect((await listed('client')).sort()).toEqual([pid, gone.pid, goneWs.pid].sort());
    expect(await listed('member')).toEqual([]);

    await prisma.project.update({ where: { id: gone.projectId }, data: { deletedAt: new Date() } });
    await prisma.workspace.update({
      where: { id: goneWs.workspaceId },
      data: { deletedAt: new Date() },
    });
    expect(await listed('client')).toEqual([pid]);
  });
});
