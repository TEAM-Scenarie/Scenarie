// 프로젝트·브리프 묶음 e2e 테스트: 보관 해제·보관 중 쓰기 잠금, 브리프 버전 비교·복원, 광고주의 브리프 확인,
// 프로젝트 목록의 납기·담당자 필터.
// 실제 앱·DB로 실행하고, 메일 발송만 가짜로 바꾼다.
// 실행: npm run test:e2e   (MySQL 필요)
//
// [동시에 들어온 요청을 재현하는 방법] (test/projects-files.e2e-spec.ts와 같은 방식)
//   테스트가 앱과 다른 DB 클라이언트(other)로 트랜잭션을 열어 "앞선 요청"의 변경을 커밋하지 않은 채 들고 있고,
//   그 상태에서 API 요청을 보낸다. API는 앞선 요청이 아직 반영되지 않은 값을 읽고 진행하다가
//   같은 행을 잠그는 지점에서 기다리고, 앞선 요청을 커밋한 뒤 최신 값을 보고 판단한다.
import { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { Prisma, PrismaClient, ProjectStatus } from '../src/generated/prisma/client';
import { prismaAdapter } from '../src/core/infra/prisma/prisma.service';
import sharp from 'sharp';
import request, { Response } from 'supertest';
import type { App } from 'supertest/types';
import { randomToken, sha256 } from '../src/core/common/utils/crypto';
import { currentKstDate } from '../src/core/common/utils/month';
import { MailService } from '../src/core/infra/mail/mail.service';
import { PrismaService } from '../src/core/infra/prisma/prisma.service';
import { AuthService } from '../src/domains/auth/auth.service';
import { ProjectService } from '../src/domains/projects/project.service';
import { waitUntilBlocked } from './lock-wait';

const run = Date.now();
let seq = 0;
const publicId = () => `01PBR${String(run).slice(-12)}${String(++seq).padStart(9, '0')}`;
/** "YYYY-MM-DD"에서 며칠 더하거나 뺀 날짜 */
const addDays = (date: string, days: number) =>
  new Date(Date.parse(`${date}T00:00:00.000Z`) + days * 86_400_000).toISOString().slice(0, 10);

describe('프로젝트·브리프 묶음 (e2e)', () => {
  let app: NestExpressApplication;
  let http: App;
  let prisma: PrismaService;
  let other: PrismaClient;

  // owner(OWNER), member(담당자 MEMBER), extra(배정 안 된 MEMBER), client(광고주)
  type Who = 'owner' | 'member' | 'extra' | 'client';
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
  const errorCode = (res: Response) => (res.body as { error: { code: string } }).error.code;

  /** OWNER가 프로젝트를 만든다 (기본: member를 담당자로, client를 광고주로) */
  const createProject = async (
    title: string,
    opts: { dueDate?: string; assignees?: Who[]; withClient?: boolean } = {},
  ) => {
    const id = data<{ id: string }>(
      await api('owner')
        .post(`/workspaces/${wid}/projects`, {
          title,
          clientName: '광고주',
          dueDate: opts.dueDate,
          assigneeIds: (opts.assignees ?? ['member']).map((w) => users[w].publicId),
        })
        .expect(201),
    ).id;
    const row = await prisma.project.findUniqueOrThrow({ where: { publicId: id } });
    if (opts.withClient ?? true) {
      await prisma.projectMember.create({
        data: { projectId: row.id, userId: users.client.id, role: 'CLIENT' },
      });
    }
    return { pid: id, projectId: row.id };
  };

  const brief = (productName: string, extra: object = {}) => ({ productName, ...extra });

  async function whileAnotherRequestHolds<T = Response>(
    hold: (tx: Prisma.TransactionClient) => Promise<unknown>,
    send: () => PromiseLike<T>,
  ): Promise<T> {
    const { pending } = await other.$transaction(
      async (tx) => {
        await hold(tx);
        const pending = send().then((r) => r);
        // API가 확인을 마치고 이 트랜잭션의 잠금에서 기다리는 단계까지 온 것을 확인한 뒤 커밋한다 (test/lock-wait.ts)
        await waitUntilBlocked(tx, pending);
        return { pending };
      },
      { timeout: 10_000 },
    );
    return pending;
  }

  const activityCount = (projectId: bigint, action: string) =>
    prisma.activityLog.count({ where: { projectId, action } });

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
    await Promise.all([1, 2, 3, 4].map(() => prisma.$queryRaw`SELECT SLEEP(0.05)`));
    jest.spyOn(MailService.prototype, 'send').mockResolvedValue(undefined);

    for (const who of ['owner', 'member', 'extra', 'client'] as Who[]) {
      const u = await prisma.user.create({
        data: {
          publicId: publicId(),
          email: `pbr-${who}.${run}@example.com`,
          name: who,
          emailVerifiedAt: new Date(),
        },
      });
      users[who] = u;
      t[who] = (await auth.startSession(u, {})).accessToken;
    }
    wid = data<{ id: string }>(
      await api('owner').post('/workspaces', { name: 'pbr', businessType: 'STUDIO' }).expect(201),
    ).id;
    workspaceId = (await prisma.workspace.findUniqueOrThrow({ where: { publicId: wid } })).id;
    for (const who of ['member', 'extra'] as const) {
      await prisma.workspaceMember.create({
        data: { workspaceId, userId: users[who].id, role: 'MEMBER' },
      });
    }
  });

  afterAll(async () => {
    jest.restoreAllMocks();
    await other?.$disconnect();
    await app?.close();
  });

  // ---------- 1. 보관 해제 + 보관 중 쓰기 잠금 ----------

  describe('보관 해제·보관 중 쓰기 잠금', () => {
    it('보관 해제는 MANAGER 이상만, 한 번만 기록되고 다시 보내도 200이다', async () => {
      const { pid, projectId } = await createProject('보관 해제');
      await api('owner').post(`/projects/${pid}/archive`).expect(200);

      expect(errorCode(await api('member').post(`/projects/${pid}/unarchive`).expect(403))).toBe(
        'FORBIDDEN',
      );
      const res = await api('owner').post(`/projects/${pid}/unarchive`).expect(200);
      expect(data<{ archivedAt: string | null }>(res).archivedAt).toBeNull();
      await api('owner').post(`/projects/${pid}/unarchive`).expect(200); // 이미 해제됨 → 그대로 200
      expect(await activityCount(projectId, 'project.unarchived')).toBe(1);

      // 해제하면 다시 기본 목록에 나오고 수정할 수 있다
      const list = data<{ id: string }[]>(
        await api('owner').get(`/workspaces/${wid}/projects?size=100`).expect(200),
      );
      expect(list.map((p) => p.id)).toContain(pid);
      await api('member').patch(`/projects/${pid}`, { title: '해제 후 수정' }).expect(200);
    });

    it('보관된 프로젝트의 쓰기는 409 PROJECT_ARCHIVED이고, 읽기는 그대로 된다', async () => {
      const { pid, projectId } = await createProject('보관 중 쓰기');
      await api('member').put(`/projects/${pid}/brief`, brief('캔들')).expect(200);
      await api('owner').post(`/projects/${pid}/archive`).expect(200);

      const blocked: [Who, () => request.Test][] = [
        ['member', () => api('member').patch(`/projects/${pid}`, { title: 'x' })],
        ['member', () => api('member').post(`/projects/${pid}/status`, { status: 'BRIEFING' })],
        ['member', () => api('member').put(`/projects/${pid}/brief`, brief('바뀐 캔들'))],
        ['member', () => api('member').post(`/projects/${pid}/brief/versions/1/restore`)],
        ['client', () => api('client').post(`/projects/${pid}/brief/versions/1/confirm`)],
        ['member', () => api('member').post(`/projects/${pid}/drafts`, { title: '시안' })],
        [
          'owner',
          () => api('owner').post(`/projects/${pid}/assignees`, { userId: users.extra.publicId }),
        ],
        [
          'member',
          () => api('member').post(`/projects/${pid}/clients/invitations`, { email: 'c@x.io' }),
        ],
        [
          'owner',
          () =>
            api('owner').put(`/projects/${pid}/quote`, {
              title: '견적',
              items: [],
              vatIncluded: true,
            }),
        ],
        ['member', () => api('member').post(`/projects/${pid}/deliveries`, { title: '1차' })],
      ];
      for (const [, send] of blocked) {
        const res = await send();
        expect({ status: res.status, code: errorCode(res) }).toEqual({
          status: 409,
          code: 'PROJECT_ARCHIVED',
        });
      }
      // 업로드는 본문을 받기 전(가드)에서 거절된다
      const png = await sharp({
        create: { width: 8, height: 8, channels: 3, background: '#0af' },
      })
        .png()
        .toBuffer();
      const upload = await request(http)
        .post(`/api/v1/projects/${pid}/files`)
        .set('Authorization', `Bearer ${t.client}`)
        .field('kind', 'PRODUCT_PHOTO')
        .attach('file', png, 'a.png');
      expect(upload.status).toBe(409);

      // 아무것도 바뀌지 않았다
      const row = await prisma.project.findUniqueOrThrow({ where: { id: projectId } });
      expect(row).toMatchObject({ title: '보관 중 쓰기', status: 'DRAFT' });
      expect(await prisma.brief.count({ where: { projectId } })).toBe(1);
      expect(await prisma.draft.count({ where: { projectId } })).toBe(0);

      // 읽기는 된다 (광고주 포함)
      await api('client').get(`/projects/${pid}`).expect(200);
      await api('client').get(`/projects/${pid}/brief`).expect(200);
      await api('client').get(`/projects/${pid}/files`).expect(200);
      await api('member').get(`/projects/${pid}/brief/diff?from=1&to=1`).expect(200);

      // #13: 프로젝트 화면 한 번에 받기는 개별 주소들과 같은 값을 준다 (보관 중에도 읽기)
      const ov = data<Record<string, unknown>>(
        await api('client').get(`/projects/${pid}/overview`).expect(200),
      );
      expect(ov.project).toEqual(data(await api('client').get(`/projects/${pid}`).expect(200)));
      expect(ov.brief).toEqual(data(await api('client').get(`/projects/${pid}/brief`).expect(200)));
      expect(ov.members).toEqual(
        data(await api('client').get(`/projects/${pid}/members`).expect(200)),
      );
      expect(ov.briefVersions).toEqual(
        data(await api('client').get(`/projects/${pid}/brief/versions`).expect(200)),
      );
      // 참여자가 아니면 개별 주소와 같은 거절
      const solo = await api('extra').get(`/projects/${pid}`);
      await api('extra').get(`/projects/${pid}/overview`).expect(solo.status);

      // 광고주의 프로젝트 목록에도 나오고, archivedAt으로 보관된 것을 구분할 수 있다
      const mine = data<{ id: string; archivedAt: string | null }[]>(
        await api('client').get('/me/client-projects').expect(200),
      );
      expect(mine.find((p) => p.id === pid)?.archivedAt).toBe(row.archivedAt?.toISOString());
      expect(row.archivedAt).not.toBeNull();
    });

    it('광고주의 프로젝트 목록은 보관 안 된 프로젝트의 archivedAt을 null로 준다', async () => {
      const { pid } = await createProject('광고주 목록');
      const mine = data<{ id: string; archivedAt: string | null }[]>(
        await api('client').get('/me/client-projects').expect(200),
      );
      expect(mine.find((p) => p.id === pid)).toMatchObject({ id: pid, archivedAt: null });
    });

    it('권한이 없으면 보관 여부보다 403이 먼저다', async () => {
      const { pid } = await createProject('권한 먼저');
      await api('owner').post(`/projects/${pid}/archive`).expect(200);
      expect(
        errorCode(await api('client').patch(`/projects/${pid}`, { title: 'x' }).expect(403)),
      ).toBe('FORBIDDEN');
      // 광고주 전용 동작은 광고주가 아니면 403
      await api('member').put(`/projects/${pid}/brief`, brief('a')).expect(409);
      expect(
        errorCode(await api('owner').post(`/projects/${pid}/brief/versions/1/confirm`).expect(403)),
      ).toBe('FORBIDDEN');
    });

    it('보관 중에도 접근을 줄이는 동작과 광고주의 납품 수령 확인은 된다', async () => {
      const { pid, projectId } = await createProject('허용 동작', {
        assignees: ['member', 'extra'],
      });
      const sent = (round: number) =>
        prisma.delivery.create({
          data: {
            publicId: publicId(),
            projectId,
            round,
            title: `${round}차`,
            status: 'SENT',
            sentAt: new Date(),
            createdById: users.owner.id,
          },
        });
      const d1 = await sent(1);
      const link = await prisma.shareLink.create({
        data: {
          publicId: publicId(),
          projectId,
          deliveryId: d1.id,
          tokenHash: sha256(randomToken()),
          expiresAt: new Date(Date.now() + 86_400_000),
          createdById: users.owner.id,
        },
      });
      await api('owner').post(`/projects/${pid}/archive`).expect(200);

      // 수령 확인 (마무리 기록) → 된다
      await api('client').post(`/deliveries/${d1.publicId}/accept`, {}).expect(200);
      // 공유 링크: 새로 만들기는 409, 취소는 된다
      expect(
        errorCode(
          await api('member').post(`/deliveries/${d1.publicId}/share-links`, {}).expect(409),
        ),
      ).toBe('PROJECT_ARCHIVED');
      await api('member').del(`/share-links/${link.publicId}`).expect(204);
      // 담당자 해제·광고주 제외는 된다
      await api('owner').del(`/projects/${pid}/assignees/${users.extra.publicId}`).expect(204);

      // 수정 요청은 프로젝트를 다시 진행시키는 결정이라 409
      const d2 = await sent(2);
      expect(
        errorCode(
          await api('client')
            .post(`/deliveries/${d2.publicId}/request-revision`, { note: '다시' })
            .expect(409),
        ),
      ).toBe('PROJECT_ARCHIVED');
      await api('member').del(`/projects/${pid}/clients/${users.client.publicId}`).expect(204);
    });

    it('브리프 저장이 확인을 마친 뒤 보관이 먼저 커밋되면, 저장은 409이고 새 버전이 생기지 않는다', async () => {
      const { pid, projectId } = await createProject('보관 동시 저장');
      const res = await whileAnotherRequestHolds(
        (tx) => tx.project.update({ where: { id: projectId }, data: { archivedAt: new Date() } }),
        () => api('member').put(`/projects/${pid}/brief`, brief('캔들')),
      );
      expect(res.status).toBe(409);
      expect(errorCode(res)).toBe('PROJECT_ARCHIVED');
      expect(await prisma.brief.count({ where: { projectId } })).toBe(0);
    });

    it('프로젝트 수정·상태 변경도 그 사이 보관됐다면 409이고 값이 바뀌지 않는다', async () => {
      const { pid, projectId } = await createProject('보관 동시 수정');
      const patch = await whileAnotherRequestHolds(
        (tx) => tx.project.update({ where: { id: projectId }, data: { archivedAt: new Date() } }),
        () => api('member').patch(`/projects/${pid}`, { title: '바뀜' }),
      );
      expect(patch.status).toBe(409);
      expect(errorCode(patch)).toBe('PROJECT_ARCHIVED');

      await api('owner').post(`/projects/${pid}/unarchive`).expect(200);
      const status = await whileAnotherRequestHolds(
        (tx) => tx.project.update({ where: { id: projectId }, data: { archivedAt: new Date() } }),
        () => api('member').post(`/projects/${pid}/status`, { status: 'BRIEFING' }),
      );
      expect(status.status).toBe(409);
      expect(errorCode(status)).toBe('PROJECT_ARCHIVED');
      expect(await prisma.project.findUniqueOrThrow({ where: { id: projectId } })).toMatchObject({
        title: '보관 동시 수정',
        status: 'DRAFT',
      });
    });

    it('프로젝트 수정은 그 사이 커밋된 값과 비교해, 실제로 바꾼 필드를 모두 그 값과 함께 기록한다', async () => {
      // 제목이 A인 걸 보고 보낸 수정({title: A, clientName: X})이 기다리는 사이 다른 수정이 제목을 B로 커밋한 경우.
      // 차례로 처리한 것과 같이 제목은 A로 돌아가고, 그 변경(B → A)도 광고주명 변경과 함께 기록되어야 한다
      const { pid, projectId } = await createProject('동시 수정 A');
      const res = await whileAnotherRequestHolds(
        (tx) => tx.project.update({ where: { id: projectId }, data: { title: '동시 수정 B' } }),
        () => api('member').patch(`/projects/${pid}`, { title: '동시 수정 A', clientName: 'X' }),
      );
      expect(res.status).toBe(200);
      expect(data<{ title: string; clientName: string }>(res)).toMatchObject({
        title: '동시 수정 A',
        clientName: 'X',
      });
      const log = await prisma.activityLog.findFirstOrThrow({
        where: { projectId, action: 'project.updated' },
        orderBy: { id: 'desc' },
      });
      expect(log.payload).toEqual({
        before: { title: '동시 수정 B', clientName: '광고주' },
        after: { title: '동시 수정 A', clientName: 'X' },
      });

      // 보낸 값이 읽은 값과 같아도, 그 사이 다른 값이 커밋됐으면 바뀐 것으로 보고 쓴다 (200인데 반영 안 됨이 없도록)
      const again = await whileAnotherRequestHolds(
        (tx) => tx.project.update({ where: { id: projectId }, data: { title: '동시 수정 C' } }),
        () => api('member').patch(`/projects/${pid}`, { title: '동시 수정 A' }),
      );
      expect(again.status).toBe(200);
      expect(data<{ title: string }>(again).title).toBe('동시 수정 A');
      expect(await activityCount(projectId, 'project.updated')).toBe(2);

      // 지금 값과 같은 수정은 쓰지도, 기록하지도 않는다
      await api('member').patch(`/projects/${pid}`, { title: '동시 수정 A' }).expect(200);
      expect(await activityCount(projectId, 'project.updated')).toBe(2);
    });

    it('보관 해제가 동시에 두 번 와도 한 번만 기록된다', async () => {
      const { pid, projectId } = await createProject('동시 해제');
      await api('owner').post(`/projects/${pid}/archive`).expect(200);
      const results = await Promise.all([
        api('owner').post(`/projects/${pid}/unarchive`),
        api('owner').post(`/projects/${pid}/unarchive`),
      ]);
      expect(results.map((r) => r.status)).toEqual([200, 200]);
      expect(await activityCount(projectId, 'project.unarchived')).toBe(1);
    });
  });

  // ---------- 1-1. 상태 변경이 동시에 올 때 ----------

  describe('상태 변경이 동시에 올 때', () => {
    const setStatus = (projectId: bigint, status: ProjectStatus) =>
      prisma.project.update({ where: { id: projectId }, data: { status } });
    const statusOf = async (projectId: bigint) =>
      (await prisma.project.findUniqueOrThrow({ where: { id: projectId } })).status;
    /** 시안 승인과 같은 자동 전이를 서비스로 직접 실행한다 (트랜잭션 안에서, 시안 쪽 변경 없이) */
    const approveTransition = (projectId: bigint) =>
      prisma.$transaction((tx) =>
        app
          .get(ProjectService)
          .systemTransition(
            tx,
            { id: projectId, workspaceId },
            ['DRAFTING', 'REVIEW'],
            'APPROVED',
            users.client.id,
            'draft.approved',
          ),
      );

    it('자동 전이가 상태를 읽은 뒤 다른 변경이 먼저 커밋되어도, 그 결과 상태를 보고 다시 판단한다', async () => {
      // REVIEW에서 수정 요청(→ DRAFTING)이 먼저 커밋되고 승인 전이(DRAFTING·REVIEW → APPROVED)가 뒤따르는 경우.
      // 차례로 처리한 것과 같이 APPROVED가 되어야 한다
      const { projectId } = await createProject('동시 자동 전이');
      await setStatus(projectId, 'REVIEW');
      await whileAnotherRequestHolds(
        (tx) => tx.project.update({ where: { id: projectId }, data: { status: 'DRAFTING' } }),
        () => approveTransition(projectId),
      );
      expect(await statusOf(projectId)).toBe('APPROVED');
      const log = await prisma.activityLog.findFirstOrThrow({
        where: { projectId, action: 'project.status_changed' },
        orderBy: { id: 'desc' },
      });
      expect(log.payload).toMatchObject({
        before: { status: 'DRAFTING' },
        after: { status: 'APPROVED' },
        auto: true,
        reason: 'draft.approved',
      });
    });

    it('먼저 커밋된 변경이 자동 전이 대상이 아닌 상태로 바꿨으면, 자동 전이는 아무것도 바꾸지 않는다', async () => {
      const { projectId } = await createProject('동시 자동 전이 제외');
      await setStatus(projectId, 'REVIEW');
      await whileAnotherRequestHolds(
        (tx) => tx.project.update({ where: { id: projectId }, data: { status: 'PRODUCTION' } }),
        () => approveTransition(projectId),
      );
      expect(await statusOf(projectId)).toBe('PRODUCTION');
      expect(await activityCount(projectId, 'project.status_changed')).toBe(0);
    });

    it('상태 변경이 다른 변경에 밀렸는데 그 변경이 같은 상태로 바꿨으면, 바꾸지 않고 200이다 (두 번 누름과 같음)', async () => {
      // 매니저가 REVIEW → APPROVED를 보내는 사이 광고주 승인(자동 전이)이 먼저 APPROVED를 커밋한 경우
      const { pid, projectId } = await createProject('동시 상태 변경');
      await setStatus(projectId, 'REVIEW');
      const res = await whileAnotherRequestHolds(
        (tx) => tx.project.update({ where: { id: projectId }, data: { status: 'APPROVED' } }),
        () => api('owner').post(`/projects/${pid}/status`, { status: 'APPROVED' }),
      );
      expect(res.status).toBe(200);
      expect(data<{ status: string }>(res).status).toBe('APPROVED');
      expect(await activityCount(projectId, 'project.status_changed')).toBe(0);
    });

    it('상태 변경이 다른 변경에 밀려 409일 때, details는 지금 상태와 보낸 사람 기준이다', async () => {
      // 담당자가 DRAFT → BRIEFING을 보내는 사이 다른 변경이 상태를 REVIEW로 먼저 바꿔 커밋한 경우
      // (실제 흐름에서는 드문 경우라 DB 값을 직접 바꿔 만든다). allowed에는 MEMBER가 누를 수 없는 APPROVED가 빠진다
      const { pid, projectId } = await createProject('동시 상태 변경 details');
      const res = await whileAnotherRequestHolds(
        (tx) => tx.project.update({ where: { id: projectId }, data: { status: 'REVIEW' } }),
        () => api('member').post(`/projects/${pid}/status`, { status: 'BRIEFING' }),
      );
      expect(res.status).toBe(409);
      const error = (res.body as { error: { code: string; message: string; details: unknown } })
        .error;
      expect(error.code).toBe('INVALID_STATUS_TRANSITION');
      expect(error.message).toBe('REVIEW에서 BRIEFING(으)로 변경할 수 없어요.');
      expect(error.details).toEqual([{ from: 'REVIEW', allowed: ['DRAFTING'] }]);
      expect(await activityCount(projectId, 'project.status_changed')).toBe(0);
    });

    it('밀린 뒤의 지금 상태에서도 갈 수 있는 상태면, 바꾸지 않고 다시 시도하라고 안내한다', async () => {
      // 매니저가 REVIEW에서 DRAFTING을 고른 사이 다른 변경이 상태를 BRIEFING으로 먼저 바꿔 커밋한 경우.
      // BRIEFING → DRAFTING은 표에 있는 전이지만, 매니저가 보고 고른 상태(REVIEW)가 아니므로 바꾸지 않는다
      // (실제 흐름에서는 드문 경우라 DB 값을 직접 바꿔 만든다)
      const { pid, projectId } = await createProject('동시 상태 변경 재시도');
      await setStatus(projectId, 'REVIEW');
      const res = await whileAnotherRequestHolds(
        (tx) => tx.project.update({ where: { id: projectId }, data: { status: 'BRIEFING' } }),
        () => api('member').post(`/projects/${pid}/status`, { status: 'DRAFTING' }),
      );
      expect(res.status).toBe(409);
      const error = (res.body as { error: { code: string; message: string; details: unknown } })
        .error;
      expect(error.code).toBe('INVALID_STATUS_TRANSITION');
      expect(error.message).toContain('그 사이 상태가 BRIEFING(으)로 바뀌었어요');
      expect(error.details).toEqual([{ from: 'BRIEFING', allowed: ['DRAFTING'] }]);
      expect(await statusOf(projectId)).toBe('BRIEFING');
    });
  });

  // ---------- 2. 브리프 비교·복원 ----------

  describe('브리프 버전 비교·복원', () => {
    it('두 버전을 비교하면 바뀐 필드와 배열의 추가·삭제 항목이 나온다 (광고주도 볼 수 있다)', async () => {
      const { pid } = await createProject('비교');
      await api('member')
        .put(`/projects/${pid}/brief`, brief('캔들', { mood: ['따뜻한', '미니멀'], memo: '메모' }))
        .expect(200);
      await api('member')
        .put(`/projects/${pid}/brief`, brief('향초', { mood: ['미니멀', '고급'], memo: '메모' }))
        .expect(200);

      const diff = data<{
        from: { version: number };
        to: { version: number };
        changes: { field: string }[];
      }>(await api('client').get(`/projects/${pid}/brief/diff?from=1&to=2`).expect(200));
      expect(diff.from.version).toBe(1);
      expect(diff.to.version).toBe(2);
      expect(diff.changes).toEqual([
        { field: 'productName', before: '캔들', after: '향초' },
        {
          field: 'mood',
          before: ['따뜻한', '미니멀'],
          after: ['미니멀', '고급'],
          added: ['고급'],
          removed: ['따뜻한'],
        },
      ]);

      // 없는 버전은 404, 잘못된 쿼리는 400, 참여자가 아니면 404
      await api('client').get(`/projects/${pid}/brief/diff?from=1&to=9`).expect(404);
      await api('client').get(`/projects/${pid}/brief/diff?from=1`).expect(400);
      await api('client').get(`/projects/${pid}/brief/diff?from=0&to=1`).expect(400);
      await api('extra').get(`/projects/${pid}/brief/diff?from=1&to=2`).expect(404);
    });

    it('복원은 그 버전 내용으로 새 버전을 만들고 brief.saved(restoredFrom)를 남긴다', async () => {
      const { pid, projectId } = await createProject('복원');
      await api('member')
        .put(`/projects/${pid}/brief`, brief('v1', { color: ['베이지'] }))
        .expect(200);
      await api('member').put(`/projects/${pid}/brief`, brief('v2')).expect(200);

      // 광고주는 복원할 수 없다
      await api('client').post(`/projects/${pid}/brief/versions/1/restore`).expect(403);
      await api('member').post(`/projects/${pid}/brief/versions/7/restore`).expect(404);
      await api('member').post(`/projects/${pid}/brief/versions/99999999999/restore`).expect(404);

      const restored = data<{ version: number; productName: string; color: string[] }>(
        await api('member').post(`/projects/${pid}/brief/versions/1/restore`).expect(200),
      );
      expect(restored).toMatchObject({ version: 3, productName: 'v1', color: ['베이지'] });
      const log = await prisma.activityLog.findFirstOrThrow({
        where: { projectId, action: 'brief.saved' },
        orderBy: { id: 'desc' },
      });
      expect(log.payload).toEqual({ version: 3, restoredFrom: 1 });
      // 복원된 버전과 원래 버전은 내용이 같다
      const same = data<{ changes: unknown[] }>(
        await api('member').get(`/projects/${pid}/brief/diff?from=1&to=3`).expect(200),
      );
      expect(same.changes).toEqual([]);
    });
  });

  // ---------- 3. 광고주의 브리프 확인 ----------

  describe('광고주의 브리프 확인', () => {
    it('광고주만 최신 버전을 확인할 수 있고, 다시 확인해도 처음 기록이 유지된다', async () => {
      const { pid, projectId } = await createProject('확인');
      await api('member').put(`/projects/${pid}/brief`, brief('v1')).expect(200);
      await api('member').put(`/projects/${pid}/brief`, brief('v2')).expect(200);

      expect(
        errorCode(
          await api('member').post(`/projects/${pid}/brief/versions/2/confirm`).expect(403),
        ),
      ).toBe('FORBIDDEN');
      const old = await api('client').post(`/projects/${pid}/brief/versions/1/confirm`).expect(409);
      expect(errorCode(old)).toBe('BRIEF_NOT_LATEST');
      expect((old.body as { error: { details: unknown[] } }).error.details).toEqual([
        { latestVersion: 2 },
      ]);
      await api('client').post(`/projects/${pid}/brief/versions/5/confirm`).expect(404);

      type View = {
        version: number;
        confirmed: boolean;
        confirmedBy: { userId: string } | null;
        confirmedAt: string | null;
      };
      const first = data<View>(
        await api('client').post(`/projects/${pid}/brief/versions/2/confirm`).expect(200),
      );
      expect(first).toMatchObject({
        version: 2,
        confirmed: true,
        confirmedBy: { userId: users.client.publicId, name: 'client' },
      });
      const again = data<View>(
        await api('client').post(`/projects/${pid}/brief/versions/2/confirm`).expect(200),
      );
      expect(again.confirmedAt).toBe(first.confirmedAt);
      expect(await activityCount(projectId, 'brief.confirmed')).toBe(1);

      // 조회 응답에 확인 여부가 담긴다
      const latest = data<View>(await api('member').get(`/projects/${pid}/brief`).expect(200));
      expect(latest).toMatchObject({ version: 2, confirmed: true });
      const versions = data<View[]>(
        await api('member').get(`/projects/${pid}/brief/versions`).expect(200),
      );
      expect(versions.map((v) => [v.version, v.confirmed])).toEqual([
        [2, true],
        [1, false],
      ]);

      // 광고주 활동 기록에도 보인다
      const acts = data<{ action: string }[]>(
        await api('client').get(`/projects/${pid}/activities?size=100`).expect(200),
      );
      expect(acts.map((a) => a.action)).toContain('brief.confirmed');

      // 확인 뒤 새 버전이 저장되면 새 버전은 확인 전
      const v3 = data<View>(
        await api('member').put(`/projects/${pid}/brief`, brief('v3')).expect(200),
      );
      expect(v3).toMatchObject({
        version: 3,
        confirmed: false,
        confirmedBy: null,
        confirmedAt: null,
      });
    });

    it('확인하는 사이에 새 버전 저장이 먼저 커밋되면 409 BRIEF_NOT_LATEST이고 확인 기록이 남지 않는다', async () => {
      const { pid, projectId } = await createProject('확인 동시 저장');
      await api('member').put(`/projects/${pid}/brief`, brief('v1')).expect(200);

      const res = await whileAnotherRequestHolds(
        async (tx) => {
          // 저장과 같은 순서: 프로젝트 행 잠금 → 다음 버전 생성
          await tx.$queryRaw`SELECT id FROM projects WHERE id = ${projectId} FOR UPDATE`;
          await tx.brief.create({
            data: {
              projectId,
              version: 2,
              productName: 'v2',
              productFeatures: '',
              purpose: '',
              mood: [],
              color: [],
              lighting: [],
              composition: [],
              deliverables: [],
              createdById: users.member.id,
            },
          });
        },
        () => api('client').post(`/projects/${pid}/brief/versions/1/confirm`),
      );
      expect(res.status).toBe(409);
      expect(errorCode(res)).toBe('BRIEF_NOT_LATEST');
      expect(await prisma.brief.count({ where: { projectId, confirmedAt: { not: null } } })).toBe(
        0,
      );
    });
  });

  // ---------- 4. 목록 필터 ----------

  describe('프로젝트 목록의 납기·담당자 필터', () => {
    // 납기는 "오늘(한국 날짜) 기준 며칠 전·후"로 만든다. 서버는 요청마다 그 순간의 한국 날짜로 overdue를 판단하므로,
    // 테스트 도중 한국 자정이 지나면 테스트가 기억한 '오늘'과 서버의 '오늘'이 하루 어긋난다
    // (그러면 '오늘' 건이 납기 지남으로 바뀌어 기대값이 틀어진다).
    // 그래서 각 테스트는 onStableDate 안에서 실행한다:
    //   - 시작할 때 날짜가 바뀌었으면 만들어 둔 건의 납기를 새 '오늘' 기준으로 다시 맞추고
    //   - 실행 도중 날짜가 바뀌어 실패했으면 다시 맞춘 뒤 한 번 더 실행한다 (날짜가 그대로인데 실패하면 그대로 실패)
    let today = currentKstDate();
    const dueOffsets = new Map<string, { projectId: bigint; offset: number }>();
    const realign = async () => {
      const now = currentKstDate();
      if (now === today) return;
      today = now;
      for (const { projectId, offset } of dueOffsets.values()) {
        await prisma.project.update({
          where: { id: projectId },
          data: { dueDate: new Date(`${addDays(today, offset)}T00:00:00.000Z`) },
        });
      }
    };
    const onStableDate = async (body: () => Promise<void>) => {
      for (let attempt = 1; ; attempt++) {
        await realign();
        const startedOn = today;
        try {
          return await body();
        } catch (e) {
          if (attempt >= 2 || currentKstDate() === startedOn) throw e;
        }
      }
    };
    const ids = {} as Record<string, string>;
    const listIds = async (who: Who, qs: string) =>
      data<{ id: string }[]>(
        await api(who).get(`/workspaces/${wid}/projects?size=100&${qs}`).expect(200),
      )
        .map((p) => p.id)
        .filter((id) => Object.values(ids).includes(id)) // 다른 테스트가 만든 프로젝트는 빼고 본다
        .sort();
    const expectIds = (...names: string[]) => names.map((n) => ids[n]).sort();

    beforeAll(async () => {
      today = currentKstDate();
      /** offset: 오늘 기준 며칠 뒤가 납기인지 (undefined면 납기 없음) */
      const make = async (
        name: string,
        offset: number | undefined,
        assignees: Who[],
        status?: ProjectStatus,
      ) => {
        const { pid, projectId } = await createProject(`필터 ${name}`, {
          dueDate: offset === undefined ? undefined : addDays(today, offset),
          assignees,
          withClient: false,
        });
        if (status) await prisma.project.update({ where: { id: projectId }, data: { status } });
        ids[name] = pid;
        if (offset !== undefined) dueOffsets.set(name, { projectId, offset });
      };
      await make('지난주', -7, ['member']);
      await make('어제', -1, ['member', 'extra']);
      await make('어제납품', -1, ['member'], 'DELIVERED');
      await make('어제종료', -1, ['extra'], 'CLOSED');
      await make('오늘', 0, ['extra']);
      await make('다음주', 7, []);
      await make('납기없음', undefined, ['member']);
    });

    it('overdue=true는 납기가 오늘 전이고 끝나지 않은 건만', () =>
      onStableDate(async () => {
        expect(await listIds('owner', 'overdue=true')).toEqual(expectIds('지난주', '어제'));
        // false·생략은 필터 없음
        expect(await listIds('owner', 'overdue=false')).toHaveLength(7);
      }));

    it('counts=true면 meta.counts가 overdue=true·status=CLOSED 목록의 total과 같다 (역할별 범위 그대로, #13)', () =>
      onStableDate(async () => {
        type Meta = { total: number; counts?: { overdue: number; closed: number } };
        const meta = async (who: Who, qs: string) =>
          (
            (await api(who).get(`/workspaces/${wid}/projects?size=1&${qs}`).expect(200)).body as {
              meta: Meta;
            }
          ).meta;
        for (const who of ['owner', 'member'] as const) {
          const c = (await meta(who, 'counts=true')).counts!;
          expect(c.overdue).toBe((await meta(who, 'overdue=true')).total);
          expect(c.closed).toBe((await meta(who, 'status=CLOSED')).total);
        }
        // counts를 묻지 않으면 붙이지 않는다 (목록 응답 모양은 그대로)
        expect((await meta('owner', '')).counts).toBeUndefined();
      }));

    it('GET /me/home은 작업실 목록과 같은 범위의 팀 프로젝트와 광고주 프로젝트를 한 번에 준다 (#13)', () =>
      onStableDate(async () => {
        type Home = {
          teams: { workspaceId: string; projects: { id: string }[]; cut: boolean }[];
          clients: { id: string }[];
        };
        const mine = (h: Home) =>
          (h.teams.find((x) => x.workspaceId === wid)?.projects ?? [])
            .map((p) => p.id)
            .filter((id) => Object.values(ids).includes(id))
            .sort();
        const owner = data<Home>(await api('owner').get('/me/home').expect(200));
        expect(mine(owner)).toEqual(await listIds('owner', 'sort=dueDate'));
        // MEMBER는 담당한 것만 (작업실 목록과 같은 범위)
        const member = data<Home>(await api('member').get('/me/home').expect(200));
        expect(mine(member)).toEqual(await listIds('member', 'sort=dueDate'));
        // 광고주는 팀 프로젝트가 없고, 광고주 목록은 /me/client-projects와 같다
        const client = data<Home>(await api('client').get('/me/home').expect(200));
        expect(client.teams).toEqual([]);
        const direct = data<{ id: string }[]>(
          await api('client').get('/me/client-projects').expect(200),
        );
        expect(client.clients.map((p) => p.id).sort()).toEqual(direct.map((p) => p.id).sort());
      }));

    it('dueBefore는 그 날짜를 포함하고, 납기 없는 건은 빠진다', () =>
      onStableDate(async () => {
        expect(await listIds('owner', `dueBefore=${today}`)).toEqual(
          expectIds('지난주', '어제', '어제납품', '어제종료', '오늘'),
        );
        expect(await listIds('owner', `dueBefore=${addDays(today, -2)}`)).toEqual(
          expectIds('지난주'),
        );
      }));

    it('assigneeId는 그 사람이 담당자인 건, 다른 필터와 함께 쓸 수 있다', () =>
      onStableDate(async () => {
        expect(await listIds('owner', `assigneeId=${users.extra.publicId}`)).toEqual(
          expectIds('어제', '어제종료', '오늘'),
        );
        expect(await listIds('owner', `assigneeId=${users.member.publicId}&overdue=true`)).toEqual(
          expectIds('지난주', '어제'),
        );
        expect(await listIds('owner', `assigneeId=01NOBODY`)).toEqual([]);
      }));

    it('MEMBER는 원래 보이는 범위(내가 담당자인 건) 안에서만 걸러진다', () =>
      onStableDate(async () => {
        expect(await listIds('extra', '')).toEqual(expectIds('어제', '어제종료', '오늘'));
        // 다른 담당자로 걸러도 "함께 담당하는 건"만 나온다
        expect(await listIds('extra', `assigneeId=${users.member.publicId}`)).toEqual(
          expectIds('어제'),
        );
        expect(await listIds('extra', 'overdue=true')).toEqual(expectIds('어제'));
      }));

    it('잘못된 값은 400', async () => {
      for (const qs of [
        'dueBefore=2026-02-30',
        'dueBefore=2026/10/01',
        'assigneeId=' + 'x'.repeat(27),
        // true·false가 아닌 불리언 값은 false로 바꾸지 않고 거절한다 (요청과 반대인 목록을 200으로 주지 않도록)
        'archived=1',
        'archived=TRUE',
        'archived=true&archived=true',
        'overdue=1',
        'overdue=yes',
      ]) {
        expect(
          errorCode(await api('owner').get(`/workspaces/${wid}/projects?${qs}`).expect(400)),
        ).toBe('VALIDATION_FAILED');
      }
    });
  });

  // ---------- 6. 입력 정규화·광고주에게 보이는 범위 ----------

  describe('브리프 글자 수·정규화와 납품 항목', () => {
    const FAMILY = '👨‍👩‍👧'; // 보이는 글자 1자, 코드 포인트 5개

    it('키워드·긴 글은 보이는 글자로 센다 (가족 이모지 30개 키워드, 1001개 메모)', async () => {
      const { pid } = await createProject('글자 수');
      const saved = data<{ mood: string[]; memo: string }>(
        await api('member')
          .put(`/projects/${pid}/brief`, {
            productName: '캔들',
            mood: [FAMILY.repeat(30)],
            color: ['🇰🇷'.repeat(30), '👍🏽'.repeat(30)],
            composition: ['é'.repeat(30)],
            memo: FAMILY.repeat(1001),
          })
          .expect(200),
      );
      expect(saved.mood).toEqual([FAMILY.repeat(30)]);
      expect(saved.memo).toBe(FAMILY.repeat(1001));
      expect(
        errorCode(
          await api('member')
            .put(`/projects/${pid}/brief`, { productName: '캔들', mood: [FAMILY.repeat(31)] })
            .expect(400),
        ),
      ).toBe('VALIDATION_FAILED');
    });

    it('NFD로 보낸 키워드도 NFC로 맞춘 뒤 중복을 지운다', async () => {
      const { pid } = await createProject('정규화');
      const saved = data<{ mood: string[]; productName: string }>(
        await api('member')
          .put(`/projects/${pid}/brief`, {
            productName: '캔들'.normalize('NFD'),
            mood: ['캔들', '캔들'.normalize('NFD')],
          })
          .expect(200),
      );
      expect(saved.mood).toEqual(['캔들']);
      expect(saved.productName).toBe('캔들');
    });

    it('항목 메모의 ""·생략과 영상 길이의 null·생략은 같은 값으로 저장되어 비교에 변경으로 나오지 않는다', async () => {
      const { pid } = await createProject('항목 메모');
      await api('member')
        .put(`/projects/${pid}/brief`, {
          productName: '캔들',
          deliverables: [
            { type: 'PHOTO', count: 3, note: '' },
            { type: 'VIDEO', count: 1, seconds: null, note: '   ' },
          ],
        })
        .expect(200);
      const second = data<{ deliverables: object[] }>(
        await api('member')
          .put(`/projects/${pid}/brief`, {
            productName: '캔들',
            deliverables: [
              { type: 'PHOTO', count: 3 },
              { type: 'VIDEO', count: 1 },
            ],
          })
          .expect(200),
      );
      expect(second.deliverables).toEqual([
        { type: 'PHOTO', count: 3 },
        { type: 'VIDEO', count: 1 },
      ]);
      const diff = data<{ changes: unknown[] }>(
        await api('member').get(`/projects/${pid}/brief/diff?from=1&to=2`).expect(200),
      );
      expect(diff.changes).toEqual([]);
    });

    it('영상 길이(seconds)는 VIDEO 항목에만 받는다', async () => {
      const { pid } = await createProject('영상 길이');
      for (const type of ['PHOTO', 'ETC']) {
        expect(
          errorCode(
            await api('member')
              .put(`/projects/${pid}/brief`, {
                productName: '캔들',
                deliverables: [{ type, count: 1, seconds: 15 }],
              })
              .expect(400),
          ),
        ).toBe('VALIDATION_FAILED');
      }
      await api('member')
        .put(`/projects/${pid}/brief`, {
          productName: '캔들',
          deliverables: [{ type: 'VIDEO', count: 1, seconds: 15 }],
        })
        .expect(200);
    });
  });

  describe('광고주에게 보이는 프로젝트 정보', () => {
    it('광고주의 상세는 다음 상태가 비어 있고 워크스페이스 id가 없다 (팀원은 그대로)', async () => {
      const { pid } = await createProject('광고주 상세');
      const forClient = data<{
        nextStatuses: string[];
        workspace: Record<string, unknown>;
        myAccess: { canEdit: boolean };
      }>(await api('client').get(`/projects/${pid}`).expect(200));
      expect(forClient.myAccess.canEdit).toBe(false);
      expect(forClient.nextStatuses).toEqual([]);
      expect(forClient.workspace).toEqual({ name: 'pbr' });

      const forTeam = data<{ nextStatuses: string[]; workspace: Record<string, unknown> }>(
        await api('member').get(`/projects/${pid}`).expect(200),
      );
      expect(forTeam.nextStatuses).toEqual(['BRIEFING']);
      expect(forTeam.workspace).toEqual({ id: wid, name: 'pbr' });

      const mine = data<{ id: string; workspace: Record<string, unknown> }[]>(
        await api('client').get('/me/client-projects').expect(200),
      );
      expect(mine.find((p) => p.id === pid)?.workspace).toEqual({ name: 'pbr' });
    });

    it('광고주에게는 담당자의 이메일을 가리고 이름·역할만 준다 (팀원·광고주 자신의 이메일은 그대로)', async () => {
      const { pid } = await createProject('참여자 이메일');
      type Member = { userId: string; name: string; email: string | null; role: string };
      const forClient = data<Member[]>(
        await api('client').get(`/projects/${pid}/members`).expect(200),
      );
      expect(forClient.map((m) => [m.userId, m.role, m.email])).toEqual([
        [users.member.publicId, 'ASSIGNEE', null],
        [users.client.publicId, 'CLIENT', `pbr-client.${run}@example.com`],
      ]);
      expect(forClient[0].name).toBe('member');
      const forTeam = data<Member[]>(
        await api('member').get(`/projects/${pid}/members`).expect(200),
      );
      expect(forTeam.map((m) => m.email)).toEqual([
        `pbr-member.${run}@example.com`,
        `pbr-client.${run}@example.com`,
      ]);
    });

    it('광고주의 활동 기록에서는 팀 내부 동작이 이유인 자동 상태 전이의 reason이 빠진다', async () => {
      const { pid, projectId } = await createProject('전이 이유');
      // 시안 승인까지 마친 상태로 두고 준비 중 회차를 만든다 (APPROVED → PRODUCTION, reason: delivery.created)
      await prisma.project.update({ where: { id: projectId }, data: { status: 'APPROVED' } });
      await api('member').post(`/projects/${pid}/deliveries`, { title: '1차' }).expect(201);

      type Log = { action: string; payload: Record<string, unknown> | null };
      const changed = (logs: Log[]) => logs.find((l) => l.action === 'project.status_changed');
      const forTeam = changed(
        data<Log[]>(await api('member').get(`/projects/${pid}/activities`).expect(200)),
      );
      expect(forTeam?.payload).toMatchObject({ auto: true, reason: 'delivery.created' });
      const forClient = changed(
        data<Log[]>(await api('client').get(`/projects/${pid}/activities`).expect(200)),
      );
      expect(forClient?.payload).toEqual({
        before: { status: 'APPROVED' },
        after: { status: 'PRODUCTION' },
        auto: true,
      });
    });

    it('희망 납기와 dueBefore는 연도 2000~9999만 받는다', async () => {
      for (const dueDate of ['1900-01-01', '1999-12-31']) {
        expect(
          errorCode(
            await api('owner')
              .post(`/workspaces/${wid}/projects`, { title: '납기', clientName: 'c', dueDate })
              .expect(400),
          ),
        ).toBe('VALIDATION_FAILED');
      }
      const { pid } = await createProject('납기 범위', { dueDate: '9999-12-31' });
      expect(
        errorCode(
          await api('member').patch(`/projects/${pid}`, { dueDate: '1900-01-01' }).expect(400),
        ),
      ).toBe('VALIDATION_FAILED');
      await api('member').patch(`/projects/${pid}`, { dueDate: '2000-01-01' }).expect(200);
      expect(
        errorCode(
          await api('owner').get(`/workspaces/${wid}/projects?dueBefore=1900-01-01`).expect(400),
        ),
      ).toBe('VALIDATION_FAILED');
    });
  });
});
