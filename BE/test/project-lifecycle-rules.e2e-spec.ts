// 프로젝트 종료·승인 규칙 e2e 테스트.
//   1) 종료(CLOSED)된 프로젝트는 보관된 프로젝트처럼 읽기 전용 (409 PROJECT_CLOSED), 예상 사용량은 allowed: false + reason
//   2) 승인(APPROVED)으로의 수동 변경은 MANAGER 이상만, 납품 수정 요청을 건너뛰는 DELIVERED·CLOSED 전이 금지
//   3) MANAGER의 승인 취소 (+ 다른 버전의 검토 끝남 SUPERSEDED, 공유 링크 취소, 광고주 메일, 납품 회차와의 경합)
//   4) 팀 의견 기본값 INTERNAL, 광고주에게 지시(instructions) 숨김
//   5) 브리프 동시 편집 확인(baseVersion)
//   6) 키워드 중복 제거(대소문자·전각)
//   7) 두 번 누름 (같은 상태 변경, 같은 승인, 같은 검토 요청, 생성 취소)
//   8) 보관된 시안 묶음의 의견 409, 광고주에게 보관된 묶음의 버전은 검토 끝남
//   9) 보관·종료 409 메시지가 받는 사람에 맞춰짐
// 실제 앱·DB·Redis 작업 큐·워커로 실행하고, AI는 가짜 생성기(mock), 메일은 모아서 확인한다.
// 실행: npm run test:e2e   (MySQL·Redis 필요: npm run db:up)
import { getQueueToken } from '@nestjs/bullmq';
import { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { Prisma, PrismaClient } from '../src/generated/prisma/client';
import { prismaAdapter } from '../src/core/infra/prisma/prisma.service';
import { ThrottlerStorage, ThrottlerStorageService } from '@nestjs/throttler';
import { Queue } from 'bullmq';
import sharp from 'sharp';
import request, { Response } from 'supertest';
import type { App } from 'supertest/types';
import { Mail, MailService } from '../src/core/infra/mail/mail.service';
import { PrismaService } from '../src/core/infra/prisma/prisma.service';
import { DRAFT_REVIEW_NOTICE_QUEUE, GENERATION_QUEUE } from '../src/core/infra/queue/queues';
import { AuthService } from '../src/domains/auth/auth.service';
import { waitUntilBlocked } from './lock-wait';

process.env.AI_PROVIDER = 'mock';
process.env.AI_MOCK_DELAY_MS = '100';
process.env.AI_IMAGE_SIZE = '512x512';

const run = Date.now();
let seq = 0;
const publicId = () => `01PLR${String(run).slice(-12)}${String(++seq).padStart(9, '0')}`;
const mails: Mail[] = [];

interface Version {
  id: string;
  version: number;
  status: string;
  reviewStatus: string;
  instructions: string | null;
  approval: { imageIndex: number | null; note: string | null } | null;
  draft: { id: string; status: string };
}
interface ErrorBody {
  error: { code: string; message: string; details: unknown };
}

describe('프로젝트 종료·승인 규칙 (e2e)', () => {
  let app: NestExpressApplication;
  let http: App;
  let prisma: PrismaService;
  let other: PrismaClient;

  // owner(OWNER), member(담당자 MEMBER), client(광고주)
  type Who = 'owner' | 'member' | 'client';
  const t = {} as Record<Who, string>;
  const users = {} as Record<Who, { id: bigint; publicId: string }>;
  let wid = '';
  let workspaceId = 0n;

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
  });
  const data = <T>(res: Response) => (res.body as { data: T }).data;
  const err = (res: Response) => (res.body as ErrorBody).error;
  const status = (res: Response) => ({ status: res.status, code: err(res)?.code });

  /** member를 담당자로, client를 광고주로 둔 새 프로젝트 (브리프 저장까지) */
  const newProject = async (title: string) => {
    const pid = data<{ id: string }>(
      await api('owner')
        .post(`/workspaces/${wid}/projects`, {
          title,
          clientName: '빛솔',
          assigneeIds: [users.member.publicId],
        })
        .expect(201),
    ).id;
    const row = await prisma.project.findUniqueOrThrow({ where: { publicId: pid } });
    await prisma.projectMember.create({
      data: { projectId: row.id, userId: users.client.id, role: 'CLIENT' },
    });
    await api('member').put(`/projects/${pid}/brief`, { productName: '캔들' }).expect(200);
    return { pid, projectId: row.id };
  };

  /** 버전 상태가 끝(READY·FAILED)날 때까지 다시 조회한다 */
  async function waitDone(vid: string): Promise<Version> {
    for (let i = 0; i < 100; i++) {
      const v = data<Version>(await api('owner').get(`/draft-versions/${vid}`).expect(200));
      if (v.status === 'READY' || v.status === 'FAILED') return v;
      await new Promise((r) => setTimeout(r, 150));
    }
    throw new Error('시안 생성이 끝나지 않음');
  }

  /** 새 묶음 + READY 버전 (instructions 포함) */
  const readyDraft = async (pid: string, title: string) => {
    const created = data<Version>(
      await api('member')
        .post(`/projects/${pid}/drafts`, { title, instructions: '원가 줄이게 소품 빼기' })
        .expect(201),
    );
    const v = await waitDone(created.id);
    expect(v.status).toBe('READY');
    return v;
  };

  /** 같은 묶음에 READY 수정 시안 하나 더 */
  const readyVersion = async (did: string) => {
    const created = data<Version>(
      await api('member')
        .post(`/drafts/${did}/versions`, { instructions: '조금 더 밝게' })
        .expect(201),
    );
    const v = await waitDone(created.id);
    expect(v.status).toBe('READY');
    return v;
  };

  const versionRow = (vid: string) =>
    prisma.draftVersion.findUniqueOrThrow({ where: { publicId: vid }, include: { draft: true } });
  const projectStatus = async (projectId: bigint) =>
    (await prisma.project.findUniqueOrThrow({ where: { id: projectId } })).status;
  const activityCount = (projectId: bigint, action: string) =>
    prisma.activityLog.count({ where: { projectId, action } });

  /** 검토 알림 메일 큐의 지연 작업을 앞당기며 조건을 기다린다 (drafts.e2e-spec.ts와 같은 방식) */
  const waitForMail = async (check: () => boolean, what: string) => {
    const queue = app.get<Queue>(getQueueToken(DRAFT_REVIEW_NOTICE_QUEUE));
    for (let i = 0; i < 150; i++) {
      for (const job of await queue.getDelayed()) await job.promote();
      if (check()) return;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error(`기다린 메일이 오지 않음: ${what}`);
  };

  /** 다른 DB 연결로 잠금을 쥔 채 API 요청을 보내고, 요청이 그 잠금을 기다리는 것을 확인한 뒤 커밋한다 */
  async function whileAnotherRequestHolds<T>(
    hold: (tx: Prisma.TransactionClient) => Promise<unknown>,
    send: () => Promise<T>,
  ): Promise<T> {
    const { pending } = await other.$transaction(
      async (tx) => {
        await hold(tx);
        const pending = send();
        await waitUntilBlocked(tx, pending);
        return { pending };
      },
      { timeout: 10_000 },
    );
    return pending;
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
    other = new PrismaClient({ adapter: prismaAdapter() });
    await other.$connect();
    jest.spyOn(MailService.prototype, 'send').mockImplementation((m: Mail) => {
      mails.push(m);
      return Promise.resolve();
    });
    const auth = app.get(AuthService);
    for (const who of ['owner', 'member', 'client'] as Who[]) {
      const u = await prisma.user.create({
        data: {
          publicId: publicId(),
          email: `plr-${who}.${run}@example.com`,
          name: who,
          emailVerifiedAt: new Date(),
        },
      });
      users[who] = u;
      t[who] = (await auth.startSession(u, {})).accessToken;
    }
    wid = data<{ id: string }>(
      await api('owner').post('/workspaces', { name: 'plr', businessType: 'STUDIO' }).expect(201),
    ).id;
    const ws = await prisma.workspace.findUniqueOrThrow({ where: { publicId: wid } });
    workspaceId = ws.id;
    await prisma.workspaceMember.create({
      data: { workspaceId: ws.id, userId: users.member.id, role: 'MEMBER' },
    });
  });

  // AI 생성 요청은 IP당 분당 10회로 제한된다. 이 파일은 시안을 많이 만들므로 테스트마다 기록을 비운다 (account-withdraw.e2e-spec.ts와 같은 방식)
  beforeEach(() => app.get<ThrottlerStorageService>(ThrottlerStorage).onApplicationShutdown());

  afterAll(async () => {
    jest.restoreAllMocks();
    await other?.$disconnect();
    await app?.close();
  });

  // ---------- 1. 종료된 프로젝트는 읽기 전용 ----------

  describe('종료(CLOSED)된 프로젝트', () => {
    it('종료 전에 보낸 광고주 초대도 종료 뒤에는 수락할 수 없다 (409 PROJECT_CLOSED, 참여자로 들어가지 않음)', async () => {
      const { pid, projectId } = await newProject('종료 뒤 초대 수락');
      const email = `plr-late.${run}@example.com`;
      const inv = data<{ id: string }>(
        await api('member').post(`/projects/${pid}/clients/invitations`, { email }).expect(201),
      );
      await prisma.project.update({ where: { id: projectId }, data: { status: 'CLOSED' } });
      const late = await prisma.user.create({
        data: { publicId: publicId(), email, name: 'late', emailVerifiedAt: new Date() },
      });
      const token = (await app.get(AuthService).startSession(late, {})).accessToken;
      const res = await request(http)
        .post(`/api/v1/me/invitations/${inv.id}/accept`)
        .set('Authorization', `Bearer ${token}`)
        .expect(409);
      expect(err(res).code).toBe('PROJECT_CLOSED');
      expect(await prisma.projectMember.count({ where: { projectId, userId: late.id } })).toBe(0);
    });

    it('보관과 같은 쓰기가 409 PROJECT_CLOSED이고, 읽기·접근을 줄이는 동작은 된다', async () => {
      const { pid, projectId } = await newProject('종료 잠금');
      const v = await readyDraft(pid, '종료 전 시안');
      await api('member').post(`/draft-versions/${v.id}/review`).expect(200);
      await prisma.project.update({ where: { id: projectId }, data: { status: 'CLOSED' } });
      const photo = await sharp({
        create: { width: 8, height: 8, channels: 3, background: '#abc' },
      })
        .png()
        .toBuffer();

      const writes: [string, () => PromiseLike<Response>][] = [
        ['프로젝트 수정', () => api('member').patch(`/projects/${pid}`, { title: '새 제목' })],
        ['브리프 저장', () => api('member').put(`/projects/${pid}/brief`, { productName: 'x' })],
        ['브리프 복원', () => api('member').post(`/projects/${pid}/brief/versions/1/restore`)],
        ['브리프 확인', () => api('client').post(`/projects/${pid}/brief/versions/1/confirm`)],
        ['AI 시안 생성', () => api('member').post(`/projects/${pid}/drafts`, { title: '새 시안' })],
        [
          '수정 시안',
          () => api('member').post(`/drafts/${v.draft.id}/versions`, { instructions: 'x' }),
        ],
        ['묶음 보관', () => api('member').post(`/drafts/${v.draft.id}/archive`)],
        [
          '수정 요청',
          () => api('client').post(`/draft-versions/${v.id}/request-changes`, { note: 'x' }),
        ],
        ['승인', () => api('client').post(`/draft-versions/${v.id}/approve`, {})],
        ['의견', () => api('client').post(`/draft-versions/${v.id}/comments`, { body: '의견' })],
        [
          '파일 업로드',
          () =>
            request(http)
              .post(`/api/v1/projects/${pid}/files`)
              .set('Authorization', `Bearer ${t.member}`)
              .field('kind', 'PRODUCT_PHOTO')
              .attach('file', photo, 'a.png'),
        ],
        [
          '광고주 초대',
          () =>
            api('member').post(`/projects/${pid}/clients/invitations`, {
              email: `plr-new.${run}@example.com`,
            }),
        ],
        [
          '담당자 배정',
          () => api('owner').post(`/projects/${pid}/assignees`, { userId: users.owner.publicId }),
        ],
        [
          '납품 회차 생성',
          () => api('member').post(`/projects/${pid}/deliveries`, { title: '추가' }),
        ],
        [
          '견적서 저장',
          () =>
            api('owner').put(`/projects/${pid}/quote`, {
              title: '견적',
              items: [],
              vatIncluded: true,
            }),
        ],
      ];
      for (const [what, send] of writes) {
        const res = await send();
        expect({ what, ...status(res) }).toEqual({ what, status: 409, code: 'PROJECT_CLOSED' });
      }
      // 아무것도 바뀌지 않았다
      expect(await prisma.brief.count({ where: { projectId } })).toBe(1);
      expect(await prisma.draft.count({ where: { projectId } })).toBe(1);
      expect((await versionRow(v.id)).reviewStatus).toBe('IN_REVIEW');

      // 읽기는 그대로, 같은 상태(CLOSED)를 다시 보내면 200 (버튼 두 번 누름)
      await api('client').get(`/projects/${pid}`).expect(200);
      await api('client').get(`/projects/${pid}/brief`).expect(200);
      await api('client').get(`/projects/${pid}/drafts`).expect(200);
      await api('owner').post(`/projects/${pid}/status`, { status: 'CLOSED' }).expect(200);
      // 예상 사용량은 오류 대신 allowed: false + reason
      const est = data<{ allowed: boolean; reason: string | null }>(
        await api('member').get(`/projects/${pid}/drafts/estimate`).expect(200),
      );
      expect(est).toMatchObject({ allowed: false, reason: 'PROJECT_CLOSED' });
      // 접근을 줄이는 동작(광고주 제외)은 된다
      await api('member').del(`/projects/${pid}/clients/${users.client.publicId}`).expect(204);
    });

    it('409 문구는 받는 사람에 맞춘다 (광고주·MEMBER·MANAGER, 보관·종료)', async () => {
      const { pid, projectId } = await newProject('문구');
      const v = await readyDraft(pid, '문구 시안');
      await api('member').post(`/draft-versions/${v.id}/review`).expect(200);

      await api('owner').post(`/projects/${pid}/archive`).expect(200);
      const clientArchived = err(
        await api('client').post(`/draft-versions/${v.id}/approve`, {}).expect(409),
      );
      expect(clientArchived).toMatchObject({
        code: 'PROJECT_ARCHIVED',
        message: '보관된 프로젝트라 변경할 수 없어요.',
      });
      const memberArchived = err(
        await api('member').put(`/projects/${pid}/brief`, { productName: 'x' }).expect(409),
      );
      expect(memberArchived.code).toBe('PROJECT_ARCHIVED');
      expect(memberArchived.message).toContain('관리자에게 요청');
      const ownerArchived = err(
        await api('owner').put(`/projects/${pid}/brief`, { productName: 'x' }).expect(409),
      );
      expect(ownerArchived.message).toBe('보관한 프로젝트예요. 보관을 푼 뒤 다시 해 주세요.');
      // 예상 사용량: 보관이면 PROJECT_ARCHIVED
      expect(
        data<{ allowed: boolean; reason: string }>(
          await api('owner').get(`/projects/${pid}/drafts/estimate`).expect(200),
        ),
      ).toMatchObject({ allowed: false, reason: 'PROJECT_ARCHIVED' });
      await api('owner').post(`/projects/${pid}/unarchive`).expect(200);
      expect(
        data<{ allowed: boolean; reason: string | null }>(
          await api('owner').get(`/projects/${pid}/drafts/estimate`).expect(200),
        ),
      ).toMatchObject({ allowed: true, reason: null });

      await prisma.project.update({ where: { id: projectId }, data: { status: 'CLOSED' } });
      expect(
        err(await api('client').post(`/projects/${pid}/brief/versions/1/confirm`).expect(409)),
      ).toMatchObject({
        code: 'PROJECT_CLOSED',
        message: '종료된 프로젝트라 변경할 수 없어요.',
      });
      const ownerClosed = err(
        await api('owner').patch(`/projects/${pid}`, { title: 'x' }).expect(409),
      );
      expect(ownerClosed.code).toBe('PROJECT_CLOSED');
      expect(ownerClosed.message).not.toContain('보관');
    });

    it('브리프 저장이 프로젝트 행을 기다리는 사이 종료가 먼저 커밋되면, 잠근 뒤 다시 확인해 409로 거절한다', async () => {
      const { pid, projectId } = await newProject('종료 경합');
      const res = await whileAnotherRequestHolds(
        (tx) => tx.project.update({ where: { id: projectId }, data: { status: 'CLOSED' } }),
        () =>
          api('member')
            .put(`/projects/${pid}/brief`, { productName: '늦은 저장' })
            .then((r) => r),
      );
      expect(status(res)).toEqual({ status: 409, code: 'PROJECT_CLOSED' });
      expect(await prisma.brief.count({ where: { projectId } })).toBe(1);
    });
  });

  // ---------- 2. 상태 변경 규칙 ----------

  describe('상태 변경 규칙', () => {
    it('APPROVED로의 수동 변경은 MANAGER 이상만 (MEMBER는 403, nextStatuses에서도 빠진다)', async () => {
      const { pid, projectId } = await newProject('수동 승인');
      await prisma.project.update({ where: { id: projectId }, data: { status: 'REVIEW' } });
      const next = async (who: Who) =>
        data<{ nextStatuses: string[] }>(await api(who).get(`/projects/${pid}`).expect(200))
          .nextStatuses;
      expect(await next('member')).toEqual(['DRAFTING']);
      expect(await next('owner')).toEqual(['APPROVED', 'DRAFTING']);

      const denied = await api('member')
        .post(`/projects/${pid}/status`, { status: 'APPROVED' })
        .expect(403);
      expect(err(denied).code).toBe('FORBIDDEN');
      expect(await projectStatus(projectId)).toBe('REVIEW');
      // 다른 수동 전이는 MEMBER도 된다
      await api('member').post(`/projects/${pid}/status`, { status: 'DRAFTING' }).expect(200);
      await api('member').post(`/projects/${pid}/status`, { status: 'REVIEW' }).expect(200);
      await api('owner').post(`/projects/${pid}/status`, { status: 'APPROVED' }).expect(200);
      expect(await projectStatus(projectId)).toBe('APPROVED');
    });

    it('같은 상태를 다시 보내면 200이고 활동 기록을 남기지 않는다', async () => {
      const { pid, projectId } = await newProject('두 번 누름');
      await api('member').post(`/projects/${pid}/status`, { status: 'BRIEFING' }).expect(200);
      const before = await activityCount(projectId, 'project.status_changed');
      const res = await api('member')
        .post(`/projects/${pid}/status`, { status: 'BRIEFING' })
        .expect(200);
      expect(data<{ status: string }>(res).status).toBe('BRIEFING');
      expect(await activityCount(projectId, 'project.status_changed')).toBe(before);
    });

    it('마지막 납품 회차가 수정 요청 상태면 DELIVERED·CLOSED로 넘기지 않는다', async () => {
      const { pid, projectId } = await newProject('수정 요청 건너뛰기');
      await prisma.project.update({ where: { id: projectId }, data: { status: 'PRODUCTION' } });
      await prisma.delivery.create({
        data: {
          publicId: publicId(),
          projectId,
          round: 1,
          title: '1차',
          status: 'REVISION_REQUESTED',
          createdById: users.member.id,
        },
      });
      const next = async () =>
        data<{ nextStatuses: string[] }>(await api('owner').get(`/projects/${pid}`).expect(200))
          .nextStatuses;
      expect(await next()).toEqual([]);
      const res = await api('owner')
        .post(`/projects/${pid}/status`, { status: 'DELIVERED' })
        .expect(409);
      expect(err(res).code).toBe('INVALID_DELIVERY_STATE');
      expect(err(res).message).toContain('1회차');
      // 수동으로 DELIVERED가 된 경우에도 CLOSED로 넘기지 않는다
      await prisma.project.update({ where: { id: projectId }, data: { status: 'DELIVERED' } });
      expect(await next()).toEqual([]);
      expect(
        err(await api('owner').post(`/projects/${pid}/status`, { status: 'CLOSED' }).expect(409))
          .code,
      ).toBe('INVALID_DELIVERY_STATE');
      // 수정 회차를 만들기만 해서는(준비 중) 풀리지 않는다
      const revision = await prisma.delivery.create({
        data: {
          publicId: publicId(),
          projectId,
          round: 2,
          title: '2차',
          status: 'PREPARING',
          createdById: users.member.id,
        },
      });
      await prisma.project.update({ where: { id: projectId }, data: { status: 'PRODUCTION' } });
      expect(await next()).toEqual([]);
      await api('owner').post(`/projects/${pid}/status`, { status: 'DELIVERED' }).expect(409);
      await prisma.project.update({ where: { id: projectId }, data: { status: 'DELIVERED' } });
      // 수정 회차를 납품하면(마지막 회차가 바뀜) 풀린다
      await prisma.delivery.update({ where: { id: revision.id }, data: { status: 'ACCEPTED' } });
      expect(await next()).toEqual(['CLOSED']);
      await api('owner').post(`/projects/${pid}/status`, { status: 'CLOSED' }).expect(200);
    });
  });

  // ---------- 3·7·8. 승인·승인 취소·검토 끝남 ----------

  describe('승인과 승인 취소', () => {
    it('승인하면 같은 묶음의 검토 중 버전은 SUPERSEDED, MANAGER가 취소하면 모두 다시 검토 중이 된다', async () => {
      const { pid, projectId } = await newProject('승인 취소');
      const v1 = await readyDraft(pid, '자연광');
      const v2 = await readyVersion(v1.draft.id);
      await api('member').post(`/draft-versions/${v1.id}/review`).expect(200);
      await api('member').post(`/draft-versions/${v2.id}/review`).expect(200);
      // 검토 요청 두 번 누름: 200, 활동 기록·알림은 한 번만
      await api('member').post(`/draft-versions/${v2.id}/review`).expect(200);
      expect(
        await prisma.activityLog.count({
          where: {
            action: 'draft_version.review_requested',
            targetId: (await versionRow(v2.id)).id,
          },
        }),
      ).toBe(1);
      expect(
        (await prisma.noticeOutbox.count({
          where: { payload: { path: '$.versionId', equals: v2.id } },
        })) +
          mails.filter(
            (m) =>
              m.to.startsWith('plr-client') && m.text.includes('자연광 2번째 시안이 올라왔어요'),
          ).length,
      ).toBeLessThanOrEqual(1);

      const approved = data<Version>(
        await api('client')
          .post(`/draft-versions/${v2.id}/approve`, { note: '이걸로' })
          .expect(200),
      );
      expect(approved.reviewStatus).toBe('APPROVED');
      expect(await projectStatus(projectId)).toBe('APPROVED');
      // v1은 검토 끝남. 광고주 화면에도 그렇게 보이고, 승인·수정 요청은 이유와 함께 409
      const clientV1 = data<Version>(
        await api('client').get(`/draft-versions/${v1.id}`).expect(200),
      );
      expect(clientV1.reviewStatus).toBe('SUPERSEDED');
      for (const send of [
        () => api('client').post(`/draft-versions/${v1.id}/approve`, {}),
        () => api('client').post(`/draft-versions/${v1.id}/request-changes`, { note: 'x' }),
      ]) {
        const res = await send();
        expect(status(res)).toEqual({ status: 409, code: 'INVALID_DRAFT_STATE' });
        expect(err(res).message).toContain('다른 버전이 승인돼');
      }
      // 같은 승인을 다시 보내면 200 (승인 기록·활동 기록 그대로), 다른 이미지로 보내면 409
      await api('client').post(`/draft-versions/${v2.id}/approve`, { note: '다시' }).expect(200);
      expect(await activityCount(projectId, 'draft_version.approved')).toBe(1);
      expect(
        (await prisma.approval.findFirstOrThrow({ where: { draftVersion: { publicId: v2.id } } }))
          .note,
      ).toBe('이걸로');
      const other = await api('client')
        .post(`/draft-versions/${v2.id}/approve`, { imageIndex: 1 })
        .expect(409);
      expect(err(other).message).toContain('이미 승인한 시안이에요');

      // 승인된 버전의 공유 링크
      await api('owner').post(`/draft-versions/${v2.id}/share-links`, {}).expect(201);

      // MEMBER·광고주는 승인을 취소할 수 없다
      expect(status(await api('member').post(`/draft-versions/${v2.id}/unapprove`, {}))).toEqual({
        status: 403,
        code: 'FORBIDDEN',
      });
      expect(status(await api('client').post(`/draft-versions/${v2.id}/unapprove`, {}))).toEqual({
        status: 403,
        code: 'FORBIDDEN',
      });

      const revoked = data<Version>(
        await api('owner')
          .post(`/draft-versions/${v2.id}/unapprove`, { note: '광고주 요청으로 다시 검토' })
          .expect(200),
      );
      expect(revoked).toMatchObject({
        reviewStatus: 'IN_REVIEW',
        approval: null,
        draft: { status: 'OPEN' },
      });
      expect((await versionRow(v1.id)).reviewStatus).toBe('IN_REVIEW');
      expect(await projectStatus(projectId)).toBe('REVIEW');
      expect(await prisma.approval.count({ where: { draftVersion: { publicId: v2.id } } })).toBe(0);
      // 공유 링크도 취소된다
      const links = data<{ active: boolean; revokedReason: string | null }[]>(
        await api('owner').get(`/projects/${pid}/share-links`).expect(200),
      );
      expect(links).toEqual([
        expect.objectContaining({ active: false, revokedReason: 'DRAFT_APPROVAL_REVOKED' }),
      ]);
      // 광고주도 활동 기록으로 보고, 메일을 받는다
      const clientLogs = data<{ action: string; payload: Record<string, unknown> }[]>(
        await api('client').get(`/projects/${pid}/activities`).expect(200),
      );
      const log = clientLogs.find((a) => a.action === 'draft_version.approval_revoked');
      expect(log?.payload).toMatchObject({
        version: 2,
        note: '광고주 요청으로 다시 검토',
        approval: {
          approvedBy: { userId: users.client.publicId },
          note: '이걸로',
          imageIndex: null,
        },
      });
      await waitForMail(
        () =>
          mails.some(
            (m) => m.to.startsWith('plr-client') && m.subject.includes('시안 승인이 취소됐어요'),
          ),
        '승인 취소 알림',
      );
      // 두 번째 취소는 409 (기록·메일을 다시 만들지 않음)
      expect(status(await api('owner').post(`/draft-versions/${v2.id}/unapprove`))).toEqual({
        status: 409,
        code: 'INVALID_DRAFT_STATE',
      });
      expect(await activityCount(projectId, 'draft_version.approval_revoked')).toBe(1);

      // 이제 v1을 승인할 수 있고, v2가 검토 끝남이 된다
      await api('client').post(`/draft-versions/${v1.id}/approve`, {}).expect(200);
      expect((await versionRow(v2.id)).reviewStatus).toBe('SUPERSEDED');
      expect(await projectStatus(projectId)).toBe('APPROVED');
    });

    it('납품 회차가 있으면 승인을 취소할 수 없다', async () => {
      const { pid, projectId } = await newProject('납품 후 취소');
      const v = await readyDraft(pid, '납품 기준');
      await api('member').post(`/draft-versions/${v.id}/review`).expect(200);
      await api('client').post(`/draft-versions/${v.id}/approve`, {}).expect(200);
      await api('member').post(`/projects/${pid}/deliveries`, { title: '1차' }).expect(201);
      const res = await api('owner').post(`/draft-versions/${v.id}/unapprove`).expect(409);
      expect(err(res)).toMatchObject({ code: 'INVALID_DRAFT_STATE' });
      expect(err(res).message).toContain('납품 회차');
      expect((await versionRow(v.id)).reviewStatus).toBe('APPROVED');
      expect(await projectStatus(projectId)).toBe('PRODUCTION');
    });

    it('승인 취소와 납품 회차 생성이 동시에 오면 둘 중 하나만 된다', async () => {
      const { pid, projectId } = await newProject('취소·회차 경합');
      const v = await readyDraft(pid, '경합');
      await api('member').post(`/draft-versions/${v.id}/review`).expect(200);
      await api('client').post(`/draft-versions/${v.id}/approve`, {}).expect(200);
      // 프로젝트 행을 잡아 두 요청이 모두 그 잠금에서 기다리게 한 뒤 놓는다
      const [unapprove, create] = await other.$transaction(
        async (tx) => {
          await tx.$queryRaw`SELECT id FROM projects WHERE id = ${projectId} FOR UPDATE`;
          const a = api('owner')
            .post(`/draft-versions/${v.id}/unapprove`)
            .then((r) => r);
          const b = api('member')
            .post(`/projects/${pid}/deliveries`, { title: '1차' })
            .then((r) => r);
          // 두 요청이 모두 이 잠금을 기다리게 된 뒤에 놓는다
          await waitUntilBlocked(tx, [a, b], { count: 2 });
          return [a, b] as const;
        },
        { timeout: 10_000 },
      );
      const [ra, rb] = await Promise.all([unapprove, create]);
      const ok = [ra.status === 200, rb.status === 201];
      expect(ok.filter(Boolean)).toHaveLength(1);
      if (ra.status === 200) {
        expect(status(rb)).toEqual({ status: 409, code: 'INVALID_DELIVERY_STATE' });
        expect(await prisma.delivery.count({ where: { projectId } })).toBe(0);
        expect(await projectStatus(projectId)).toBe('REVIEW');
      } else {
        expect(status(ra)).toEqual({ status: 409, code: 'INVALID_DRAFT_STATE' });
        expect((await versionRow(v.id)).reviewStatus).toBe('APPROVED');
        expect(await projectStatus(projectId)).toBe('PRODUCTION');
      }
    });

    it('광고주 제외가 먼저 커밋되면, 그 사이 들어온 승인·수정 요청은 참여자 행을 다시 확인해 404로 끝나고 아무것도 남기지 않는다', async () => {
      const { pid, projectId } = await newProject('제외와 승인');
      const v1 = await readyDraft(pid, '제외 경합');
      const v2 = await readyVersion(v1.draft.id);
      await api('member').post(`/draft-versions/${v1.id}/review`).expect(200);
      await api('member').post(`/draft-versions/${v2.id}/review`).expect(200);
      // 광고주 제외(project.service.ts removeProjectMember)와 같은 순서로 잠근다: 워크스페이스 행(공유) → 참여자 행 삭제(배타)
      const removeClient = async (tx: Prisma.TransactionClient) => {
        await tx.$queryRaw`SELECT id FROM workspaces WHERE id = ${workspaceId} FOR SHARE`;
        await tx.projectMember.deleteMany({
          where: { projectId, userId: users.client.id, role: 'CLIENT' },
        });
      };
      const restoreClient = () =>
        prisma.projectMember.create({
          data: { projectId, userId: users.client.id, role: 'CLIENT' },
        });

      const approve = await whileAnotherRequestHolds(removeClient, () =>
        api('client')
          .post(`/draft-versions/${v1.id}/approve`, {})
          .then((r) => r),
      );
      expect(status(approve)).toEqual({ status: 404, code: 'NOT_FOUND' });
      expect((await versionRow(v1.id)).reviewStatus).toBe('IN_REVIEW');
      expect((await versionRow(v1.id)).draft.status).toBe('OPEN');
      expect(
        await prisma.approval.count({ where: { draftVersion: { draft: { projectId } } } }),
      ).toBe(0);
      expect(await activityCount(projectId, 'draft_version.approved')).toBe(0);

      await restoreClient();
      const changes = await whileAnotherRequestHolds(removeClient, () =>
        api('client')
          .post(`/draft-versions/${v2.id}/request-changes`, { note: '늦은 요청' })
          .then((r) => r),
      );
      expect(status(changes)).toEqual({ status: 404, code: 'NOT_FOUND' });
      expect((await versionRow(v2.id)).reviewStatus).toBe('IN_REVIEW');
      expect(
        await prisma.draftComment.count({ where: { draftVersion: { publicId: v2.id } } }),
      ).toBe(0);
      expect(await activityCount(projectId, 'draft_version.changes_requested')).toBe(0);
    });

    it('승인 취소와 다른 버전의 승인·검토 요청이 동시에 와도 서버 오류 없이 한 가지 결과로 끝난다', async () => {
      const { pid } = await newProject('취소·승인 경합');
      const v1 = await readyDraft(pid, '경합 묶음');
      const v2 = await readyVersion(v1.draft.id);
      const v3 = await readyVersion(v1.draft.id);
      await api('member').post(`/draft-versions/${v1.id}/review`).expect(200);
      await api('member').post(`/draft-versions/${v2.id}/review`).expect(200);
      for (let round = 0; round < 3; round++) {
        // 지금 승인된 버전(없으면 v1을 승인)과 SUPERSEDED인 다른 버전
        let approvedId = (
          await prisma.draftVersion.findFirst({
            where: { draft: { publicId: v1.draft.id }, reviewStatus: 'APPROVED' },
          })
        )?.publicId;
        if (!approvedId) {
          await api('client').post(`/draft-versions/${v1.id}/approve`, {}).expect(200);
          approvedId = v1.id;
        }
        const otherId = approvedId === v1.id ? v2.id : v1.id;
        const results = await Promise.all([
          api('owner').post(`/draft-versions/${approvedId}/unapprove`),
          api('client').post(`/draft-versions/${otherId}/approve`, {}),
          api('member').post(`/draft-versions/${v3.id}/review`),
        ]);
        for (const r of results) expect([200, 409]).toContain(r.status);
        // 묶음에는 승인된 버전이 많아야 하나이고, 묶음 상태·승인 기록과 맞는다
        const versions = await prisma.draftVersion.findMany({
          where: { draft: { publicId: v1.draft.id } },
          include: { draft: true, approval: true },
        });
        const approvedRows = versions.filter((v) => v.reviewStatus === 'APPROVED');
        expect(approvedRows.length).toBeLessThanOrEqual(1);
        expect(versions[0].draft.status).toBe(approvedRows.length ? 'APPROVED' : 'OPEN');
        expect(versions.filter((v) => v.approval).map((v) => v.id)).toEqual(
          approvedRows.map((v) => v.id),
        );
        // 승인된 묶음에는 검토 중 버전이 남지 않는다
        if (approvedRows.length) {
          expect(versions.filter((v) => v.reviewStatus === 'IN_REVIEW')).toEqual([]);
        }
      }
    });
  });

  // ---------- 4·8. 의견·지시 공개 범위, 보관된 묶음 ----------

  describe('의견과 보관된 묶음', () => {
    it('팀 의견은 광고주도 보고, 광고주에게는 지시(instructions)가 null', async () => {
      const { pid } = await newProject('의견 기본값');
      const v = await readyDraft(pid, '의견');
      await api('member').post(`/draft-versions/${v.id}/review`).expect(200);
      await api('member')
        .post(`/draft-versions/${v.id}/comments`, { body: '확인 부탁드립니다' })
        .expect(201);
      const clientComments = data<{ body: string }[]>(
        await api('client').get(`/draft-versions/${v.id}/comments`).expect(200),
      );
      expect(clientComments.map((c) => c.body)).toEqual(['확인 부탁드립니다']);

      expect(
        data<Version>(await api('client').get(`/draft-versions/${v.id}`).expect(200)).instructions,
      ).toBeNull();
      expect(
        data<Version>(await api('member').get(`/draft-versions/${v.id}`).expect(200)).instructions,
      ).toBe('원가 줄이게 소품 빼기');
    });

    it('보관된 묶음: 검토 중이던 버전은 SUPERSEDED, 의견 작성·삭제는 409', async () => {
      const { pid } = await newProject('묶음 보관');
      const v = await readyDraft(pid, '버릴 방향');
      await api('member').post(`/draft-versions/${v.id}/review`).expect(200);
      const note = data<{ id: string }>(
        await api('client').post(`/draft-versions/${v.id}/comments`, { body: '음' }).expect(201),
      );
      await api('member').post(`/drafts/${v.draft.id}/archive`).expect(200);

      const seen = data<Version>(await api('client').get(`/draft-versions/${v.id}`).expect(200));
      expect(seen.reviewStatus).toBe('SUPERSEDED');
      const approve = await api('client').post(`/draft-versions/${v.id}/approve`, {}).expect(409);
      expect(err(approve).message).toContain('보관된 시안 묶음');
      for (const res of [
        await api('client').post(`/draft-versions/${v.id}/comments`, { body: '더' }),
        await api('member').post(`/draft-versions/${v.id}/comments`, { body: '팀' }),
        await api('client').del(`/draft-comments/${note.id}`),
      ]) {
        expect(status(res)).toEqual({ status: 409, code: 'INVALID_DRAFT_STATE' });
      }
    });
  });

  // ---------- 7. 생성 취소 두 번 ----------

  it('생성 취소를 두 번(동시에도) 보내면 둘 다 200이고 취소 기록·사용량 반환은 한 번만 남는다', async () => {
    const { pid } = await newProject('취소 두 번');
    // 시작하기 전에만 취소할 수 있어, 워커가 가져가지 않게 큐를 멈춘다
    const queue = app.get<Queue>(getQueueToken(GENERATION_QUEUE));
    await queue.pause();
    const created = data<Version>(
      await api('member').post(`/projects/${pid}/drafts`, { title: '취소' }).expect(201),
    );
    const [a, b] = await Promise.all([
      api('member').post(`/draft-versions/${created.id}/cancel`),
      api('member').post(`/draft-versions/${created.id}/cancel`),
    ]);
    expect([a.status, b.status]).toEqual([200, 200]);
    const again = await api('member').post(`/draft-versions/${created.id}/cancel`).expect(200);
    expect(data<Version>(again).status).toBe('CANCELLED');
    const row = await versionRow(created.id);
    expect(
      await prisma.activityLog.count({
        where: { action: 'draft_version.cancelled', targetId: row.id },
      }),
    ).toBe(1);
    expect(
      await prisma.usageEntry.count({
        where: { type: 'RELEASE', generationJob: { draftVersionId: row.id } },
      }),
    ).toBe(1);
    await queue.resume();
  });

  // ---------- 5·6. 브리프 동시 편집·키워드 ----------

  describe('브리프', () => {
    it('baseVersion이 최신이 아니면 409 BRIEF_NOT_LATEST이고 저장하지 않는다 (생략하면 확인하지 않음)', async () => {
      const pid = data<{ id: string }>(
        await api('owner')
          .post(`/workspaces/${wid}/projects`, { title: '동시 편집', clientName: '빛솔' })
          .expect(201),
      ).id;
      const save = (baseVersion: number | null | undefined, name: string) =>
        api('owner').put(`/projects/${pid}/brief`, { productName: name, baseVersion });
      // 브리프가 없을 때 시작한 편집은 null
      expect(data<{ version: number }>(await save(null, 'v1').expect(200)).version).toBe(1);
      expect(err(await save(null, 'x').expect(409))).toMatchObject({
        code: 'BRIEF_NOT_LATEST',
        details: [{ latestVersion: 1 }],
      });
      await save(1, 'v2').expect(200);
      const stale = await save(1, '늦은 저장').expect(409);
      expect(err(stale)).toMatchObject({
        code: 'BRIEF_NOT_LATEST',
        details: [{ latestVersion: 2 }],
      });
      expect(err(stale).message).toContain('최신 버전 2');
      await save(undefined, 'v3').expect(200);
      // 복원도 같다 (본문을 생략하면 확인하지 않음)
      expect(
        err(
          await api('owner')
            .post(`/projects/${pid}/brief/versions/1/restore`, { baseVersion: 2 })
            .expect(409),
        ).code,
      ).toBe('BRIEF_NOT_LATEST');
      await api('owner')
        .post(`/projects/${pid}/brief/versions/1/restore`, { baseVersion: 3 })
        .expect(200);
      await api('owner').post(`/projects/${pid}/brief/versions/1/restore`).expect(200);
      const versions = await prisma.brief.findMany({
        where: { project: { publicId: pid } },
        orderBy: { version: 'asc' },
      });
      expect(versions.map((b) => b.productName)).toEqual(['v1', 'v2', 'v3', 'v1', 'v1']);

      // 같은 버전을 보고 동시에 저장하면 하나만 저장된다
      const results = await Promise.all([save(5, '동시 A'), save(5, '동시 B')]);
      expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
      expect(await prisma.brief.count({ where: { project: { publicId: pid } } })).toBe(6);
    });

    it('키워드는 대소문자·전각만 다르면 하나로 합치고 처음 표기를 남긴다', async () => {
      const pid = data<{ id: string }>(
        await api('owner')
          .post(`/workspaces/${wid}/projects`, { title: '키워드', clientName: '빛솔' })
          .expect(201),
      ).id;
      const saved = data<{ color: string[] }>(
        await api('owner')
          .put(`/projects/${pid}/brief`, {
            productName: 'x',
            color: ['Beige', 'beige', 'ＢＥＩＧＥ', '우드톤'],
          })
          .expect(200),
      );
      expect(saved.color).toEqual(['Beige', '우드톤']);
    });
  });
});
