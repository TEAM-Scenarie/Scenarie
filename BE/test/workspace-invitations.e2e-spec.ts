// 워크스페이스·초대 묶음 e2e 테스트.
//   1) OWNER 넘기기  2) 워크스페이스 활동 기록  3) 초대 상태 필터·페이지  4) 일괄 초대·재발송 간격
//   5) 초대 권한을 잃은 사람이 보낸 대기 중 초대 정리 (내보내기·나가기·강등·담당자 해제·탈퇴)
//   6) 초대를 보내는 도중 보내는 사람의 권한이 바뀌거나 워크스페이스가 삭제될 때
//   7) 초대 메일 작업 큐 (작업에 토큰이 없음, 워커가 발급한 링크, 다시 보내기, 큐에 넣지 못할 때)
// 실제 앱·DB·작업 큐로 실행하고, 메일 발송만 가짜로 바꾼다.
// 초대 메일은 작업 큐를 거쳐 워커가 보내므로(domains/invitations/invitation-mail.worker.ts) 응답 직후에는 아직 오지 않았을 수 있다.
// 그래서 메일을 확인할 때는 waitForInviteMail로 기다리고, "보내지 않았다"를 확인할 때는 waitForQueueIdle로 남은 작업이 없을 때까지 기다린다.
// 실행: npm run test:e2e   (MySQL 필요)
import { getQueueToken } from '@nestjs/bullmq';
import { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { PrismaClient } from '../src/generated/prisma/client';
import { prismaAdapter } from '../src/core/infra/prisma/prisma.service';
import { ThrottlerStorage, ThrottlerStorageService } from '@nestjs/throttler';
import { Queue } from 'bullmq';
import request, { Response } from 'supertest';
import type { App } from 'supertest/types';
import { sha256 } from '../src/core/common/utils/crypto';
import { Mail, MailService } from '../src/core/infra/mail/mail.service';
import { PrismaService } from '../src/core/infra/prisma/prisma.service';
import { INVITATION_MAIL_QUEUE, InvitationMailJobData } from '../src/core/infra/queue/queues';
import { AuthService } from '../src/domains/auth/auth.service';
import { InvitationService } from '../src/domains/invitations/invitation.service';
import { AccessService } from '../src/domains/workspaces/access.service';
import { waitUntilBlocked } from './lock-wait';

// 재발송 간격 테스트는 60초를 기준으로 기대값을 적는다 (61초 전으로 돌려 두면 다시 보낼 수 있고, 그 안이면 429).
// 개발자 .env에 다른 값(0이면 제한 없음, 300이면 61초로는 부족)이 있어도 같은 결과가 나오도록 여기서 정해 둔다.
process.env.INVITATION_RESEND_INTERVAL_SECONDS = '60';

const run = Date.now();
const email = (name: string) => `wsi-${name}.${run}@example.com`;
let seq = 0;
const publicId = () => `01WSI${String(run).slice(-12)}${String(++seq).padStart(9, '0')}`;

describe('워크스페이스·초대 (e2e)', () => {
  let app: NestExpressApplication;
  let http: App;
  let prisma: PrismaService;
  let auth: AuthService;
  const sentTo: string[] = [];
  const mails: Mail[] = [];
  // 이 주소로 메일을 보내기 직전에 한 번 실행할 동작 (보내는 도중에 다른 일이 일어나는 상황 확인용)
  const onSend = new Map<string, () => Promise<unknown>>();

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

    jest.spyOn(MailService.prototype, 'send').mockImplementation(async (mail: Mail) => {
      const hook = onSend.get(mail.to);
      if (hook) {
        onSend.delete(mail.to);
        await hook();
      }
      sentTo.push(mail.to);
      mails.push(mail);
    });
  });

  afterAll(async () => {
    jest.restoreAllMocks();
    await app?.close();
  });

  // ---------- 도우미 ----------

  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const inviteQueue = () =>
    app.get<Queue<InvitationMailJobData>>(getQueueToken(INVITATION_MAIL_QUEUE));

  /** 이 주소로 온 초대 메일 (보낸 순서대로) */
  const inviteMailsTo = (to: string) =>
    mails.filter((m) => m.to === to && m.text.includes('/invitations/'));
  /** 초대 메일 본문의 링크 {APP_WEB_URL}/invitations/<token> 에서 토큰을 꺼낸다 */
  const tokenOf = (m: Mail) => m.text.match(/\/invitations\/([A-Za-z0-9_-]+)/)![1];

  /** 이 주소로 온 초대 메일이 count통이 될 때까지 기다린 뒤 마지막 메일의 링크 토큰을 돌려준다 */
  const waitForInviteMail = async (to: string, count = 1, timeoutMs = 5000) => {
    const deadline = Date.now() + timeoutMs;
    while (inviteMailsTo(to).length < count) {
      if (Date.now() > deadline) throw new Error(`초대 메일이 오지 않음: ${to} (${count}통째)`);
      await sleep(25);
    }
    return tokenOf(inviteMailsTo(to)[count - 1]);
  };

  /**
   * 초대 메일 큐에 처리할 작업이 남지 않을 때까지 기다린다.
   * "메일이 가지 않았다"를 확인하기 전에 부른다. 작업이 아직 처리 전이면 확인이 의미 없이 통과하기 때문이다.
   * (워커는 메일을 보낸 뒤에 작업을 끝내므로, 작업이 없으면 보낼 메일은 이미 mails에 들어와 있다)
   */
  const waitForQueueIdle = async (timeoutMs = 5000) => {
    const queue = inviteQueue();
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const counts = await queue.getJobCounts(
        'waiting',
        'active',
        'delayed',
        'prioritized',
        'paused',
        'waiting-children',
      );
      if (Object.values(counts).every((n) => n === 0)) return;
      if (Date.now() > deadline)
        throw new Error(`초대 메일 작업이 끝나지 않음: ${JSON.stringify(counts)}`);
      await sleep(25);
    }
  };

  /** 워커가 작업을 꺼내지 못하게 큐를 멈춘 채 fn을 실행한다 (워커가 처리하기 전의 상태를 보거나 바꾸기 위해) */
  const whileQueuePaused = async <T>(fn: () => Promise<T>): Promise<T> => {
    const queue = inviteQueue();
    await queue.pause();
    try {
      return await fn();
    } finally {
      await queue.resume();
    }
  };

  const createUser = (name: string) =>
    prisma.user.create({
      data: { publicId: publicId(), email: email(name), name, emailVerifiedAt: new Date() },
    });

  /** 로그인 API(분당 5회 제한)를 거치지 않고 Access Token을 만든다 */
  const accessOf = async (userId: bigint) => {
    const user = await prisma.user.findUniqueOrThrow({ where: { id: userId } });
    return (await auth.startSession(user, {})).accessToken;
  };

  type Method = 'get' | 'post' | 'patch' | 'delete';
  const call = (method: Method, token: string, path: string, body?: object) => {
    const req = request(http)[method](`/api/v1${path}`).set('Authorization', `Bearer ${token}`);
    return body ? req.send(body) : req;
  };

  /** OWNER가 워크스페이스를 만들고, members를 주어진 역할로 넣는다 */
  const createWorkspace = async (
    ownerToken: string,
    members: { userId: bigint; role: 'OWNER' | 'MANAGER' | 'MEMBER' }[] = [],
  ) => {
    const res = await call('post', ownerToken, '/workspaces', {
      name: 'inv-ws',
      businessType: 'AGENCY',
    }).expect(201);
    const wid = (res.body as { data: { id: string } }).data.id;
    const ws = await prisma.workspace.findUniqueOrThrow({ where: { publicId: wid } });
    for (const m of members) {
      await prisma.workspaceMember.create({
        data: { workspaceId: ws.id, userId: m.userId, role: m.role },
      });
    }
    return { wid, workspaceId: ws.id };
  };

  const createProject = async (token: string, wid: string, assigneeIds: string[] = []) => {
    const res = await call('post', token, `/workspaces/${wid}/projects`, {
      title: '촬영 건',
      clientName: '광고주',
      assigneeIds,
    }).expect(201);
    const pid = (res.body as { data: { id: string } }).data.id;
    const p = await prisma.project.findUniqueOrThrow({ where: { publicId: pid } });
    return { pid, projectId: p.id };
  };

  const inviteMember = async (token: string, wid: string, to: string, role = 'MEMBER') => {
    const res = await call('post', token, `/workspaces/${wid}/invitations`, {
      email: to,
      role,
    }).expect(201);
    return (res.body as { data: { id: string } }).data.id;
  };

  const inviteClient = async (token: string, pid: string, to: string) => {
    const res = await call('post', token, `/projects/${pid}/clients/invitations`, {
      email: to,
    }).expect(201);
    return (res.body as { data: { id: string } }).data.id;
  };

  const statusOf = async (iid: string) =>
    (await prisma.invitation.findUniqueOrThrow({ where: { publicId: iid } })).status;

  const errorOf = (res: Response) =>
    (res.body as { error: { code: string; details: unknown[] } }).error;

  /** 자동 정리로 남은 invitation.revoked 기록의 reason 목록 */
  const revokeReasons = async (workspaceId: bigint) =>
    (
      await prisma.activityLog.findMany({
        where: { workspaceId, action: 'invitation.revoked' },
        orderBy: { id: 'asc' },
      })
    ).map((a) => (a.payload as { reason?: string }).reason);

  // ---------- 1) OWNER 넘기기 ----------

  describe('OWNER 넘기기', () => {
    it('한 번에 대상은 OWNER, 나는 MANAGER가 되고 활동 기록은 하나만 남는다', async () => {
      const owner = await createUser('tr-owner');
      const next = await createUser('tr-next');
      const ownerToken = await accessOf(owner.id);
      const { wid, workspaceId } = await createWorkspace(ownerToken, [
        { userId: next.id, role: 'MEMBER' },
      ]);

      const res = await call('post', ownerToken, `/workspaces/${wid}/transfer-ownership`, {
        userId: next.publicId,
      }).expect(200);
      const body = res.body as {
        data: { owner: { userId: string; role: string }; me: { role: string } | null };
      };
      expect(body.data.owner).toMatchObject({ userId: next.publicId, role: 'OWNER' });
      expect(body.data.me?.role).toBe('MANAGER');

      const roles = await prisma.workspaceMember.findMany({ where: { workspaceId } });
      expect(roles.map((m) => [m.userId, m.role]).sort()).toEqual(
        [
          [owner.id, 'MANAGER'],
          [next.id, 'OWNER'],
        ].sort(),
      );
      const logs = await prisma.activityLog.findMany({
        where: {
          workspaceId,
          action: { in: ['workspace.ownership_transferred', 'member.role_changed'] },
        },
      });
      expect(logs).toHaveLength(1);
      expect(logs[0].action).toBe('workspace.ownership_transferred');
      // 두 사람 모두 공개 ID와 기록 시점의 이름을 남긴다 (나간 사람도 기록에서 누구였는지 보이게)
      expect(logs[0].payload).toEqual({
        userId: next.publicId,
        name: 'tr-next',
        before: { role: 'MEMBER' },
        previousOwner: { userId: owner.publicId, name: 'tr-owner', role: 'MANAGER', left: false },
      });

      // 이제 OWNER가 아니므로 다시 넘길 수 없다
      const again = await call('post', ownerToken, `/workspaces/${wid}/transfer-ownership`, {
        userId: next.publicId,
      });
      expect(again.status).toBe(403);
    });

    it('나가기를 고르면 멤버에서 빠지고, 내가 보낸 대기 중 초대가 취소된다', async () => {
      const owner = await createUser('trl-owner');
      const next = await createUser('trl-next');
      const ownerToken = await accessOf(owner.id);
      const { wid, workspaceId } = await createWorkspace(ownerToken, [
        { userId: next.id, role: 'MANAGER' },
      ]);
      const iid = await inviteMember(ownerToken, wid, email('trl-invitee'));

      const res = await call('post', ownerToken, `/workspaces/${wid}/transfer-ownership`, {
        userId: next.publicId,
        myNextRole: 'LEAVE',
      }).expect(200);
      expect((res.body as { data: { me: unknown } }).data.me).toBeNull();

      expect(
        await prisma.workspaceMember.findFirst({ where: { workspaceId, userId: owner.id } }),
      ).toBeNull();
      expect(await statusOf(iid)).toBe('REVOKED');
      expect(await revokeReasons(workspaceId)).toEqual(['inviter_left']);
    });

    it('MEMBER로 내려가면 내가 보낸 워크스페이스 초대가 취소된다', async () => {
      const owner = await createUser('trm-owner');
      const next = await createUser('trm-next');
      const ownerToken = await accessOf(owner.id);
      const { wid, workspaceId } = await createWorkspace(ownerToken, [
        { userId: next.id, role: 'MEMBER' },
      ]);
      const iid = await inviteMember(ownerToken, wid, email('trm-invitee'));

      await call('post', ownerToken, `/workspaces/${wid}/transfer-ownership`, {
        userId: next.publicId,
        myNextRole: 'MEMBER',
      }).expect(200);
      expect(await statusOf(iid)).toBe('REVOKED');
      expect(await revokeReasons(workspaceId)).toEqual(['inviter_demoted']);
    });

    it('나에게 넘기면 400, 멤버가 아니면 404, OWNER가 아니면 403, 잘못된 myNextRole은 400', async () => {
      const owner = await createUser('tre-owner');
      const manager = await createUser('tre-manager');
      const outsider = await createUser('tre-outsider');
      const ownerToken = await accessOf(owner.id);
      const { wid } = await createWorkspace(ownerToken, [{ userId: manager.id, role: 'MANAGER' }]);
      const path = `/workspaces/${wid}/transfer-ownership`;

      const self = await call('post', ownerToken, path, { userId: owner.publicId });
      expect(self.status).toBe(400);
      const notMember = await call('post', ownerToken, path, { userId: outsider.publicId });
      expect(notMember.status).toBe(404);
      const byManager = await call('post', await accessOf(manager.id), path, {
        userId: owner.publicId,
      });
      expect(byManager.status).toBe(403);
      const badOption = await call('post', ownerToken, path, {
        userId: manager.publicId,
        myNextRole: 'OWNER',
      });
      expect(badOption.status).toBe(400);
      // null은 "안 보냄"이 아니라 잘못된 값으로 본다 (기본값 MANAGER로 바꾸지 않고 400)
      const nullOption = await call('post', ownerToken, path, {
        userId: manager.publicId,
        myNextRole: null,
      });
      expect(nullOption.status).toBe(400);
      expect(errorOf(nullOption).code).toBe('VALIDATION_FAILED');
      const roles = await prisma.workspaceMember.findMany({
        where: { workspace: { publicId: wid } },
        orderBy: { userId: 'asc' },
        select: { userId: true, role: true },
      });
      expect(roles).toEqual([
        { userId: owner.id, role: 'OWNER' },
        { userId: manager.id, role: 'MANAGER' },
      ]);
    });
  });

  // ---------- 2) 워크스페이스 활동 기록 ----------

  describe('워크스페이스 활동 기록', () => {
    it('MANAGER는 워크스페이스·프로젝트 활동을 함께 보고, 범위·action·기간으로 거를 수 있다', async () => {
      const owner = await createUser('act-owner');
      const manager = await createUser('act-manager');
      const member = await createUser('act-member');
      const ownerToken = await accessOf(owner.id);
      const { wid } = await createWorkspace(ownerToken, [
        { userId: manager.id, role: 'MANAGER' },
        { userId: member.id, role: 'MEMBER' },
      ]);
      const { pid } = await createProject(ownerToken, wid);
      await call('patch', ownerToken, `/workspaces/${wid}/members/${member.publicId}`, {
        role: 'MANAGER',
      }).expect(200);
      const managerToken = await accessOf(manager.id);
      const base = `/workspaces/${wid}/activities`;

      type Item = {
        action: string;
        createdAt: string;
        project: { id: string; title: string } | null;
      };
      const list = async (query = '') => {
        const res = await call('get', managerToken, `${base}${query}`).expect(200);
        return res.body as { data: Item[]; meta: { page: number; size: number; total: number } };
      };

      const all = await list();
      // 최신부터: 역할 변경 → 프로젝트 생성 → 워크스페이스 생성 (체험판은 계정의 요금제라 작업실 활동 기록에 남지 않는다)
      expect(all.data.map((a) => a.action)).toEqual([
        'member.role_changed',
        'project.created',
        'workspace.created',
      ]);
      expect(all.meta).toEqual({ page: 1, size: 20, total: 3 });
      expect(all.data[1].project).toEqual({ id: pid, title: '촬영 건' });
      expect(all.data[0].project).toBeNull();

      expect((await list('?scope=workspace')).data.map((a) => a.action)).toEqual([
        'member.role_changed',
        'workspace.created',
      ]);
      expect((await list('?scope=project')).data.map((a) => a.action)).toEqual(['project.created']);
      expect((await list('?action=member.*')).data.map((a) => a.action)).toEqual([
        'member.role_changed',
      ]);
      expect((await list('?action=workspace.created')).meta.total).toBe(1);
      expect((await list('?size=1&page=2')).data.map((a) => a.action)).toEqual(['project.created']);
      // 기간: 기록이 남은 날(한국 날짜)이 포함되면 보이고, 그다음 날부터면 비어 있다.
      //   날짜는 지금 시계가 아니라 기록에 남은 시각에서 구한다. 테스트 도중 한국 자정이 지나도
      //   (기록은 어제 날짜, 지금 시계는 오늘) 기대값이 흔들리지 않게 하려는 것이다.
      const kstDate = (iso: string, plusDays = 0) =>
        new Date(Date.parse(iso) + 9 * 3600_000 + plusDays * 86_400_000).toISOString().slice(0, 10);
      const first = kstDate(all.data[all.data.length - 1].createdAt); // 가장 오래된 기록의 날짜
      const last = kstDate(all.data[0].createdAt); // 가장 최근 기록의 날짜
      const dayAfter = kstDate(all.data[0].createdAt, 1);
      expect((await list(`?from=${first}&to=${last}`)).meta.total).toBe(3);
      expect((await list(`?from=${dayAfter}`)).meta.total).toBe(0);

      // 잘못된 값
      expect((await call('get', managerToken, `${base}?from=${dayAfter}&to=${last}`)).status).toBe(
        400,
      );
      expect((await call('get', managerToken, `${base}?action=member`)).status).toBe(400);
      expect((await call('get', managerToken, `${base}?scope=client`)).status).toBe(400);
      expect((await call('get', managerToken, `${base}?from=2026-02-30`)).status).toBe(400);
    });

    it('워크스페이스 수정은 바뀐 필드만 기록하고, 바뀐 것이 없으면 기록하지 않는다', async () => {
      const owner = await createUser('act-upd-owner');
      const ownerToken = await accessOf(owner.id);
      const { wid, workspaceId } = await createWorkspace(ownerToken);
      const path = `/workspaces/${wid}`;
      const updates = () =>
        prisma.activityLog.findMany({
          where: { workspaceId, action: 'workspace.updated' },
          orderBy: { id: 'asc' },
          select: { payload: true },
        });

      // 빈 요청과 지금과 같은 값(폼 전체 재전송)은 현재 상태를 돌려주고 기록을 남기지 않는다
      const empty = await call('patch', ownerToken, path, {}).expect(200);
      expect(empty.body).toMatchObject({
        data: { id: wid, name: 'inv-ws', businessType: 'AGENCY', myRole: 'OWNER', memberCount: 1 },
      });
      await call('patch', ownerToken, path, { name: 'inv-ws', businessType: 'AGENCY' }).expect(200);
      expect(await updates()).toEqual([]);

      // 하나만 바뀌면 그 필드만 before·after에 들어간다
      const renamed = await call('patch', ownerToken, path, {
        name: 'inv-ws-renamed',
        businessType: 'AGENCY',
      }).expect(200);
      expect(renamed.body).toMatchObject({
        data: { name: 'inv-ws-renamed', businessType: 'AGENCY' },
      });
      await call('patch', ownerToken, path, { businessType: 'STUDIO' }).expect(200);
      expect((await updates()).map((u) => u.payload)).toEqual([
        { before: { name: 'inv-ws' }, after: { name: 'inv-ws-renamed' } },
        { before: { businessType: 'AGENCY' }, after: { businessType: 'STUDIO' } },
      ]);
      const ws = await prisma.workspace.findUniqueOrThrow({ where: { id: workspaceId } });
      expect([ws.name, ws.businessType]).toEqual(['inv-ws-renamed', 'STUDIO']);
    });

    it('MEMBER는 403, 멤버가 아니면 404', async () => {
      const owner = await createUser('actp-owner');
      const member = await createUser('actp-member');
      const outsider = await createUser('actp-outsider');
      const ownerToken = await accessOf(owner.id);
      const { wid } = await createWorkspace(ownerToken, [{ userId: member.id, role: 'MEMBER' }]);

      const byMember = await call(
        'get',
        await accessOf(member.id),
        `/workspaces/${wid}/activities`,
      );
      expect(byMember.status).toBe(403);
      const byOutsider = await call(
        'get',
        await accessOf(outsider.id),
        `/workspaces/${wid}/activities`,
      );
      expect(byOutsider.status).toBe(404);
    });
  });

  // ---------- 3) 초대 상태 필터 ----------

  describe('초대 목록 상태 필터·페이지', () => {
    it('기본은 대기 중만, ?status=로 수락·거절·만료·취소 이력을 본다', async () => {
      const owner = await createUser('st-owner');
      const decliner = await createUser('st-decliner');
      const accepter = await createUser('st-accepter');
      const ownerToken = await accessOf(owner.id);
      const { wid } = await createWorkspace(ownerToken);

      const pending = await inviteMember(ownerToken, wid, email('st-pending'));
      const expired = await inviteMember(ownerToken, wid, email('st-expired'));
      const revoked = await inviteMember(ownerToken, wid, email('st-revoked'));
      const declined = await inviteMember(ownerToken, wid, decliner.email);
      const accepted = await inviteMember(ownerToken, wid, accepter.email);

      await prisma.invitation.update({
        where: { publicId: expired },
        data: { expiresAt: new Date(Date.now() - 1000) },
      });
      await call('delete', ownerToken, `/workspaces/${wid}/invitations/${revoked}`).expect(204);
      await call('post', await accessOf(decliner.id), `/me/invitations/${declined}/decline`).expect(
        204,
      );
      await call('post', await accessOf(accepter.id), `/me/invitations/${accepted}/accept`).expect(
        200,
      );

      type Inv = { id: string; status: string };
      const list = async (query = '') => {
        const res = await call('get', ownerToken, `/workspaces/${wid}/invitations${query}`).expect(
          200,
        );
        return res.body as { data: Inv[]; meta: { total: number } };
      };
      const ids = (r: { data: Inv[] }) => r.data.map((i) => [i.id, i.status]);

      expect(ids(await list())).toEqual([[pending, 'PENDING']]);
      expect(ids(await list('?status=PENDING'))).toEqual([[pending, 'PENDING']]);
      expect(ids(await list('?status=EXPIRED'))).toEqual([[expired, 'EXPIRED']]);
      expect(ids(await list('?status=REVOKED'))).toEqual([[revoked, 'REVOKED']]);
      expect(ids(await list('?status=DECLINED'))).toEqual([[declined, 'DECLINED']]);
      expect(ids(await list('?status=ACCEPTED'))).toEqual([[accepted, 'ACCEPTED']]);
      expect((await list()).meta.total).toBe(1);

      const bad = await call('get', ownerToken, `/workspaces/${wid}/invitations?status=ALL`);
      expect(bad.status).toBe(400);
    });

    it('만료된 초대는 같은 이메일로 다시 초대해도 EXPIRED 이력으로 남고, 유효한 대기 초대만 교체된다', async () => {
      const owner = await createUser('st-reinvite-owner');
      const ownerToken = await accessOf(owner.id);
      const { wid, workspaceId } = await createWorkspace(ownerToken);
      const { pid } = await createProject(ownerToken, wid);
      const to = email('st-reinvite');

      // 워크스페이스 초대 하나는 만료시키고, 광고주 초대 하나는 유효한 채로 둔다
      const expired = await inviteMember(ownerToken, wid, to);
      await prisma.invitation.update({
        where: { publicId: expired },
        data: {
          expiresAt: new Date(Date.now() - 1000),
          createdAt: new Date(Date.now() - 8 * 24 * 60 * 60 * 1000),
        },
      });
      const clientTo = email('st-reinvite-client');
      const validClient = await inviteClient(ownerToken, pid, clientTo);
      // 재발송 간격만 지난 것처럼 만든다 (만료는 아님)
      await prisma.invitation.update({
        where: { publicId: validClient },
        data: { createdAt: new Date(Date.now() - 61_000) },
      });

      const again = await inviteMember(ownerToken, wid, to);
      const againClient = await inviteClient(ownerToken, pid, clientTo);
      // 이전 대기 초대는 새 초대의 메일이 나간 뒤에 교체되므로, 워커가 작업을 모두 끝낼 때까지 기다린다
      await waitForQueueIdle();

      type Inv = { id: string; status: string };
      const list = async (base: string, query = '') => {
        const res = await call('get', ownerToken, `${base}${query}`).expect(200);
        return (res.body as { data: Inv[] }).data.map((i) => [i.id, i.status]);
      };
      const wsBase = `/workspaces/${wid}/invitations`;
      expect(await list(wsBase)).toEqual([[again, 'PENDING']]);
      expect(await list(wsBase, '?status=EXPIRED')).toEqual([[expired, 'EXPIRED']]);
      expect(await list(wsBase, '?status=REVOKED')).toEqual([]);
      expect(await statusOf(expired)).toBe('PENDING'); // DB 값은 그대로

      // 아직 유효했던 대기 초대는 기존처럼 새 초대로 교체된다
      const clientBase = `/projects/${pid}/clients/invitations`;
      expect(await list(clientBase)).toEqual([[againClient, 'PENDING']]);
      expect(await list(clientBase, '?status=REVOKED')).toEqual([[validClient, 'REVOKED']]);
      // 교체는 활동 기록을 따로 남기지 않는다 (새 초대의 invitation.created만 남는다)
      expect(
        await prisma.activityLog.count({ where: { workspaceId, action: 'invitation.revoked' } }),
      ).toBe(0);
    });

    it('광고주 초대 목록도 같은 필터와 페이지를 쓴다', async () => {
      const owner = await createUser('stc-owner');
      const ownerToken = await accessOf(owner.id);
      const { wid } = await createWorkspace(ownerToken);
      const { pid } = await createProject(ownerToken, wid);

      const first = await inviteClient(ownerToken, pid, email('stc-a'));
      const second = await inviteClient(ownerToken, pid, email('stc-b'));
      await call('delete', ownerToken, `/projects/${pid}/clients/invitations/${first}`).expect(204);

      const base = `/projects/${pid}/clients/invitations`;
      const pendingRes = await call('get', ownerToken, base).expect(200);
      expect(pendingRes.body).toMatchObject({
        data: [{ id: second, status: 'PENDING', type: 'PROJECT_CLIENT' }],
        meta: { page: 1, size: 20, total: 1 },
      });
      const revokedRes = await call('get', ownerToken, `${base}?status=REVOKED&size=1`).expect(200);
      expect(revokedRes.body).toMatchObject({
        data: [{ id: first, status: 'REVOKED' }],
        meta: { page: 1, size: 1, total: 1 },
      });
    });
  });

  // ---------- 4) 일괄 초대·재발송 간격 ----------

  describe('일괄 초대와 재발송 간격', () => {
    it('건별 결과를 요청 순서대로 돌려주고, 메일 작업을 넣지 못한 이메일은 MAIL_FAILED이며 초대가 남지 않는다', async () => {
      const owner = await createUser('bulk-owner');
      const existing = await createUser('bulk-existing');
      const ownerToken = await accessOf(owner.id);
      const { wid, workspaceId } = await createWorkspace(ownerToken, [
        { userId: existing.id, role: 'MEMBER' },
      ]);
      const ok = email('bulk-ok');
      const broken = email('bulk-broken');

      // broken 앞으로 만든 초대의 메일 작업만 큐에 넣지 못한 것으로 만든다 (Redis에 연결할 수 없을 때와 같은 오류)
      const queue = inviteQueue();
      const add = queue.add.bind(queue);
      const addSpy = jest
        .spyOn(queue, 'add')
        .mockImplementation(async (name, data: InvitationMailJobData, opts) => {
          const inv = await prisma.invitation.findUnique({
            where: { publicId: data.invitationId },
          });
          if (inv?.email === broken) throw new Error('Connection is closed.');
          return add(name, data, opts);
        });
      let res: Response;
      try {
        res = await call('post', ownerToken, `/workspaces/${wid}/invitations/bulk`, {
          emails: [` ${ok.toUpperCase()} `, 'nope', ok, existing.email, broken],
          role: 'MANAGER',
        }).expect(200);
      } finally {
        addSpy.mockRestore();
      }
      type Item = {
        input: string;
        email: string;
        result: string;
        invitation: { id: string; role: string } | null;
      };
      const body = res.body as { data: { results: Item[]; counts: Record<string, number> } };
      expect(body.data.results.map((r) => [r.email, r.result])).toEqual([
        [ok, 'INVITED'],
        ['nope', 'INVALID_EMAIL'],
        [ok, 'DUPLICATE'],
        [existing.email, 'ALREADY_MEMBER'],
        [broken, 'MAIL_FAILED'],
      ]);
      expect(body.data.results[0].input).toBe(` ${ok.toUpperCase()} `);
      expect(body.data.results[0].invitation?.role).toBe('MANAGER');
      // 큐에 넣지 못한 초대는 지워졌으므로 invitation은 null
      expect(body.data.results[4].invitation).toBeNull();
      expect(body.data.counts).toEqual({
        INVITED: 1,
        MAIL_FAILED: 1,
        ALREADY_MEMBER: 1,
        INVALID_EMAIL: 1,
        DUPLICATE: 1,
        RATE_LIMITED: 0,
        EMPTY: 0,
      });
      await waitForInviteMail(ok);
      await waitForQueueIdle();
      expect(sentTo).not.toContain(broken);
      // 큐에 넣지 못한 초대는 생성 기록과 함께 지워진다 (메일이 나가지 않은 초대가 대기 중으로 남지 않게)
      expect(await prisma.invitation.count({ where: { workspaceId, email: broken } })).toBe(0);
      expect(
        await prisma.activityLog.count({ where: { workspaceId, action: 'invitation.created' } }),
      ).toBe(1);
      // 지운 초대는 재발송 간격에 세지 않으므로 바로 다시 보낼 수 있다
      await call('post', ownerToken, `/workspaces/${wid}/invitations`, {
        email: broken,
        role: 'MEMBER',
      }).expect(201);
      await waitForInviteMail(broken);

      // 방금 보낸 이메일은 단일 초대로도, 일괄 초대로도 바로 다시 보낼 수 없다
      const single = await call('post', ownerToken, `/workspaces/${wid}/invitations`, {
        email: ok,
        role: 'MEMBER',
      });
      expect(single.status).toBe(429);
      expect(errorOf(single).code).toBe('TOO_MANY_REQUESTS');
      const wait = (errorOf(single).details[0] as { retryAfterSeconds: number }).retryAfterSeconds;
      expect(wait).toBeGreaterThan(0);
      expect(wait).toBeLessThanOrEqual(60);

      const again = await call('post', ownerToken, `/workspaces/${wid}/invitations/bulk`, {
        emails: [ok, email('bulk-new')],
        role: 'MEMBER',
      }).expect(200);
      const againItems = (
        again.body as { data: { results: (Item & { retryAfterSeconds?: number })[] } }
      ).data.results;
      expect(againItems.map((r) => r.result)).toEqual(['RATE_LIMITED', 'INVITED']);
      expect(againItems[0].retryAfterSeconds).toBeGreaterThan(0);

      // 간격이 지나면 다시 보낼 수 있고, 새 초대의 메일이 나가면 이전 초대는 교체(REVOKED)된다
      await prisma.invitation.updateMany({
        where: { workspaceId, email: ok },
        data: { createdAt: new Date(Date.now() - 61_000) },
      });
      await call('post', ownerToken, `/workspaces/${wid}/invitations`, {
        email: ok,
        role: 'MEMBER',
      }).expect(201);
      await waitForQueueIdle();
      const byEmail = await prisma.invitation.findMany({
        where: { workspaceId, email: ok },
        orderBy: { id: 'asc' },
      });
      expect(byEmail.map((i) => i.status)).toEqual(['REVOKED', 'PENDING']);
    });

    it('같은 워크스페이스라면 광고주 초대도 같은 이메일 재발송 간격을 따른다', async () => {
      const owner = await createUser('rl-owner');
      const ownerToken = await accessOf(owner.id);
      const { wid } = await createWorkspace(ownerToken);
      const { pid } = await createProject(ownerToken, wid);
      const to = email('rl-target');

      await inviteMember(ownerToken, wid, to);
      const res = await call('post', ownerToken, `/projects/${pid}/clients/invitations`, {
        email: to,
      });
      expect(res.status).toBe(429);
    });

    it('이메일 배열이 비었거나 20개를 넘으면 400, MEMBER는 403', async () => {
      const owner = await createUser('bv-owner');
      const member = await createUser('bv-member');
      const ownerToken = await accessOf(owner.id);
      const { wid } = await createWorkspace(ownerToken, [{ userId: member.id, role: 'MEMBER' }]);
      const path = `/workspaces/${wid}/invitations/bulk`;

      expect((await call('post', ownerToken, path, { emails: [], role: 'MEMBER' })).status).toBe(
        400,
      );
      const many = Array.from({ length: 21 }, (_, i) => email(`bv-${i}`));
      expect((await call('post', ownerToken, path, { emails: many, role: 'MEMBER' })).status).toBe(
        400,
      );
      expect(
        (await call('post', ownerToken, path, { emails: [email('bv-x')], role: 'OWNER' })).status,
      ).toBe(400);
      const byMember = await call('post', await accessOf(member.id), path, {
        emails: [email('bv-y')],
        role: 'MEMBER',
      });
      expect(byMember.status).toBe(403);
    });
  });

  // ---------- 5) 보낸 대기 중 초대 정리 ----------

  describe('초대 권한을 잃은 사람이 보낸 대기 중 초대 정리', () => {
    it('내보내면 그 사람이 보낸 워크스페이스·광고주 초대가 취소되고, 만료된 초대와 다른 사람의 초대는 그대로다', async () => {
      const owner = await createUser('cl-owner');
      const manager = await createUser('cl-manager');
      const ownerToken = await accessOf(owner.id);
      const { wid, workspaceId } = await createWorkspace(ownerToken, [
        { userId: manager.id, role: 'MANAGER' },
      ]);
      const { pid } = await createProject(ownerToken, wid);
      const managerToken = await accessOf(manager.id);

      const wsInvite = await inviteMember(managerToken, wid, email('cl-ws'), 'MANAGER');
      const clientInvite = await inviteClient(managerToken, pid, email('cl-client'));
      const expiredInvite = await inviteMember(managerToken, wid, email('cl-expired'));
      await prisma.invitation.update({
        where: { publicId: expiredInvite },
        data: { expiresAt: new Date(Date.now() - 1000) },
      });
      const ownersInvite = await inviteMember(ownerToken, wid, email('cl-owners'));

      await call('delete', ownerToken, `/workspaces/${wid}/members/${manager.publicId}`).expect(
        204,
      );

      expect(await statusOf(wsInvite)).toBe('REVOKED');
      expect(await statusOf(clientInvite)).toBe('REVOKED');
      expect(await statusOf(expiredInvite)).toBe('PENDING'); // 만료로 보이는 이력은 바꾸지 않는다
      expect(await statusOf(ownersInvite)).toBe('PENDING');
      expect(await revokeReasons(workspaceId)).toEqual(['inviter_removed', 'inviter_removed']);
      // 광고주 초대 정리는 프로젝트 활동에도 남는다 (팀 내부 활동)
      const clientLog = await prisma.activityLog.findFirstOrThrow({
        where: { workspaceId, action: 'invitation.revoked', projectId: { not: null } },
      });
      expect(clientLog.actorId).toBe(owner.id);

      // 정리된 초대 링크로는 수락할 수 없다
      const iv = await prisma.invitation.findUniqueOrThrow({ where: { publicId: wsInvite } });
      expect(iv.status).toBe('REVOKED');
    });

    it('스스로 나가도 보낸 초대가 취소된다 (reason: inviter_left)', async () => {
      const owner = await createUser('cll-owner');
      const manager = await createUser('cll-manager');
      const ownerToken = await accessOf(owner.id);
      const { wid, workspaceId } = await createWorkspace(ownerToken, [
        { userId: manager.id, role: 'MANAGER' },
      ]);
      const managerToken = await accessOf(manager.id);
      const iid = await inviteMember(managerToken, wid, email('cll-ws'));

      await call('delete', managerToken, `/workspaces/${wid}/members/${manager.publicId}`).expect(
        204,
      );
      expect(await statusOf(iid)).toBe('REVOKED');
      expect(await revokeReasons(workspaceId)).toEqual(['inviter_left']);
    });

    it('MEMBER로 강등하면 워크스페이스 초대와 담당이 아닌 프로젝트의 광고주 초대만 취소된다', async () => {
      const owner = await createUser('cld-owner');
      const manager = await createUser('cld-manager');
      const ownerToken = await accessOf(owner.id);
      const { wid, workspaceId } = await createWorkspace(ownerToken, [
        { userId: manager.id, role: 'MANAGER' },
      ]);
      const assigned = await createProject(ownerToken, wid, [manager.publicId]);
      const other = await createProject(ownerToken, wid);
      const managerToken = await accessOf(manager.id);

      const wsInvite = await inviteMember(managerToken, wid, email('cld-ws'));
      const keep = await inviteClient(managerToken, assigned.pid, email('cld-keep'));
      const drop = await inviteClient(managerToken, other.pid, email('cld-drop'));

      await call('patch', ownerToken, `/workspaces/${wid}/members/${manager.publicId}`, {
        role: 'MEMBER',
      }).expect(200);
      expect(await statusOf(wsInvite)).toBe('REVOKED');
      expect(await statusOf(drop)).toBe('REVOKED');
      expect(await statusOf(keep)).toBe('PENDING');
      expect(await revokeReasons(workspaceId)).toEqual(['inviter_demoted', 'inviter_demoted']);

      // 이어서 담당자에서 해제하면 남아 있던 그 프로젝트의 광고주 초대도 취소된다
      await call(
        'delete',
        ownerToken,
        `/projects/${assigned.pid}/assignees/${manager.publicId}`,
      ).expect(204);
      expect(await statusOf(keep)).toBe('REVOKED');
      expect((await revokeReasons(workspaceId)).at(-1)).toBe('inviter_unassigned');
    });

    it('MANAGER 이상인 담당자를 해제하면 광고주 초대는 그대로다', async () => {
      const owner = await createUser('clu-owner');
      const manager = await createUser('clu-manager');
      const ownerToken = await accessOf(owner.id);
      const { wid } = await createWorkspace(ownerToken, [{ userId: manager.id, role: 'MANAGER' }]);
      const p = await createProject(ownerToken, wid, [manager.publicId]);
      const invite = await inviteClient(await accessOf(manager.id), p.pid, email('clu-client'));

      await call('delete', ownerToken, `/projects/${p.pid}/assignees/${manager.publicId}`).expect(
        204,
      );
      expect(await statusOf(invite)).toBe('PENDING');
    });

    it('회원 탈퇴하면 모든 워크스페이스에서 보낸 대기 중 초대가 취소된다', async () => {
      const ownerA = await createUser('clw-owner-a');
      const ownerB = await createUser('clw-owner-b');
      const leaver = await createUser('clw-leaver');
      const a = await createWorkspace(await accessOf(ownerA.id), [
        { userId: leaver.id, role: 'MANAGER' },
      ]);
      const b = await createWorkspace(await accessOf(ownerB.id), [
        { userId: leaver.id, role: 'MANAGER' },
      ]);
      const leaverToken = await accessOf(leaver.id);
      const inA = await inviteMember(leaverToken, a.wid, email('clw-a'));
      const inB = await inviteMember(leaverToken, b.wid, email('clw-b'));

      await call('delete', leaverToken, '/me').expect(204);

      expect(await statusOf(inA)).toBe('REVOKED');
      expect(await statusOf(inB)).toBe('REVOKED');
      expect(await revokeReasons(a.workspaceId)).toEqual(['inviter_withdrawn']);
      expect(await revokeReasons(b.workspaceId)).toEqual(['inviter_withdrawn']);
    });
  });

  // ---------- 6) 초대를 보내는 도중 보내는 사람의 권한이 바뀔 때 ----------

  describe('초대 발송 중 보내는 사람의 권한 변경', () => {
    /** 이 사람이 보낸 초대의 [이메일, 상태] 목록 */
    const sentBy = async (userId: bigint) =>
      (
        await prisma.invitation.findMany({
          where: { invitedById: userId },
          orderBy: { id: 'asc' },
          select: { email: true, status: true },
        })
      ).map((i) => [i.email, i.status]);

    // 이 이메일의 초대 생성 트랜잭션이 끝난 직후(다음 이메일을 처리하기 전)에 다른 요청을 끼워 넣는다.
    // 일괄 초대는 초대를 모두 만든 뒤 메일 작업을 한꺼번에 넣으므로, 메일 발송 시점(onSend)으로는 "처리 도중"을 만들 수 없다.
    const onCreated = new Map<string, () => Promise<unknown>>();
    let createSpy: jest.SpyInstance | undefined;
    beforeEach(() => {
      type Create = (actorId: bigint, target: { email: string }) => Promise<unknown>;
      const service = app.get<unknown, { create: Create }>(InvitationService);
      const original = service.create.bind(service);
      createSpy = jest.spyOn(service, 'create').mockImplementation(async (actorId, target) => {
        const made = await original(actorId, target);
        const hook = onCreated.get(target.email);
        if (hook) {
          onCreated.delete(target.email);
          await hook();
        }
        return made;
      });
    });
    afterEach(() => {
      createSpy?.mockRestore();
      onCreated.clear();
    });

    it('일괄 초대 도중 내보내지면 남은 이메일은 만들지 않고 404, 앞서 만든 초대는 취소된다', async () => {
      const owner = await createUser('mid-rm-owner');
      const manager = await createUser('mid-rm-manager');
      const ownerToken = await accessOf(owner.id);
      const { wid, workspaceId } = await createWorkspace(ownerToken, [
        { userId: manager.id, role: 'MANAGER' },
      ]);
      const [first, second, third] = ['a', 'b', 'c'].map((n) => email(`mid-rm-${n}`));
      onCreated.set(first, () =>
        call('delete', ownerToken, `/workspaces/${wid}/members/${manager.publicId}`).expect(204),
      );

      const res = await call(
        'post',
        await accessOf(manager.id),
        `/workspaces/${wid}/invitations/bulk`,
        { emails: [first, second, third], role: 'MANAGER' },
      );
      expect(res.status).toBe(404);
      expect(errorOf(res).code).toBe('NOT_FOUND');
      expect(await sentBy(manager.id)).toEqual([[first, 'REVOKED']]);
      // 함께 취소된 초대에는 메일을 보내지 않는다
      await waitForQueueIdle();
      expect(sentTo).not.toContain(first);
      expect(sentTo).not.toContain(second);
      expect(await revokeReasons(workspaceId)).toEqual(['inviter_removed']);
    });

    it('일괄 초대 도중 MEMBER로 강등되면 남은 이메일은 만들지 않고 403', async () => {
      const owner = await createUser('mid-dm-owner');
      const manager = await createUser('mid-dm-manager');
      const ownerToken = await accessOf(owner.id);
      const { wid } = await createWorkspace(ownerToken, [{ userId: manager.id, role: 'MANAGER' }]);
      const [first, second] = ['a', 'b'].map((n) => email(`mid-dm-${n}`));
      onCreated.set(first, () =>
        call('patch', ownerToken, `/workspaces/${wid}/members/${manager.publicId}`, {
          role: 'MEMBER',
        }).expect(200),
      );

      const res = await call(
        'post',
        await accessOf(manager.id),
        `/workspaces/${wid}/invitations/bulk`,
        { emails: [first, second], role: 'MEMBER' },
      );
      expect(res.status).toBe(403);
      expect(errorOf(res).code).toBe('FORBIDDEN');
      expect(await sentBy(manager.id)).toEqual([[first, 'REVOKED']]);
    });

    it('일괄 초대 도중 회원 탈퇴하면 남은 이메일은 만들지 않고 404', async () => {
      const owner = await createUser('mid-wd-owner');
      const manager = await createUser('mid-wd-manager');
      const ownerToken = await accessOf(owner.id);
      const { wid, workspaceId } = await createWorkspace(ownerToken, [
        { userId: manager.id, role: 'MANAGER' },
      ]);
      const managerToken = await accessOf(manager.id);
      const [first, second] = ['a', 'b'].map((n) => email(`mid-wd-${n}`));
      onCreated.set(first, () => call('delete', managerToken, '/me').expect(204));

      const res = await call('post', managerToken, `/workspaces/${wid}/invitations/bulk`, {
        emails: [first, second],
        role: 'MEMBER',
      });
      expect(res.status).toBe(404);
      expect(await sentBy(manager.id)).toEqual([[first, 'REVOKED']]);
      await waitForQueueIdle();
      expect(sentTo).not.toContain(first);
      expect(sentTo).not.toContain(second);
      expect(await revokeReasons(workspaceId)).toEqual(['inviter_withdrawn']);
    });

    it('권한 확인 직후 워크스페이스가 삭제되면 초대를 만들지 않는다 (404)', async () => {
      const owner = await createUser('mid-del-owner');
      const ownerToken = await accessOf(owner.id);
      const { wid } = await createWorkspace(ownerToken);
      const access = app.get(AccessService);
      const original = access.requireWorkspaceRole.bind(access);
      // 첫 호출(초대 요청의 권한 확인)만 바꾼다. 그 안에서 부르는 삭제 요청의 권한 확인은 원래대로 동작한다
      const spy = jest
        .spyOn(access, 'requireWorkspaceRole')
        .mockImplementationOnce(async (...args) => {
          const membership = await original(...args);
          await call('delete', ownerToken, `/workspaces/${wid}`).expect(204);
          return membership;
        });
      try {
        const to = email('mid-del-a');
        const res = await call('post', ownerToken, `/workspaces/${wid}/invitations`, {
          email: to,
          role: 'MEMBER',
        });
        expect(res.status).toBe(404);
        expect(await sentBy(owner.id)).toEqual([]);
        await waitForQueueIdle();
        expect(sentTo).not.toContain(to);
      } finally {
        spy.mockRestore();
      }
    });

    it('광고주 초대 권한 확인 직후 담당자에서 해제되면 초대를 만들지 않는다 (404)', async () => {
      const owner = await createUser('mid-ua-owner');
      const member = await createUser('mid-ua-member');
      const ownerToken = await accessOf(owner.id);
      const { wid } = await createWorkspace(ownerToken, [{ userId: member.id, role: 'MEMBER' }]);
      const { pid } = await createProject(ownerToken, wid, [member.publicId]);
      const memberToken = await accessOf(member.id);

      // 담당자인 MEMBER는 다시 확인해도 그대로 초대할 수 있다
      const kept = await inviteClient(memberToken, pid, email('mid-ua-kept'));
      expect(await statusOf(kept)).toBe('PENDING');

      const access = app.get(AccessService);
      const original = access.requireProject.bind(access);
      const spy = jest.spyOn(access, 'requireProject').mockImplementationOnce(async (...args) => {
        const result = await original(...args);
        await call('delete', ownerToken, `/projects/${pid}/assignees/${member.publicId}`).expect(
          204,
        );
        return result;
      });
      try {
        const to = email('mid-ua-client');
        const res = await call('post', memberToken, `/projects/${pid}/clients/invitations`, {
          email: to,
        });
        expect(res.status).toBe(404);
        expect(await sentBy(member.id)).toEqual([[email('mid-ua-kept'), 'REVOKED']]);
        await waitForQueueIdle();
        expect(sentTo).not.toContain(to);
      } finally {
        spy.mockRestore();
      }
    });
  });

  // ---------- 동시 요청 ----------

  describe('동시 요청', () => {
    it('같은 이메일 초대가 동시에 두 번 오면 한 건만 만들어지고 나머지는 429', async () => {
      const owner = await createUser('cc-owner');
      const ownerToken = await accessOf(owner.id);
      const { wid, workspaceId } = await createWorkspace(ownerToken);
      const to = email('cc-target');

      const statuses = await Promise.all(
        [0, 1].map(() =>
          call('post', ownerToken, `/workspaces/${wid}/invitations`, {
            email: to,
            role: 'MEMBER',
          }).then((r) => r.status),
        ),
      );
      expect(statuses.sort()).toEqual([201, 429]);
      expect(await prisma.invitation.count({ where: { workspaceId, email: to } })).toBe(1);
    });

    it('보낸 사람 내보내기와 그 초대의 수락이 겹쳐도 서버 오류 없이 한쪽 결과로 정리된다', async () => {
      for (let i = 0; i < 3; i++) {
        const owner = await createUser(`race-owner-${i}`);
        const manager = await createUser(`race-manager-${i}`);
        const invitee = await createUser(`race-invitee-${i}`);
        const ownerToken = await accessOf(owner.id);
        const { wid, workspaceId } = await createWorkspace(ownerToken, [
          { userId: manager.id, role: 'MANAGER' },
        ]);
        const iid = await inviteMember(await accessOf(manager.id), wid, invitee.email);
        const inviteeToken = await accessOf(invitee.id);

        const [removed, accepted] = await Promise.all([
          call('delete', ownerToken, `/workspaces/${wid}/members/${manager.publicId}`),
          call('post', inviteeToken, `/me/invitations/${iid}/accept`),
        ]);
        expect(removed.status).toBe(204);
        // 수락이 먼저면 200(초대는 ACCEPTED로 남고 정리 대상에서 빠짐).
        // 정리가 먼저면 404 (수락 전에 이미 취소됐거나, 수락이 초대를 확인한 뒤 취소됨. 목록 경로는 어느 쪽이든 404)
        expect([200, 404]).toContain(accepted.status);
        const status = await statusOf(iid);
        const joined = await prisma.workspaceMember.findFirst({
          where: { workspaceId, userId: invitee.id },
        });
        if (accepted.status === 200) {
          expect(status).toBe('ACCEPTED');
          expect(joined).not.toBeNull();
          expect(await revokeReasons(workspaceId)).toEqual([]);
        } else {
          expect(status).toBe('REVOKED');
          expect(joined).toBeNull();
        }
      }
    });

    it('목록에서 수락·거절할 때 확인 직후 초대가 취소되면 404 NOT_FOUND이고 멤버가 되지 않는다', async () => {
      const owner = await createUser('gone-owner');
      const invitee = await createUser('gone-invitee');
      const ownerToken = await accessOf(owner.id);
      const { wid, workspaceId } = await createWorkspace(ownerToken);
      const inviteeToken = await accessOf(invitee.id);
      const access = app.get(AccessService);
      const original = access.lockWorkspaceShared.bind(access);

      for (const action of ['accept', 'decline'] as const) {
        const iid = await inviteMember(ownerToken, wid, invitee.email);
        // 목록 경로가 초대를 확인한 뒤, 수락·거절 트랜잭션이 잠금을 잡기 직전에 초대가 취소된 상황을 만든다
        const spy = jest
          .spyOn(access, 'lockWorkspaceShared')
          .mockImplementationOnce(async (tx, id) => {
            await prisma.invitation.update({
              where: { publicId: iid },
              data: { status: 'REVOKED' },
            });
            return original(tx, id);
          });
        try {
          const res = await call('post', inviteeToken, `/me/invitations/${iid}/${action}`);
          expect({ action, status: res.status, code: errorOf(res).code }).toEqual({
            action,
            status: 404,
            code: 'NOT_FOUND',
          });
        } finally {
          spy.mockRestore();
        }
        expect(await statusOf(iid)).toBe('REVOKED');
        // 같은 이메일로 다시 초대할 수 있게 재발송 간격을 지난 것으로 만든다
        await prisma.invitation.updateMany({
          where: { workspaceId, email: invitee.email },
          data: { createdAt: new Date(Date.now() - 61_000) },
        });
      }
      expect(
        await prisma.workspaceMember.count({ where: { workspaceId, userId: invitee.id } }),
      ).toBe(0);
    });
  });

  // ---------- 워크스페이스 멤버와 광고주는 겹치지 않는다 ----------

  describe('워크스페이스 멤버와 광고주', () => {
    /** 같은 이메일로 다른 초대를 바로 보낼 수 있게, 이 워크스페이스의 그 이메일 초대를 재발송 간격 전으로 돌린다 */
    const pastResendInterval = (workspaceId: bigint, to: string) =>
      prisma.invitation.updateMany({
        where: { workspaceId, email: to },
        data: { createdAt: new Date(Date.now() - 61_000) },
      });

    type BulkBody = { data: { results: { result: string }[] } };

    it('워크스페이스 멤버는 광고주로, 광고주는 멤버로 초대할 수 없다 (409 ALREADY_MEMBER)', async () => {
      const owner = await createUser('dual-owner');
      const member = await createUser('dual-member');
      const client = await createUser('dual-client');
      const ownerToken = await accessOf(owner.id);
      const { wid, workspaceId } = await createWorkspace(ownerToken, [
        { userId: member.id, role: 'MEMBER' },
      ]);
      const { pid, projectId } = await createProject(ownerToken, wid);
      await prisma.projectMember.create({ data: { projectId, userId: client.id, role: 'CLIENT' } });

      const asClient = await call('post', ownerToken, `/projects/${pid}/clients/invitations`, {
        email: member.email,
      });
      expect(asClient.status).toBe(409);
      expect(errorOf(asClient).code).toBe('ALREADY_MEMBER');
      // 요청한 OWNER 자신도 마찬가지다 (팀원이 광고주 자격으로 승인·확인을 남기지 않게)
      const self = await call('post', ownerToken, `/projects/${pid}/clients/invitations`, {
        email: owner.email,
      });
      expect(self.status).toBe(409);

      const asMember = await call('post', ownerToken, `/workspaces/${wid}/invitations`, {
        email: client.email,
        role: 'MEMBER',
      });
      expect(asMember.status).toBe(409);
      expect(errorOf(asMember).code).toBe('ALREADY_MEMBER');
      const bulk = await call('post', ownerToken, `/workspaces/${wid}/invitations/bulk`, {
        emails: [client.email],
        role: 'MEMBER',
      }).expect(200);
      expect((bulk.body as BulkBody).data.results.map((r) => r.result)).toEqual(['ALREADY_MEMBER']);
      expect(await prisma.invitation.count({ where: { workspaceId } })).toBe(0);
    });

    it('두 초대를 함께 받았어도 한쪽을 수락하면 다른 쪽 수락은 409이고 초대는 대기 중으로 남는다', async () => {
      const owner = await createUser('dual-acc-owner');
      const ownerToken = await accessOf(owner.id);
      const { wid, workspaceId } = await createWorkspace(ownerToken);
      const { pid, projectId } = await createProject(ownerToken, wid);

      // 1) 멤버 초대를 먼저 수락 → 광고주 초대 수락은 409
      const first = await createUser('dual-acc-first');
      const firstToken = await accessOf(first.id);
      const clientIid = await inviteClient(ownerToken, pid, first.email);
      await pastResendInterval(workspaceId, first.email);
      const memberIid = await inviteMember(ownerToken, wid, first.email);
      await call('post', firstToken, `/me/invitations/${memberIid}/accept`).expect(200);
      const lateClient = await call('post', firstToken, `/me/invitations/${clientIid}/accept`);
      expect(lateClient.status).toBe(409);
      expect(errorOf(lateClient).code).toBe('ALREADY_MEMBER');
      expect(await statusOf(clientIid)).toBe('PENDING');
      expect(await prisma.projectMember.count({ where: { userId: first.id } })).toBe(0);
      // 남은 초대는 거절할 수 있다
      await call('post', firstToken, `/me/invitations/${clientIid}/decline`).expect(204);

      // 2) 광고주 초대를 먼저 수락 → 멤버 초대 수락은 409
      const second = await createUser('dual-acc-second');
      const secondToken = await accessOf(second.id);
      const wsIid = await inviteMember(ownerToken, wid, second.email);
      await pastResendInterval(workspaceId, second.email);
      const clientIid2 = await inviteClient(ownerToken, pid, second.email);
      await call('post', secondToken, `/me/invitations/${clientIid2}/accept`).expect(200);
      const lateMember = await call('post', secondToken, `/me/invitations/${wsIid}/accept`);
      expect(lateMember.status).toBe(409);
      expect(errorOf(lateMember).code).toBe('ALREADY_MEMBER');
      expect(await statusOf(wsIid)).toBe('PENDING');
      expect(
        await prisma.workspaceMember.count({ where: { workspaceId, userId: second.id } }),
      ).toBe(0);
      const rows = await prisma.projectMember.findMany({ where: { projectId, userId: second.id } });
      expect(rows.map((r) => r.role)).toEqual(['CLIENT']);
    });
  });

  // ---------- 초대 경로·이메일 비교·발송량 ----------

  describe('초대 경로·이메일 비교·발송량', () => {
    type BulkBody = { data: { results: { result: string }[] } };

    it('워크스페이스 초대 취소 경로로는 광고주 초대를 취소하지 않는다 (404)', async () => {
      const owner = await createUser('wsrv-owner');
      const ownerToken = await accessOf(owner.id);
      const { wid } = await createWorkspace(ownerToken);
      const { pid } = await createProject(ownerToken, wid);
      const clientIid = await inviteClient(ownerToken, pid, email('wsrv-client'));

      const res = await call('delete', ownerToken, `/workspaces/${wid}/invitations/${clientIid}`);
      expect(res.status).toBe(404);
      expect(await statusOf(clientIid)).toBe('PENDING');
      // 광고주 초대는 프로젝트 경로로 취소한다
      await call('delete', ownerToken, `/projects/${pid}/clients/invitations/${clientIid}`).expect(
        204,
      );
    });

    // 초대 이메일도 가입과 같은 규칙(canonicalEmail + isAccountEmail, core/common/utils/account-email.ts)으로 받는다.
    //   - @ 앞부분에 ASCII가 아닌 글자가 있는 주소는 가입할 수 없으므로 초대도 받지 않는다 (단일 400, 일괄 INVALID_EMAIL)
    //   - 전각 문자처럼 표기만 다른 주소는 기본 글자로 맞춘 뒤 비교하므로 "이미 멤버" 판단에 걸린다 (409 / ALREADY_MEMBER)
    it('초대 이메일은 가입과 같은 규칙으로 맞추고 검사한다 (전각 표기는 같은 주소, @ 앞 비ASCII는 거절)', async () => {
      const owner = await createUser('acc-owner');
      const plain = await createUser('jose'); // wsi-jose.<run>@example.com
      const ownerToken = await accessOf(owner.id);
      const a = await createWorkspace(ownerToken, [{ userId: plain.id, role: 'MEMBER' }]);
      const b = await createWorkspace(ownerToken, [{ userId: plain.id, role: 'MEMBER' }]);

      const accented = `wsi-josé.${run}@example.com`;
      const single = await call('post', ownerToken, `/workspaces/${a.wid}/invitations`, {
        email: accented,
        role: 'MEMBER',
      });
      expect(single.status).toBe(400);
      const bulk = await call('post', ownerToken, `/workspaces/${b.wid}/invitations/bulk`, {
        emails: [accented],
        role: 'MEMBER',
      }).expect(200);
      expect((bulk.body as BulkBody).data.results[0].result).toBe('INVALID_EMAIL');

      // 전각으로 쓴 같은 주소 (ｊ = U+FF4A) → 기본 글자로 맞춘 뒤 이미 멤버
      const fullwidth = plain.email.replace('j', 'ｊ');
      expect(fullwidth).not.toBe(plain.email);
      const sameSingle = await call('post', ownerToken, `/workspaces/${a.wid}/invitations`, {
        email: fullwidth,
        role: 'MEMBER',
      });
      expect(sameSingle.status).toBe(409);
      const sameBulk = await call('post', ownerToken, `/workspaces/${b.wid}/invitations/bulk`, {
        emails: [fullwidth],
        role: 'MEMBER',
      }).expect(200);
      expect((sameBulk.body as BulkBody).data.results[0].result).toBe('ALREADY_MEMBER');
    });

    // 초대는 이메일이 정확히 같은 계정에만 보이고 수락된다. 악센트만 다른 주소로 저장된 초대 행을 직접 넣어 확인한다.
    // 이메일 컬럼은 글자 그대로 비교하는 규칙(utf8mb4_0900_bin)이고, 서비스도 DB가 고른 후보를 문자열로 한 번 더 거른다.
    // 어느 한쪽만 남아 있어도 통과하므로, 둘 다 사라졌을 때 실패한다
    it('악센트만 다른 주소의 초대는 목록·수락에 나오지 않는다', async () => {
      const owner = await createUser('acc-legacy-owner');
      const plain = await createUser('jose-legacy'); // wsi-jose-legacy.<run>@example.com
      const plainToken = await accessOf(plain.id);
      const { workspaceId } = await createWorkspace(await accessOf(owner.id));
      const iid = publicId();
      await prisma.invitation.create({
        data: {
          publicId: iid,
          workspaceId,
          email: `wsi-josé-legacy.${run}@example.com`,
          type: 'WORKSPACE',
          role: 'MEMBER',
          tokenHash: iid.padEnd(64, '0'),
          invitedById: owner.id,
          expiresAt: new Date(Date.now() + 86_400_000),
        },
      });

      const mine = await call('get', plainToken, '/me/invitations').expect(200);
      expect((mine.body as { data: { id: string }[] }).data.map((i) => i.id)).not.toContain(iid);
      expect((await call('post', plainToken, `/me/invitations/${iid}/accept`)).status).toBe(404);
      expect(await statusOf(iid)).toBe('PENDING');
    });

    it('보내는 사람이 하루 상한만큼 초대했으면 단일 초대는 429, 일괄 초대는 RATE_LIMITED', async () => {
      const owner = await createUser('cap-owner');
      const ownerToken = await accessOf(owner.id);
      const { wid } = await createWorkspace(ownerToken);
      const other = await createWorkspace(ownerToken);
      // 1시간 전에 다른 워크스페이스에서 100건(보내는 사람 기준 상한)을 보낸 것으로 만든다
      await prisma.invitation.createMany({
        data: Array.from({ length: 100 }, (_, i) => {
          const id = publicId();
          return {
            publicId: id,
            workspaceId: other.workspaceId,
            email: email(`cap-past-${i}`),
            type: 'WORKSPACE' as const,
            role: 'MEMBER' as const,
            tokenHash: id.padEnd(64, '0'),
            invitedById: owner.id,
            expiresAt: new Date(Date.now() + 86_400_000),
            createdAt: new Date(Date.now() - 3_600_000),
          };
        }),
      });

      const single = await call('post', ownerToken, `/workspaces/${wid}/invitations`, {
        email: email('cap-new'),
        role: 'MEMBER',
      });
      expect(single.status).toBe(429);
      expect(errorOf(single).code).toBe('TOO_MANY_REQUESTS');
      const wait = (errorOf(single).details[0] as { retryAfterSeconds: number }).retryAfterSeconds;
      // 1시간 전 초대가 24시간 기간 밖으로 나갈 때까지 = 약 23시간
      expect(wait).toBeGreaterThan(22 * 3600);
      expect(wait).toBeLessThanOrEqual(23 * 3600);

      const bulk = await call('post', ownerToken, `/workspaces/${wid}/invitations/bulk`, {
        emails: [email('cap-bulk')],
        role: 'MEMBER',
      }).expect(200);
      expect((bulk.body as BulkBody).data.results[0].result).toBe('RATE_LIMITED');
      await waitForQueueIdle();
      expect(sentTo).not.toContain(email('cap-new'));
      expect(sentTo).not.toContain(email('cap-bulk'));
    });

    // 보내는 사람 기준 상한은 여러 워크스페이스 합계다. 워크스페이스 행 잠금은 워크스페이스마다 달라 서로 막지 않으므로,
    // 같은 사람의 발송은 사용자 행 배타 잠금으로 한 번에 하나씩 상한을 확인한다 (invitation.service.ts assertInviterAllowed).
    // 공유 잠금이면 두 요청이 함께 잠금을 얻어 둘 다 "1건 남음"을 보고 만들어 101건이 된다.
    it('같은 사람이 두 워크스페이스에서 동시에 보내도 보내는 사람 기준 하루 상한을 넘지 않는다', async () => {
      const owner = await createUser('cap-race-owner');
      const ownerToken = await accessOf(owner.id);
      const a = await createWorkspace(ownerToken);
      const b = await createWorkspace(ownerToken);
      const past = await createWorkspace(ownerToken);
      // 1시간 전에 세 번째 워크스페이스에서 99건(상한 100건까지 1건 남음)을 보낸 것으로 만든다
      await prisma.invitation.createMany({
        data: Array.from({ length: 99 }, (_, i) => {
          const id = publicId();
          return {
            publicId: id,
            workspaceId: past.workspaceId,
            email: email(`cap-race-past-${i}`),
            type: 'WORKSPACE' as const,
            role: 'MEMBER' as const,
            tokenHash: id.padEnd(64, '0'),
            invitedById: owner.id,
            expiresAt: new Date(Date.now() + 86_400_000),
            createdAt: new Date(Date.now() - 3_600_000),
          };
        }),
      });
      const targets = [email('cap-race-a'), email('cap-race-b')];

      // 앞선 요청처럼 보내는 사람의 사용자 행을 배타 잠금으로 쥔 채 두 워크스페이스로 초대를 보낸다.
      // 두 요청이 각자 워크스페이스 행을 잡고 이 잠금 앞에서 함께 기다리는 것을 확인한 뒤(test/lock-wait.ts) 커밋해,
      // 두 요청이 같은 순간 사용자 행 잠금을 다투게 만든다.
      const other = new PrismaClient({ adapter: prismaAdapter() });
      let pending: Promise<Response>[] = [];
      try {
        await other.$transaction(
          async (tx) => {
            await tx.$queryRaw`SELECT id FROM users WHERE id = ${owner.id} FOR UPDATE`;
            pending = [a, b].map((w, i) =>
              call('post', ownerToken, `/workspaces/${w.wid}/invitations`, {
                email: targets[i],
                role: 'MEMBER',
              }).then((r) => r),
            );
            await waitUntilBlocked(tx, pending, { count: 2 });
          },
          { timeout: 15_000 },
        );
      } finally {
        await other.$disconnect();
      }
      const results = await Promise.all(pending);

      expect(results.map((r) => r.status).sort()).toEqual([201, 429]);
      const limited = results.find((r) => r.status === 429)!;
      expect(errorOf(limited).code).toBe('TOO_MANY_REQUESTS');
      const wait = (errorOf(limited).details[0] as { retryAfterSeconds: number }).retryAfterSeconds;
      // 가장 오래된 기록(1시간 전)이 24시간 기간 밖으로 나갈 때까지 = 약 23시간
      expect(wait).toBeGreaterThan(22 * 3600);
      expect(wait).toBeLessThanOrEqual(23 * 3600);
      expect(
        await prisma.invitation.count({
          where: { invitedById: owner.id, createdAt: { gt: new Date(Date.now() - 86_400_000) } },
        }),
      ).toBe(100);
      await waitForQueueIdle();
    });

    it('일괄 초대는 메일 서버가 응답하지 않아도 바로 응답하고, 메일은 워커가 보낸다', async () => {
      const owner = await createUser('par-owner');
      const ownerToken = await accessOf(owner.id);
      const { wid } = await createWorkspace(ownerToken);
      const targets = ['a', 'b', 'c'].map((n) => email(`par-${n}`));

      // 메일 서버가 응답하지 않는 상황: release를 부르기 전까지 이 주소들로 가는 발송이 끝나지 않는다
      let release!: () => void;
      const stalled = new Promise<void>((r) => (release = r));
      for (const to of targets) onSend.set(to, () => stalled);
      try {
        // 요청이 메일을 기다리면 이 응답은 release 전까지 오지 않는다. 5초 안에 오지 않으면 실패로 본다
        const res = await Promise.race([
          call('post', ownerToken, `/workspaces/${wid}/invitations/bulk`, {
            emails: targets,
            role: 'MEMBER',
          }),
          sleep(5000).then(() => {
            throw new Error('일괄 초대 응답이 메일 발송을 기다림');
          }),
        ]);
        expect(res.status).toBe(200);
        expect((res.body as BulkBody).data.results.map((r) => r.result)).toEqual([
          'INVITED',
          'INVITED',
          'INVITED',
        ]);
        expect(targets.some((to) => sentTo.includes(to))).toBe(false);
      } finally {
        release();
      }
      for (const to of targets) await waitForInviteMail(to);
    });
  });

  // ---------- 7) 초대 메일 작업 큐 ----------

  describe('초대 메일 작업 큐', () => {
    it('큐 작업에는 초대 ID만 담기고, 워커가 보내기 직전에 링크 토큰을 만든다', async () => {
      const owner = await createUser('q-data-owner');
      const ownerToken = await accessOf(owner.id);
      const { wid } = await createWorkspace(ownerToken);
      const to = email('q-data-invitee');

      // 워커가 꺼내기 전에 Redis에 들어간 작업을 그대로 읽는다
      const { iid, job, hashBefore } = await whileQueuePaused(async () => {
        const id = await inviteMember(ownerToken, wid, to);
        const queued = await inviteQueue().getJob(`invitation-${id}`);
        const row = await prisma.invitation.findUniqueOrThrow({ where: { publicId: id } });
        return { iid: id, job: queued, hashBefore: row.tokenHash };
      });
      expect(job).toBeDefined();
      expect(job!.data).toEqual({ invitationId: iid });
      expect(job!.opts.jobId).toBe(`invitation-${iid}`);

      const token = await waitForInviteMail(to);
      // 작업(데이터·옵션) 어디에도 링크 토큰이 없다
      expect(JSON.stringify({ data: job!.data, opts: job!.opts })).not.toContain(token);
      // 만들 때 넣어 둔 해시는 워커가 발급한 토큰의 해시로 바뀐다 (처음 값은 어떤 메일 링크와도 맞지 않는다)
      const after = await prisma.invitation.findUniqueOrThrow({ where: { publicId: iid } });
      expect(after.tokenHash).toBe(sha256(token));
      expect(hashBefore).not.toBe(after.tokenHash);
    });

    it('메일 링크로 초대 정보를 보고 수락할 수 있다', async () => {
      const owner = await createUser('q-link-owner');
      const invitee = await createUser('q-link-invitee');
      const ownerToken = await accessOf(owner.id);
      const { wid, workspaceId } = await createWorkspace(ownerToken);
      await inviteMember(ownerToken, wid, invitee.email);
      const token = await waitForInviteMail(invitee.email);

      const info = await request(http).get(`/api/v1/invitations/${token}`).expect(200);
      expect((info.body as { data: { email: string } }).data.email).toBe(invitee.email);
      await call('post', await accessOf(invitee.id), `/invitations/${token}/accept`).expect(200);
      const member = await prisma.workspaceMember.findFirst({
        where: { workspaceId, userId: invitee.id },
      });
      expect(member?.role).toBe('MEMBER');
    });

    it('같은 초대를 다시 보내면 앞 메일의 링크는 동작하지 않고 새 링크만 동작한다', async () => {
      const owner = await createUser('q-retry-owner');
      const invitee = await createUser('q-retry-invitee');
      const ownerToken = await accessOf(owner.id);
      const { wid } = await createWorkspace(ownerToken);
      const iid = await inviteMember(ownerToken, wid, invitee.email);
      const first = await waitForInviteMail(invitee.email);

      // 워커의 다시 시도와 같은 처리를 한 번 더 실행한다 (앞 시도가 토큰을 저장한 뒤 발송에 실패한 경우)
      await app.get(InvitationService).deliverInvitationMail({ invitationId: iid });
      const second = await waitForInviteMail(invitee.email, 2);
      expect(second).not.toBe(first);

      const old = await request(http).get(`/api/v1/invitations/${first}`);
      expect(old.status).toBe(400);
      expect(errorOf(old).code).toBe('INVALID_TOKEN');
      await call('post', await accessOf(invitee.id), `/invitations/${second}/accept`).expect(200);
      expect(await statusOf(iid)).toBe('ACCEPTED');
    });

    it('작업을 큐에 넣지 못하면 503이고 초대가 남지 않으며, 바로 다시 보낼 수 있다', async () => {
      const owner = await createUser('q-down-owner');
      const ownerToken = await accessOf(owner.id);
      const { wid, workspaceId } = await createWorkspace(ownerToken);
      const { pid } = await createProject(ownerToken, wid);
      const member = email('q-down-member');
      const client = email('q-down-client');

      // Redis에 연결할 수 없을 때처럼 작업 추가가 바로 실패한다 (멤버 초대·광고주 초대 각 한 번)
      const addSpy = jest
        .spyOn(inviteQueue(), 'add')
        .mockRejectedValueOnce(new Error('Connection is closed.'))
        .mockRejectedValueOnce(new Error('Connection is closed.'));
      try {
        const ws = await call('post', ownerToken, `/workspaces/${wid}/invitations`, {
          email: member,
          role: 'MEMBER',
        });
        expect(ws.status).toBe(503);
        expect(errorOf(ws).code).toBe('QUEUE_UNAVAILABLE');
        const cl = await call('post', ownerToken, `/projects/${pid}/clients/invitations`, {
          email: client,
        });
        expect(cl.status).toBe(503);
        expect(errorOf(cl).code).toBe('QUEUE_UNAVAILABLE');
      } finally {
        addSpy.mockRestore();
      }

      // 초대도, 생성 기록도 남지 않는다
      expect(
        await prisma.invitation.count({ where: { workspaceId, email: { in: [member, client] } } }),
      ).toBe(0);
      expect(
        await prisma.activityLog.count({ where: { workspaceId, action: 'invitation.created' } }),
      ).toBe(0);

      // 재발송 간격을 기다리지 않고 바로 다시 보낼 수 있다
      await inviteMember(ownerToken, wid, member);
      await inviteClient(ownerToken, pid, client);
      await waitForInviteMail(member);
      await waitForInviteMail(client);
    });

    it('재발송을 큐에 넣지 못해도 바로 다시 보낼 수 있다', async () => {
      const owner = await createUser('q-resend-owner');
      const ownerToken = await accessOf(owner.id);
      const { wid, workspaceId } = await createWorkspace(ownerToken);
      const to = email('q-resend-invitee');
      const firstIid = await inviteMember(ownerToken, wid, to);
      await waitForInviteMail(to);
      // 재발송 간격이 지난 것으로 만든다
      await prisma.invitation.updateMany({
        where: { workspaceId, email: to },
        data: { createdAt: new Date(Date.now() - 61_000) },
      });

      const addSpy = jest
        .spyOn(inviteQueue(), 'add')
        .mockRejectedValueOnce(new Error('Connection is closed.'));
      try {
        const res = await call('post', ownerToken, `/workspaces/${wid}/invitations`, {
          email: to,
          role: 'MEMBER',
        });
        expect(res.status).toBe(503);
      } finally {
        addSpy.mockRestore();
      }
      // 다시 보낸 초대만 지워지고, 그 전에 보낸 초대는 대기 중 그대로 남는다 (새 메일이 나가지 않았으므로 교체하지 않는다)
      const rows = await prisma.invitation.findMany({ where: { workspaceId, email: to } });
      expect(rows.map((r) => [r.publicId, r.status])).toEqual([[firstIid, 'PENDING']]);

      // 지운 초대는 재발송 간격에 세지 않으므로 바로 다시 보낼 수 있다
      await inviteMember(ownerToken, wid, to);
      await waitForInviteMail(to, 2);
    });

    it('워커가 보내기 전에 초대가 취소·교체되면 그 초대의 메일은 보내지 않는다', async () => {
      const owner = await createUser('q-revoked-owner');
      const ownerToken = await accessOf(owner.id);
      const { wid, workspaceId } = await createWorkspace(ownerToken);
      const revokedTo = email('q-revoked-a');
      const replacedTo = email('q-revoked-b');

      const replacedIid = await whileQueuePaused(async () => {
        const iid = await inviteMember(ownerToken, wid, revokedTo);
        await call('delete', ownerToken, `/workspaces/${wid}/invitations/${iid}`).expect(204);

        const first = await inviteMember(ownerToken, wid, replacedTo);
        await prisma.invitation.updateMany({
          where: { workspaceId, email: replacedTo },
          data: { createdAt: new Date(Date.now() - 61_000) },
        });
        await inviteMember(ownerToken, wid, replacedTo, 'MANAGER');
        return first;
      });

      // 교체한 새 초대의 메일만 한 통 간다 (앞 초대의 작업은 나중 초대가 대기 중인 것을 보고 건너뛰고,
      // 앞 초대는 새 메일이 나간 뒤 취소된다)
      const token = await waitForInviteMail(replacedTo);
      await waitForQueueIdle();
      expect(await statusOf(replacedIid)).toBe('REVOKED');
      expect(sentTo).not.toContain(revokedTo);
      expect(inviteMailsTo(replacedTo)).toHaveLength(1);
      const info = await request(http).get(`/api/v1/invitations/${token}`).expect(200);
      expect((info.body as { data: { role: string } }).data.role).toBe('MANAGER');
    });
  });

  // ---------- 같은 이메일로 다시 보내기: 이전 초대는 새 메일이 나간 뒤에 교체된다 ----------

  describe('재발송과 이전 초대', () => {
    /** 초대 하나를 보내 메일까지 받은 상태를 만들고, 바로 다시 보낼 수 있게 재발송 간격을 지난 것으로 돌린다 */
    const sentInvitation = async (
      ownerToken: string,
      wid: string,
      workspaceId: bigint,
      to: string,
    ) => {
      const iid = await inviteMember(ownerToken, wid, to);
      const token = await waitForInviteMail(to);
      await waitForQueueIdle();
      await prisma.invitation.updateMany({
        where: { workspaceId, email: to },
        data: { createdAt: new Date(Date.now() - 61_000) },
      });
      return { iid, token };
    };

    it('재발송 작업을 큐에 넣지 못하면 503이고, 앞서 보낸 초대는 대기 중으로 남아 받은 링크로 수락할 수 있다', async () => {
      const owner = await createUser('rs-down-owner');
      const invitee = await createUser('rs-down-invitee');
      const ownerToken = await accessOf(owner.id);
      const { wid, workspaceId } = await createWorkspace(ownerToken);
      const first = await sentInvitation(ownerToken, wid, workspaceId, invitee.email);

      const addSpy = jest
        .spyOn(inviteQueue(), 'add')
        .mockRejectedValueOnce(new Error('Connection is closed.'));
      try {
        const res = await call('post', ownerToken, `/workspaces/${wid}/invitations`, {
          email: invitee.email,
          role: 'MANAGER',
        });
        expect(res.status).toBe(503);
        expect(errorOf(res).code).toBe('QUEUE_UNAVAILABLE');
      } finally {
        addSpy.mockRestore();
      }

      // 앞 초대는 그대로 대기 중이고, 대기 중인 초대는 그것 하나다 (다시 보낸 초대는 지워졌다)
      expect(await statusOf(first.iid)).toBe('PENDING');
      expect(
        await prisma.invitation.count({
          where: { workspaceId, email: invitee.email, status: 'PENDING' },
        }),
      ).toBe(1);
      // 앞서 받은 메일의 링크가 그대로 동작한다
      await request(http).get(`/api/v1/invitations/${first.token}`).expect(200);
      await call('post', await accessOf(invitee.id), `/invitations/${first.token}/accept`).expect(
        200,
      );
      const member = await prisma.workspaceMember.findFirst({
        where: { workspaceId, userId: invitee.id },
      });
      expect(member?.role).toBe('MEMBER'); // 앞 초대의 역할
    });

    it('재발송 메일이 나가면 앞 링크는 동작하지 않고 새 링크만 동작한다', async () => {
      const owner = await createUser('rs-sent-owner');
      const invitee = await createUser('rs-sent-invitee');
      const ownerToken = await accessOf(owner.id);
      const { wid, workspaceId } = await createWorkspace(ownerToken);
      const first = await sentInvitation(ownerToken, wid, workspaceId, invitee.email);

      const secondIid = await inviteMember(ownerToken, wid, invitee.email, 'MANAGER');
      const second = await waitForInviteMail(invitee.email, 2);
      await waitForQueueIdle(); // 교체는 메일을 보낸 직후에 한다

      expect(await statusOf(first.iid)).toBe('REVOKED');
      const old = await request(http).get(`/api/v1/invitations/${first.token}`);
      expect(old.status).toBe(400);
      expect(errorOf(old).code).toBe('INVALID_TOKEN');
      await call('post', await accessOf(invitee.id), `/invitations/${second}/accept`).expect(200);
      expect(await statusOf(secondIid)).toBe('ACCEPTED');
      // 교체는 활동 기록을 따로 남기지 않는다
      expect(
        await prisma.activityLog.count({ where: { workspaceId, action: 'invitation.revoked' } }),
      ).toBe(0);
    });

    it('새 메일이 나가기 전에는 두 초대 중 어느 쪽을 수락해도 되고, 나머지 초대는 취소되어 메일도 가지 않는다', async () => {
      for (const which of ['first', 'second'] as const) {
        const owner = await createUser(`rs-both-owner-${which}`);
        const invitee = await createUser(`rs-both-invitee-${which}`);
        const ownerToken = await accessOf(owner.id);
        const inviteeToken = await accessOf(invitee.id);
        const { wid, workspaceId } = await createWorkspace(ownerToken);
        const first = await sentInvitation(ownerToken, wid, workspaceId, invitee.email);

        // 워커가 새 초대의 메일을 보내기 전 (큐를 멈춰 둔 동안) 두 초대가 함께 대기 중이다
        const secondIid = await whileQueuePaused(async () => {
          const iid = await inviteMember(ownerToken, wid, invitee.email, 'MANAGER');
          expect(await statusOf(first.iid)).toBe('PENDING');
          if (which === 'first') {
            // 앞서 받은 메일의 링크로 수락
            await call('post', inviteeToken, `/invitations/${first.token}/accept`).expect(200);
          } else {
            // 새 초대는 아직 메일이 없으므로 로그인 후 목록에서 수락
            await call('post', inviteeToken, `/me/invitations/${iid}/accept`).expect(200);
          }
          return iid;
        });
        await waitForQueueIdle();

        const accepted = which === 'first' ? first.iid : secondIid;
        const other = which === 'first' ? secondIid : first.iid;
        expect({ which, accepted: await statusOf(accepted), other: await statusOf(other) }).toEqual(
          { which, accepted: 'ACCEPTED', other: 'REVOKED' },
        );
        const member = await prisma.workspaceMember.findFirst({
          where: { workspaceId, userId: invitee.id },
        });
        expect(member?.role).toBe(which === 'first' ? 'MEMBER' : 'MANAGER');
        // 취소된 새 초대(또는 수락된 초대)의 메일은 보내지 않는다 → 처음 받은 한 통뿐
        expect(inviteMailsTo(invitee.email)).toHaveLength(1);
        // 앞 링크는 이제 처리된 초대라 동작하지 않는다
        await request(http).get(`/api/v1/invitations/${first.token}`).expect(400);
      }
    });
  });

  // ---------- 같은 초대의 수락·거절·취소가 동시에 올 때 ----------

  describe('같은 초대의 수락·거절·취소 동시 요청', () => {
    // 이 파일은 초대 API를 많이 불러 IP당 분당 호출 제한(@Throttle)에 닿을 수 있다. 제한 자체는 이 묶음의 확인 대상이 아니므로
    // 테스트마다 호출 기록(메모리 저장소)을 비운다 (account-withdraw.e2e-spec.ts와 같은 방법)
    beforeEach(() => app.get<ThrottlerStorageService>(ThrottlerStorage).onApplicationShutdown());

    /** 한 요청의 결과를 비교하기 쉬운 모양으로: 성공이면 'ok', 실패면 "상태 코드 오류 코드" */
    const outcome = (res: Response) =>
      res.status < 300 ? 'ok' : `${res.status} ${errorOf(res)?.code ?? '?'}`;

    /** 초대 한 건을 만들고, 메일 링크 토큰까지 받아 둔다 (링크 경로·목록 경로를 함께 쓰려고) */
    const pendingInvitation = async (name: string) => {
      const owner = await createUser(`${name}-owner`);
      const invitee = await createUser(`${name}-invitee`);
      const ownerToken = await accessOf(owner.id);
      const { wid, workspaceId } = await createWorkspace(ownerToken);
      const iid = await inviteMember(ownerToken, wid, invitee.email);
      const token = await waitForInviteMail(invitee.email);
      // 워커의 토큰 발급 트랜잭션이 끝난 뒤에 시작한다 (그 짧은 잠금과 겹치지 않은 순수한 수락·거절 경쟁만 보려고)
      await waitForQueueIdle();
      return { wid, workspaceId, iid, token, invitee, ownerToken };
    };

    /** 경쟁이 끝난 뒤 초대 상태와 멤버십이 이긴 쪽 결과와 맞는지 */
    const expectState = async (
      inv: { workspaceId: bigint; iid: string; invitee: { id: bigint } },
      expected: 'ACCEPTED' | 'DECLINED' | 'REVOKED',
    ) => {
      expect(await statusOf(inv.iid)).toBe(expected);
      const joined = await prisma.workspaceMember.count({
        where: { workspaceId: inv.workspaceId, userId: inv.invitee.id },
      });
      expect(joined).toBe(expected === 'ACCEPTED' ? 1 : 0);
    };

    it('수락과 거절이 동시에 오면 한쪽만 성공하고, 진 쪽은 링크 경로 400 INVALID_TOKEN·목록 경로 404 NOT_FOUND다 (500 없음)', async () => {
      // 잠금 순서가 엇갈리면 매번이 아니라 가끔 교착이 나므로 여러 번 되풀이한다
      for (let i = 0; i < 6; i++) {
        const viaLink = i % 2 === 0;
        const inv = await pendingInvitation(`ad-${i}`);
        const inviteeToken = await accessOf(inv.invitee.id);
        const path = (action: 'accept' | 'decline') =>
          viaLink ? `/invitations/${inv.token}/${action}` : `/me/invitations/${inv.iid}/${action}`;

        const [accepted, declined] = await Promise.all([
          call('post', inviteeToken, path('accept')),
          call('post', inviteeToken, path('decline')),
        ]);
        const lost = viaLink ? '400 INVALID_TOKEN' : '404 NOT_FOUND';
        const results = { i, accept: outcome(accepted), decline: outcome(declined) };
        expect([
          { i, accept: 'ok', decline: lost },
          { i, accept: lost, decline: 'ok' },
        ]).toContainEqual(results);
        await expectState(inv, results.accept === 'ok' ? 'ACCEPTED' : 'DECLINED');
      }
    });

    it('링크 수락·목록 수락·거절·MANAGER 취소가 함께 와도 하나의 결과로 정리되고 나머지는 문서의 오류 코드다 (같은 사람의 두 수락은 둘 다 200)', async () => {
      for (let i = 0; i < 4; i++) {
        const inv = await pendingInvitation(`four-${i}`);
        const inviteeToken = await accessOf(inv.invitee.id);

        const [linkAccept, meAccept, decline, revoke] = await Promise.all([
          call('post', inviteeToken, `/invitations/${inv.token}/accept`),
          call('post', inviteeToken, `/me/invitations/${inv.iid}/accept`),
          call('post', inviteeToken, `/invitations/${inv.token}/decline`),
          call('delete', inv.ownerToken, `/workspaces/${inv.wid}/invitations/${inv.iid}`),
        ]);
        const results = {
          linkAccept: outcome(linkAccept),
          meAccept: outcome(meAccept),
          decline: outcome(decline),
          revoke: outcome(revoke),
        };
        // 진 쪽의 응답: 링크 경로 400 INVALID_TOKEN, 목록 경로·취소 404 NOT_FOUND
        const lost = {
          linkAccept: '400 INVALID_TOKEN',
          meAccept: '404 NOT_FOUND',
          decline: '400 INVALID_TOKEN',
          revoke: '404 NOT_FOUND',
        };
        const winners = (Object.keys(results) as (keyof typeof results)[]).filter(
          (k) => results[k] === 'ok',
        );
        // 수락이 이기면 다른 경로의 수락도 "이미 수락해 참여 중"이라 200이다 (다시 수락 = 같은 응답).
        // 그 밖에는 한 요청만 성공한다
        const acceptWon = winners.includes('linkAccept') || winners.includes('meAccept');
        expect({ i, winners: [...winners].sort() }).toEqual({
          i,
          winners: acceptWon ? ['linkAccept', 'meAccept'] : [winners[0]],
        });
        for (const k of Object.keys(results) as (keyof typeof results)[]) {
          if (!winners.includes(k))
            expect({ i, k, got: results[k] }).toEqual({ i, k, got: lost[k] });
        }
        const expected =
          winners[0] === 'decline' ? 'DECLINED' : winners[0] === 'revoke' ? 'REVOKED' : 'ACCEPTED';
        await expectState(inv, expected);
      }
    });

    it('다른 계정으로 거절하면 403이고 문구는 수락이 아니라 거절 안내다', async () => {
      const inv = await pendingInvitation('decline-other');
      const stranger = await createUser('decline-other-stranger');
      const res = await call(
        'post',
        await accessOf(stranger.id),
        `/invitations/${inv.token}/decline`,
      );
      expect(res.status).toBe(403);
      const message = (res.body as { error: { message: string } }).error.message;
      expect(message).toContain('거절');
      expect(message).not.toContain('수락');
      expect(await statusOf(inv.iid)).toBe('PENDING');
    });

    it('직접 취소한 초대의 invitation.revoked에는 reason "revoked"가 남는다 (워크스페이스·광고주 초대)', async () => {
      const owner = await createUser('rv-owner');
      const ownerToken = await accessOf(owner.id);
      const { wid, workspaceId } = await createWorkspace(ownerToken);
      const { pid } = await createProject(ownerToken, wid);
      const wsIid = await inviteMember(ownerToken, wid, email('rv-member'));
      const clientIid = await inviteClient(ownerToken, pid, email('rv-client'));

      await call('delete', ownerToken, `/workspaces/${wid}/invitations/${wsIid}`).expect(204);
      await call('delete', ownerToken, `/projects/${pid}/clients/invitations/${clientIid}`).expect(
        204,
      );
      const logs = await prisma.activityLog.findMany({
        where: { workspaceId, action: 'invitation.revoked' },
        orderBy: { id: 'asc' },
      });
      expect(logs.map((l) => l.payload)).toEqual([
        { email: email('rv-member'), reason: 'revoked' },
        { email: email('rv-client'), reason: 'revoked' },
      ]);
    });
  });

  // ---------- 초대 이메일 입력 검사 ----------

  describe('초대 이메일 입력 검사', () => {
    // 이 파일은 초대 API를 많이 불러 IP당 분당 호출 제한(@Throttle)에 닿을 수 있다. 제한 자체는 이 묶음의 확인 대상이 아니므로
    // 테스트마다 호출 기록(메모리 저장소)을 비운다 (account-withdraw.e2e-spec.ts와 같은 방법)
    beforeEach(() => app.get<ThrottlerStorageService>(ThrottlerStorage).onApplicationShutdown());

    it('예약된 .invalid 도메인으로는 초대할 수 없다 (단일·광고주 400, 일괄 INVALID_EMAIL)', async () => {
      const owner = await createUser('inv-dom-owner');
      const ownerToken = await accessOf(owner.id);
      const { wid, workspaceId } = await createWorkspace(ownerToken);
      const { pid } = await createProject(ownerToken, wid);

      for (const to of ['someone@deleted.invalid', 'a@INVALID', 'b@x.Invalid']) {
        const single = await call('post', ownerToken, `/workspaces/${wid}/invitations`, {
          email: to,
          role: 'MEMBER',
        });
        expect({ to, status: single.status, code: errorOf(single).code }).toEqual({
          to,
          status: 400,
          code: 'VALIDATION_FAILED',
        });
        const client = await call('post', ownerToken, `/projects/${pid}/clients/invitations`, {
          email: to,
        });
        expect({ to, status: client.status }).toEqual({ to, status: 400 });
      }
      const bulk = await call('post', ownerToken, `/workspaces/${wid}/invitations/bulk`, {
        emails: ['someone@deleted.invalid', email('inv-dom-ok')],
        role: 'MEMBER',
      }).expect(200);
      const results = (bulk.body as { data: { results: { result: string }[] } }).data.results;
      expect(results.map((r) => r.result)).toEqual(['INVALID_EMAIL', 'INVITED']);
      expect(
        await prisma.invitation.count({ where: { workspaceId, email: { endsWith: 'invalid' } } }),
      ).toBe(0);
    });

    it('일괄 초대의 문자열이 아닌 값·너무 긴 값은 요청 전체가 아니라 그 항목만 INVALID_EMAIL이다', async () => {
      const owner = await createUser('inv-items-owner');
      const ownerToken = await accessOf(owner.id);
      const { wid } = await createWorkspace(ownerToken);
      const long = `${'a'.repeat(330)}@example.com`;
      const ok = email('inv-items-ok');

      const res = await call('post', ownerToken, `/workspaces/${wid}/invitations/bulk`, {
        emails: [null, 42, { email: ok }, long, ok],
        role: 'MEMBER',
      }).expect(200);
      type Item = { input: string | null; email: string | null; result: string };
      const body = res.body as { data: { results: Item[]; counts: Record<string, number> } };
      expect(body.data.results.map((r) => [r.input, r.email, r.result])).toEqual([
        [null, null, 'INVALID_EMAIL'],
        [null, null, 'INVALID_EMAIL'],
        [null, null, 'INVALID_EMAIL'],
        [long, null, 'INVALID_EMAIL'],
        [ok, ok, 'INVITED'],
      ]);
      expect(body.data.counts.INVALID_EMAIL).toBe(4);
      expect(body.data.counts.INVITED).toBe(1);

      // 요청 전체가 거절되는 경우는 그대로: 배열이 아님·0개·21개 이상·잘못된 role
      const notArray = await call('post', ownerToken, `/workspaces/${wid}/invitations/bulk`, {
        emails: ok,
        role: 'MEMBER',
      });
      expect(notArray.status).toBe(400);
      const many = await call('post', ownerToken, `/workspaces/${wid}/invitations/bulk`, {
        emails: Array.from({ length: 21 }, () => null),
        role: 'MEMBER',
      });
      expect(many.status).toBe(400);
    });
  });

  // ---------- 워크스페이스를 떠난 멤버의 담당 해제 기록 ----------

  describe('워크스페이스를 떠난 멤버의 담당 해제 기록', () => {
    // 이 파일은 초대 API를 많이 불러 IP당 분당 호출 제한(@Throttle)에 닿을 수 있다. 제한 자체는 이 묶음의 확인 대상이 아니므로
    // 테스트마다 호출 기록(메모리 저장소)을 비운다 (account-withdraw.e2e-spec.ts와 같은 방법)
    beforeEach(() => app.get<ThrottlerStorageService>(ThrottlerStorage).onApplicationShutdown());

    /** 이 프로젝트들의 project.assignee_removed 기록 (프로젝트 id 순) */
    const unassignLogs = (projectIds: bigint[]) =>
      prisma.activityLog.findMany({
        where: { projectId: { in: projectIds }, action: 'project.assignee_removed' },
        orderBy: { projectId: 'asc' },
      });

    it('내보내기·나가기·OWNER 넘기고 나가기로 담당이 풀린 프로젝트마다 project.assignee_removed가 남는다', async () => {
      for (const mode of ['removed', 'left', 'transfer_left'] as const) {
        const owner = await createUser(`un-${mode}-owner`);
        const leaver = await createUser(`un-${mode}-leaver`);
        const ownerToken = await accessOf(owner.id);
        const { wid } = await createWorkspace(ownerToken, [
          { userId: leaver.id, role: mode === 'transfer_left' ? 'OWNER' : 'MEMBER' },
        ]);
        const p1 = await createProject(ownerToken, wid, [leaver.publicId]);
        const p2 = await createProject(ownerToken, wid, [leaver.publicId]);
        const p3 = await createProject(ownerToken, wid); // 담당이 아닌 프로젝트에는 남지 않는다
        const leaverToken = await accessOf(leaver.id);

        if (mode === 'removed') {
          await call('delete', ownerToken, `/workspaces/${wid}/members/${leaver.publicId}`).expect(
            204,
          );
        } else if (mode === 'left') {
          await call('delete', leaverToken, `/workspaces/${wid}/members/${leaver.publicId}`).expect(
            204,
          );
        } else {
          await call('post', leaverToken, `/workspaces/${wid}/transfer-ownership`, {
            userId: owner.publicId,
            myNextRole: 'LEAVE',
          }).expect(200);
        }

        const actor = mode === 'removed' ? owner.id : leaver.id;
        const reason = mode === 'removed' ? 'member_removed' : 'member_left';
        const logs = await unassignLogs([p1.projectId, p2.projectId, p3.projectId]);
        expect(logs.map((l) => [l.projectId, l.actorId, l.targetId, l.payload])).toEqual(
          [p1, p2].map((p) => [
            p.projectId,
            actor,
            leaver.id,
            { userId: leaver.publicId, name: leaver.name, reason },
          ]),
        );
        expect(
          await prisma.projectMember.count({ where: { userId: leaver.id, role: 'ASSIGNEE' } }),
        ).toBe(0);
      }
    });
  });

  // ---------- 쓸 수 없는 초대 링크의 이유·다시 수락·광고주 초대 응답·멤버 기록 이름·일괄 초대 빈 칸 ----------

  describe('초대 링크의 상태 안내와 다시 수락', () => {
    type ErrorBody = { error: { code: string; message: string; details: { reason?: string }[] } };
    /** 쓸 수 없는 초대 오류의 { status, code, reason } */
    const gone = (res: Response) => {
      const e = (res.body as ErrorBody).error;
      return { status: res.status, code: e?.code, reason: e?.details?.[0]?.reason };
    };
    const invalid = (reason: string) => ({ status: 400, code: 'INVALID_TOKEN', reason });

    /** 멤버 초대를 보내고 메일 링크 토큰까지 받는다 */
    const invited = async (name: string) => {
      const owner = await createUser(`${name}-owner`);
      const invitee = await createUser(`${name}-invitee`);
      const ownerToken = await accessOf(owner.id);
      const { wid, workspaceId } = await createWorkspace(ownerToken);
      const iid = await inviteMember(ownerToken, wid, invitee.email);
      const token = await waitForInviteMail(invitee.email);
      await waitForQueueIdle();
      return {
        owner,
        ownerToken,
        invitee,
        inviteeToken: await accessOf(invitee.id),
        wid,
        workspaceId,
        iid,
        token,
      };
    };

    it('토큰에 맞는 초대가 없으면 not_found, 기간이 지났으면 expired (조회·수락·거절 모두)', async () => {
      const unknown = await request(http).get('/api/v1/invitations/no-such-token');
      expect(gone(unknown)).toEqual(invalid('not_found'));
      expect((unknown.body as ErrorBody).error.message).toContain('링크');

      const inv = await invited('gone-exp');
      await prisma.invitation.update({
        where: { publicId: inv.iid },
        data: { expiresAt: new Date(Date.now() - 1000) },
      });
      expect(gone(await request(http).get(`/api/v1/invitations/${inv.token}`))).toEqual(
        invalid('expired'),
      );
      expect(
        gone(await call('post', inv.inviteeToken, `/invitations/${inv.token}/accept`)),
      ).toEqual(invalid('expired'));
      expect(
        gone(await call('post', inv.inviteeToken, `/invitations/${inv.token}/decline`)),
      ).toEqual(invalid('expired'));
      // 목록 경로는 404이지만 같은 이유가 붙는다
      expect(
        gone(await call('post', inv.inviteeToken, `/me/invitations/${inv.iid}/accept`)),
      ).toEqual({ status: 404, code: 'NOT_FOUND', reason: 'expired' });
    });

    it('거절·취소된 초대는 declined·revoked이고, 쓸 수 없는 초대의 오류에는 초대 내용(이메일·워크스페이스 이름)이 없다', async () => {
      const d = await invited('gone-dec');
      await call('post', d.inviteeToken, `/invitations/${d.token}/decline`).expect(204);
      const viewDeclined = await request(http).get(`/api/v1/invitations/${d.token}`);
      expect(gone(viewDeclined)).toEqual(invalid('declined'));
      expect(JSON.stringify(viewDeclined.body)).not.toContain(d.invitee.email);
      expect(JSON.stringify(viewDeclined.body)).not.toContain('inv-ws');
      // 다시 거절해도 같은 이유 (거절은 다시 해도 204로 바꾸지 않는다)
      expect(gone(await call('post', d.inviteeToken, `/invitations/${d.token}/decline`))).toEqual(
        invalid('declined'),
      );

      const r = await invited('gone-rev');
      await call('delete', r.ownerToken, `/workspaces/${r.wid}/invitations/${r.iid}`).expect(204);
      expect(gone(await request(http).get(`/api/v1/invitations/${r.token}`))).toEqual(
        invalid('revoked'),
      );
      expect(gone(await call('post', r.inviteeToken, `/invitations/${r.token}/accept`))).toEqual(
        invalid('revoked'),
      );
    });

    it('같은 곳으로 새 초대를 받으면 앞 링크는 replaced("새 초대 메일의 링크")이고, 새 링크로 수락한 뒤 앞 링크를 누르면 다시 수락처럼 200이다', async () => {
      const inv = await invited('gone-rep');
      // 재발송 간격을 지난 것으로 만들고 같은 이메일로 다시 보낸다. 새 메일이 나가면 앞 초대는 교체(취소)된다
      await prisma.invitation.updateMany({
        where: { workspaceId: inv.workspaceId, email: inv.invitee.email },
        data: { createdAt: new Date(Date.now() - 61_000) },
      });
      await inviteMember(inv.ownerToken, inv.wid, inv.invitee.email);
      const newToken = await waitForInviteMail(inv.invitee.email, 2);
      await waitForQueueIdle();
      expect(await statusOf(inv.iid)).toBe('REVOKED');

      const old = await request(http).get(`/api/v1/invitations/${inv.token}`);
      expect(gone(old)).toEqual(invalid('replaced'));
      expect((old.body as ErrorBody).error.message).toContain(
        '새 초대 메일의 링크를 사용해 주세요',
      );
      expect(
        gone(await call('post', inv.inviteeToken, `/invitations/${inv.token}/accept`)),
      ).toEqual(invalid('replaced'));

      const accepted = await call(
        'post',
        inv.inviteeToken,
        `/invitations/${newToken}/accept`,
      ).expect(200);
      expect(accepted.body).toEqual({ data: { workspaceId: inv.wid, projectId: null } });
      // 앞 링크: 이제 같은 곳의 다른 초대를 수락해 참여 중 → 같은 수락 응답
      const again = await call('post', inv.inviteeToken, `/invitations/${inv.token}/accept`).expect(
        200,
      );
      expect(again.body).toEqual(accepted.body);
      expect(gone(await request(http).get(`/api/v1/invitations/${inv.token}`))).toEqual(
        invalid('accepted'),
      );
    });

    it('이미 수락해 참여 중이면 링크·목록 어느 쪽으로 다시 수락해도 200(같은 응답, 기록은 한 번)이고, 받는 사람이 아니거나 내보내졌으면 accepted 오류다', async () => {
      const inv = await invited('re-acc');
      const first = await call('post', inv.inviteeToken, `/invitations/${inv.token}/accept`).expect(
        200,
      );
      expect(first.body).toEqual({ data: { workspaceId: inv.wid, projectId: null } });
      const viaLink = await call(
        'post',
        inv.inviteeToken,
        `/invitations/${inv.token}/accept`,
      ).expect(200);
      const viaList = await call(
        'post',
        inv.inviteeToken,
        `/me/invitations/${inv.iid}/accept`,
      ).expect(200);
      expect(viaLink.body).toEqual(first.body);
      expect(viaList.body).toEqual(first.body);
      expect(
        await prisma.activityLog.count({
          where: { workspaceId: inv.workspaceId, action: 'invitation.accepted' },
        }),
      ).toBe(1);

      // 다른 사람이 같은 링크로 수락하면: 이메일이 담긴 403이 아니라 "이미 수락됨"
      const stranger = await createUser('re-acc-stranger');
      const byStranger = await call(
        'post',
        await accessOf(stranger.id),
        `/invitations/${inv.token}/accept`,
      );
      expect(gone(byStranger)).toEqual(invalid('accepted'));
      expect(JSON.stringify(byStranger.body)).not.toContain(inv.invitee.email);

      // 수락한 뒤 내보내졌으면 다시 수락해도 참여하지 않는다 (새 초대가 필요)
      await call(
        'delete',
        inv.ownerToken,
        `/workspaces/${inv.wid}/members/${inv.invitee.publicId}`,
      ).expect(204);
      expect(
        gone(await call('post', inv.inviteeToken, `/invitations/${inv.token}/accept`)),
      ).toEqual(invalid('accepted'));
      expect(
        gone(await call('post', inv.inviteeToken, `/me/invitations/${inv.iid}/accept`)),
      ).toEqual({ status: 404, code: 'NOT_FOUND', reason: 'accepted' });
      expect(
        await prisma.workspaceMember.count({
          where: { workspaceId: inv.workspaceId, userId: inv.invitee.id },
        }),
      ).toBe(0);
    });

    it('광고주 초대의 응답에는 워크스페이스 id가 없다 (발송·링크 조회·목록·수락·다시 수락). 워크스페이스 초대는 그대로 있다', async () => {
      const owner = await createUser('cl-ws-owner');
      const client = await createUser('cl-ws-client');
      const ownerToken = await accessOf(owner.id);
      const { wid } = await createWorkspace(ownerToken);
      const { pid } = await createProject(ownerToken, wid);

      const sent = await call('post', ownerToken, `/projects/${pid}/clients/invitations`, {
        email: client.email,
      }).expect(201);
      type View = { data: { workspace: Record<string, string>; project: { id: string } | null } };
      expect((sent.body as View).data.workspace).toEqual({ name: 'inv-ws' });
      expect((sent.body as View).data.project?.id).toBe(pid);

      const token = await waitForInviteMail(client.email);
      await waitForQueueIdle();
      const viewed = await request(http).get(`/api/v1/invitations/${token}`).expect(200);
      expect((viewed.body as View).data.workspace).toEqual({ name: 'inv-ws' });
      expect(JSON.stringify(viewed.body)).not.toContain(wid);

      const clientToken = await accessOf(client.id);
      const mine = await call('get', clientToken, '/me/invitations').expect(200);
      const list = (mine.body as { data: View['data'][] }).data;
      expect(list.map((i) => i.workspace)).toEqual([{ name: 'inv-ws' }]);

      const accepted = await call('post', clientToken, `/invitations/${token}/accept`).expect(200);
      expect(accepted.body).toEqual({ data: { workspaceId: null, projectId: pid } });
      const again = await call('post', clientToken, `/invitations/${token}/accept`).expect(200);
      expect(again.body).toEqual(accepted.body);

      // 워크스페이스(멤버) 초대는 id를 그대로 준다
      const member = await createUser('cl-ws-member');
      const res = await call('post', ownerToken, `/workspaces/${wid}/invitations`, {
        email: member.email,
        role: 'MEMBER',
      }).expect(201);
      expect((res.body as View).data.workspace).toEqual({ id: wid, name: 'inv-ws' });
    });
  });

  describe('멤버 활동 기록의 이름', () => {
    it('역할 변경·내보내기·나가기 기록에 대상의 공개 ID와 그때의 이름이 남는다', async () => {
      const owner = await createUser('nm-owner');
      const kicked = await createUser('nm-kicked');
      const leaver = await createUser('nm-leaver');
      const ownerToken = await accessOf(owner.id);
      const { wid, workspaceId } = await createWorkspace(ownerToken, [
        { userId: kicked.id, role: 'MEMBER' },
        { userId: leaver.id, role: 'MEMBER' },
      ]);

      await call('patch', ownerToken, `/workspaces/${wid}/members/${kicked.publicId}`, {
        role: 'MANAGER',
      }).expect(200);
      await call('delete', ownerToken, `/workspaces/${wid}/members/${kicked.publicId}`).expect(204);
      await call(
        'delete',
        await accessOf(leaver.id),
        `/workspaces/${wid}/members/${leaver.publicId}`,
      ).expect(204);
      // 나간 뒤 이름을 바꿔도 이미 남은 기록의 이름은 그대로다
      await prisma.user.update({ where: { id: leaver.id }, data: { name: 'nm-renamed' } });

      const logs = await prisma.activityLog.findMany({
        where: { workspaceId, action: { startsWith: 'member.' } },
        orderBy: { id: 'asc' },
      });
      expect(logs.map((l) => [l.action, l.payload])).toEqual([
        [
          'member.role_changed',
          {
            userId: kicked.publicId,
            name: 'nm-kicked',
            before: { role: 'MEMBER' },
            after: { role: 'MANAGER' },
          },
        ],
        ['member.removed', { userId: kicked.publicId, name: 'nm-kicked', role: 'MANAGER' }],
        ['member.left', { userId: leaver.publicId, name: 'nm-leaver', role: 'MEMBER' }],
      ]);
    });
  });

  describe('일괄 초대의 빈 칸', () => {
    it('빈 문자열·공백·줄바꿈만 있는 칸은 EMPTY로 건너뛰고(오류·발송 수에 들어가지 않음), 결과는 요청과 같은 순서·개수다', async () => {
      const owner = await createUser('blank-owner');
      const ownerToken = await accessOf(owner.id);
      const { wid, workspaceId } = await createWorkspace(ownerToken);
      const ok = email('blank-ok');
      const blanks = ['', '\r', '   ', '\t\r\n', '　'];

      const res = await call('post', ownerToken, `/workspaces/${wid}/invitations/bulk`, {
        emails: [blanks[0], ok, ...blanks.slice(1)],
        role: 'MEMBER',
      }).expect(200);
      type Item = { input: string; email: string | null; result: string; invitation: unknown };
      const body = res.body as { data: { results: Item[]; counts: Record<string, number> } };
      expect(
        body.data.results.map((r) => [r.input, r.email, r.result, r.invitation === null]),
      ).toEqual([
        ['', null, 'EMPTY', true],
        [ok, ok, 'INVITED', false],
        ...blanks.slice(1).map((b) => [b, null, 'EMPTY', true]),
      ]);
      expect(body.data.counts).toMatchObject({ INVITED: 1, INVALID_EMAIL: 0, EMPTY: 5 });
      // 빈 칸은 초대·생성 기록을 만들지 않는다 (재발송 간격·하루 발송 상한에 세지 않음)
      expect(await prisma.invitation.count({ where: { workspaceId } })).toBe(1);
      expect(
        await prisma.activityLog.count({ where: { workspaceId, action: 'invitation.created' } }),
      ).toBe(1);
      await waitForInviteMail(ok);
      await waitForQueueIdle();
    });
  });
});
