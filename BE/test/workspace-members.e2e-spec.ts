// 워크스페이스 멤버·초대 변경이 같은 순간 겹칠 때의 동작 e2e 테스트.
// (멤버 변경과 겹친 담당자 배정, 탈퇴와 겹친 멤버십 생성, 워크스페이스 행 → 프로젝트 행 잠금 순서도 함께 본다)
// 실제 앱·DB로 실행하고, 메일 발송만 가짜로 바꾼다.
// 실행: npm run test:e2e   (MySQL 필요)
//
// [동시에 들어온 요청을 재현하는 방법]
//   테스트가 직접 트랜잭션을 열어 행 잠금을 먼저 잡고("앞선 요청"), 그 상태에서 API 요청을 보낸다.
//   API 요청은 잠금에서 기다리게 되고, 그 사이 테스트 트랜잭션이 행을 바꾸고 커밋한다.
//   → "API가 대상을 확인한 뒤, 실제로 바꾸기 직전에 다른 요청이 먼저 끝난" 상황이 매번 같은 순서로 만들어진다.
//   앞선 요청은 앱과 다른 DB 클라이언트(other)로 실행한다. 앱의 커넥션을 빌려 쓰면 API 요청이
//   새 커넥션을 여는 동안(수 초 걸릴 수 있음) 기다리게 되어, 잠금에 닿기 전에 앞선 요청이 끝나 버린다.
import { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { Prisma, PrismaClient } from '../src/generated/prisma/client';
import { prismaAdapter } from '../src/core/infra/prisma/prisma.service';
import request, { Response } from 'supertest';
import type { App } from 'supertest/types';
import { Mail, MailService } from '../src/core/infra/mail/mail.service';
import { PrismaService } from '../src/core/infra/prisma/prisma.service';
import { AuthService } from '../src/domains/auth/auth.service';
import { waitUntilBlocked } from './lock-wait';

const run = Date.now();
const email = (name: string) => `wsm-${name}.${run}@example.com`;
let seq = 0;
const publicId = () => `01WSM${String(run).slice(-12)}${String(++seq).padStart(9, '0')}`;

describe('워크스페이스 멤버·초대 동시 변경 (e2e)', () => {
  let app: NestExpressApplication;
  let http: App;
  let prisma: PrismaService;
  let auth: AuthService;
  let other: PrismaClient; // "앞선 요청" 전용 DB 클라이언트 (DATABASE_URL은 setup-env.ts가 테스트 DB로 바꿔 둠)
  const sentTo: string[] = [];

  /**
   * 초대 메일이 이 주소로 갈 때까지 기다린다.
   * 초대 메일은 큐를 거쳐 워커가 보내고, 워커는 보내기 직전에 초대 행을 잠깐 잠근다 (invitation.service.ts deliverInvitationMail).
   * 초대 행 잠금으로 "앞선 요청"을 만드는 테스트는 워커가 끝난 뒤에 시작해야, 그 잠금을 기다리는 쪽이 API 요청뿐이다.
   */
  const waitForInviteMail = async (to: string) => {
    const deadline = Date.now() + 5000;
    while (!sentTo.includes(to)) {
      if (Date.now() > deadline) throw new Error(`초대 메일이 오지 않음: ${to}`);
      await new Promise((r) => setTimeout(r, 25));
    }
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
    other = new PrismaClient({ adapter: prismaAdapter() });
    await other.$connect();
    // 앱 쪽 커넥션을 여러 개 미리 열어 둔다 (API 요청이 커넥션을 새로 여느라 늦어지지 않게)
    await Promise.all([1, 2, 3, 4].map(() => prisma.$queryRaw`SELECT SLEEP(0.05)`));

    // 초대 메일은 보내지 않고 받는 주소만 모은다 (이 테스트는 메일 내용을 쓰지 않음. 도착 여부만 기다리는 데 쓴다)
    jest.spyOn(MailService.prototype, 'send').mockImplementation((m: Mail) => {
      sentTo.push(m.to);
      return Promise.resolve();
    });
  });

  afterAll(async () => {
    jest.restoreAllMocks();
    await other?.$disconnect();
    await app?.close(); // 앱 시작에 실패했으면 app이 없다 (원래 오류가 가려지지 않게)
  });

  // ---------- 도우미 ----------

  const createUser = (name: string) =>
    prisma.user.create({
      data: { publicId: publicId(), email: email(name), name, emailVerifiedAt: new Date() },
    });

  /** 로그인 API(분당 5회 제한)를 거치지 않고 Access Token을 만든다 */
  const accessOf = async (userId: bigint) => {
    const user = await prisma.user.findUniqueOrThrow({ where: { id: userId } });
    return (await auth.startSession(user, {})).accessToken;
  };

  type Method = 'get' | 'post' | 'put' | 'patch' | 'delete';
  /** /api/v1 아래 경로로 이 Access Token의 요청을 만든다 (body가 있으면 함께 보낸다) */
  const call = (method: Method, token: string, path: string, body?: object) => {
    const req = request(http)[method](`/api/v1${path}`).set('Authorization', `Bearer ${token}`);
    return body ? req.send(body) : req;
  };

  /** OWNER가 워크스페이스를 만들고, members의 사용자들을 주어진 역할로 넣는다 */
  const createWorkspace = async (
    ownerAccess: string,
    members: { userId: bigint; role: 'MANAGER' | 'MEMBER' }[] = [],
  ) => {
    const res = await call('post', ownerAccess, '/workspaces', {
      name: 'members-ws',
      businessType: 'STUDIO',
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

  /**
   * "앞선 요청"이 잠금을 잡고 있는 동안 API 요청을 보내고, 앞선 요청이 바꾼 내용을 커밋한 뒤 응답을 받는다.
   *   lock   : 앞선 요청이 먼저 잡는 행 잠금
   *   send   : 기다리게 될 API 요청
   *   change : 앞선 요청이 커밋할 변경
   */
  async function whileAnotherRequestHolds(
    lock: (tx: Prisma.TransactionClient) => Promise<unknown>,
    send: () => request.Test,
    change: (tx: Prisma.TransactionClient) => Promise<unknown>,
  ): Promise<Response> {
    const { pending } = await other.$transaction(
      async (tx) => {
        await lock(tx);
        // then()을 불러야 요청이 실제로 나간다. 응답은 커밋 뒤에 받으므로 Promise만 꺼내 둔다
        const pending = send().then((r) => r);
        // API가 대상을 확인하고 이 트랜잭션의 잠금에서 기다리는 단계까지 온 것을 확인한다 (test/lock-wait.ts)
        await waitUntilBlocked(tx, pending);
        await change(tx);
        return { pending }; // 객체로 감싸야 커밋 전에 응답을 기다리지 않는다
      },
      { timeout: 10_000 },
    );
    return pending;
  }

  /** 멤버를 바꾸는 요청처럼 워크스페이스 행 → 대상 멤버 행 순서로 잠근다 */
  const lockMemberRow = async (
    tx: Prisma.TransactionClient,
    workspaceId: bigint,
    userId: bigint,
  ) => {
    await tx.$queryRaw`SELECT id FROM workspaces WHERE id = ${workspaceId} FOR UPDATE`;
    await tx.$queryRaw`
      SELECT id FROM workspace_members
      WHERE workspace_id = ${workspaceId} AND user_id = ${userId} FOR UPDATE`;
  };

  /** 프로젝트를 API로 만들고 :pid를 돌려준다 */
  const createProject = async (access: string, wid: string, title: string) => {
    const res = await call('post', access, `/workspaces/${wid}/projects`, {
      title,
      clientName: `${title}-client`,
    }).expect(201);
    return (res.body as { data: { id: string } }).data.id;
  };

  const errorCode = (res: Response) => (res.body as { error: { code: string } }).error.code;

  // ---------- 초대 취소 ----------

  it('취소 처리 중에 수락이 먼저 끝나면 취소는 404이고 수락 결과가 유지된다', async () => {
    const owner = await createUser('inv-owner');
    const invitee = await createUser('inv-invitee');
    const ownerAccess = await accessOf(owner.id);
    const { wid, workspaceId } = await createWorkspace(ownerAccess);

    const created = await call('post', ownerAccess, `/workspaces/${wid}/invitations`, {
      email: invitee.email,
      role: 'MEMBER',
    }).expect(201);
    const iid = (created.body as { data: { id: string } }).data.id;
    const inv = await prisma.invitation.findUniqueOrThrow({ where: { publicId: iid } });
    await waitForInviteMail(invitee.email);

    // 앞선 요청 = 수락: 초대를 ACCEPTED로 바꾸고 멤버로 추가한다 (수락 API의 트랜잭션과 같은 변경)
    const res = await whileAnotherRequestHolds(
      (tx) => tx.$queryRaw`SELECT id FROM invitations WHERE id = ${inv.id} FOR UPDATE`,
      () => call('delete', ownerAccess, `/workspaces/${wid}/invitations/${iid}`),
      async (tx) => {
        await tx.invitation.update({
          where: { id: inv.id },
          data: { status: 'ACCEPTED', acceptedAt: new Date() },
        });
        await tx.workspaceMember.create({
          data: { workspaceId, userId: invitee.id, role: 'MEMBER' },
        });
      },
    );

    expect(res.status).toBe(404);
    expect(errorCode(res)).toBe('NOT_FOUND');
    const after = await prisma.invitation.findUniqueOrThrow({ where: { id: inv.id } });
    expect(after.status).toBe('ACCEPTED');
    expect(
      await prisma.activityLog.count({
        where: { workspaceId, action: 'invitation.revoked', targetId: inv.id },
      }),
    ).toBe(0);
  });

  // ---------- 멤버 제거·역할 변경 ----------

  it('제거 처리 중에 대상이 먼저 나가면 404이고, 같은 멤버를 두 번 내보내면 한 번만 성공한다', async () => {
    const owner = await createUser('rm-owner');
    const leaver = await createUser('rm-leaver');
    const twice = await createUser('rm-twice');
    const ownerAccess = await accessOf(owner.id);
    const { wid, workspaceId } = await createWorkspace(ownerAccess, [
      { userId: leaver.id, role: 'MEMBER' },
      { userId: twice.id, role: 'MEMBER' },
    ]);

    // 앞선 요청 = 대상의 나가기 (같은 멤버를 지운다)
    const res = await whileAnotherRequestHolds(
      (tx) => lockMemberRow(tx, workspaceId, leaver.id),
      () => call('delete', ownerAccess, `/workspaces/${wid}/members/${leaver.publicId}`),
      (tx) => tx.workspaceMember.deleteMany({ where: { workspaceId, userId: leaver.id } }),
    );
    expect(res.status).toBe(404);
    expect(errorCode(res)).toBe('NOT_FOUND');
    expect(
      await prisma.activityLog.count({ where: { workspaceId, action: 'member.removed' } }),
    ).toBe(0);

    // 같은 멤버를 두 번 연달아 내보내기
    const statuses = await Promise.all(
      [0, 1].map(() =>
        call('delete', ownerAccess, `/workspaces/${wid}/members/${twice.publicId}`).then(
          (r) => r.status,
        ),
      ),
    );
    expect(statuses.sort()).toEqual([204, 404]);
    expect(
      await prisma.activityLog.count({ where: { workspaceId, action: 'member.removed' } }),
    ).toBe(1);
  });

  it('역할 변경으로는 OWNER를 줄 수 없고(400), 다른 OWNER를 내리는 것은 된다', async () => {
    const owner = await createUser('grant-owner');
    const member = await createUser('grant-member');
    const coOwner = await createUser('grant-co-owner');
    const ownerAccess = await accessOf(owner.id);
    const { wid, workspaceId } = await createWorkspace(ownerAccess, [
      { userId: member.id, role: 'MEMBER' },
    ]);
    // OWNER가 둘인 상태는 API로 만들 수 없으므로 DB에 직접 넣는다
    await prisma.workspaceMember.create({
      data: { workspaceId, userId: coOwner.id, role: 'OWNER' },
    });
    const patchRole = (uid: string, role: string) =>
      call('patch', ownerAccess, `/workspaces/${wid}/members/${uid}`, { role });

    const granted = await patchRole(member.publicId, 'OWNER');
    expect(granted.status).toBe(400);
    expect(errorCode(granted)).toBe('VALIDATION_FAILED');
    const still = await prisma.workspaceMember.findFirstOrThrow({
      where: { workspaceId, userId: member.id },
    });
    expect(still.role).toBe('MEMBER');

    await patchRole(coOwner.publicId, 'MANAGER').expect(200);
  });

  it('역할 변경 처리 중에 대상이 먼저 나가면 404이다', async () => {
    const owner = await createUser('role-owner');
    const leaver = await createUser('role-leaver');
    const ownerAccess = await accessOf(owner.id);
    const { wid, workspaceId } = await createWorkspace(ownerAccess, [
      { userId: leaver.id, role: 'MEMBER' },
    ]);

    const res = await whileAnotherRequestHolds(
      (tx) => lockMemberRow(tx, workspaceId, leaver.id),
      () =>
        call('patch', ownerAccess, `/workspaces/${wid}/members/${leaver.publicId}`, {
          role: 'MANAGER',
        }),
      (tx) => tx.workspaceMember.deleteMany({ where: { workspaceId, userId: leaver.id } }),
    );
    expect(res.status).toBe(404);
    expect(errorCode(res)).toBe('NOT_FOUND');
    expect(
      await prisma.activityLog.count({ where: { workspaceId, action: 'member.role_changed' } }),
    ).toBe(0);
  });

  it('MANAGER가 MEMBER를 내보내는 중에 대상이 MANAGER가 되면 바뀐 역할 기준으로 403이다', async () => {
    const owner = await createUser('perm-owner');
    const manager = await createUser('perm-manager');
    const target = await createUser('perm-target');
    const ownerAccess = await accessOf(owner.id);
    const { wid, workspaceId } = await createWorkspace(ownerAccess, [
      { userId: manager.id, role: 'MANAGER' },
      { userId: target.id, role: 'MEMBER' },
    ]);
    const managerAccess = await accessOf(manager.id);

    // 앞선 요청 = OWNER의 역할 변경 (MEMBER → MANAGER)
    const res = await whileAnotherRequestHolds(
      (tx) => lockMemberRow(tx, workspaceId, target.id),
      () => call('delete', managerAccess, `/workspaces/${wid}/members/${target.publicId}`),
      (tx) =>
        tx.workspaceMember.updateMany({
          where: { workspaceId, userId: target.id },
          data: { role: 'MANAGER' },
        }),
    );
    expect(res.status).toBe(403);
    expect(errorCode(res)).toBe('FORBIDDEN');
    const still = await prisma.workspaceMember.findFirst({
      where: { workspaceId, userId: target.id },
    });
    expect(still?.role).toBe('MANAGER');
  });

  // ---------- 요청한 사람의 역할이 그 사이 바뀐 경우 ----------

  /** OWNER를 하나 더 둔다 (createWorkspace는 MANAGER·MEMBER만 넣으므로 직접 넣는다) */
  const addOwner = (workspaceId: bigint, userId: bigint) =>
    prisma.workspaceMember.create({ data: { workspaceId, userId, role: 'OWNER' } });

  /** 워크스페이스 행 FOR UPDATE: 멤버 변경·초대 발송·삭제가 먼저 잡는 잠금 */
  const lockWorkspaceRow = (tx: Prisma.TransactionClient, workspaceId: bigint) =>
    tx.$queryRaw`SELECT id FROM workspaces WHERE id = ${workspaceId} FOR UPDATE`;

  it('역할 변경 처리 중에 다른 OWNER가 요청한 OWNER를 MEMBER로 내리면 403이고 대상 역할은 그대로다', async () => {
    const ownerA = await createUser('me-role-a');
    const ownerB = await createUser('me-role-b');
    const target = await createUser('me-role-target');
    const accessA = await accessOf(ownerA.id);
    const { wid, workspaceId } = await createWorkspace(accessA, [
      { userId: target.id, role: 'MEMBER' },
    ]);
    await addOwner(workspaceId, ownerB.id);

    // 앞선 요청 = OWNER B가 A를 MEMBER로 내림
    const res = await whileAnotherRequestHolds(
      (tx) => lockWorkspaceRow(tx, workspaceId),
      () =>
        call('patch', accessA, `/workspaces/${wid}/members/${target.publicId}`, {
          role: 'MANAGER',
        }),
      (tx) =>
        tx.workspaceMember.updateMany({
          where: { workspaceId, userId: ownerA.id },
          data: { role: 'MEMBER' },
        }),
    );
    expect(res.status).toBe(403);
    expect(errorCode(res)).toBe('FORBIDDEN');
    const still = await prisma.workspaceMember.findFirstOrThrow({
      where: { workspaceId, userId: target.id },
    });
    expect(still.role).toBe('MEMBER');
    expect(
      await prisma.activityLog.count({ where: { workspaceId, action: 'member.role_changed' } }),
    ).toBe(0);
  });

  it('MANAGER가 MEMBER를 내보내는 중에 그 MANAGER가 먼저 내보내지면 404이고 대상은 남는다', async () => {
    const owner = await createUser('me-rm-owner');
    const manager = await createUser('me-rm-manager');
    const target = await createUser('me-rm-target');
    const ownerAccess = await accessOf(owner.id);
    const { wid, workspaceId } = await createWorkspace(ownerAccess, [
      { userId: manager.id, role: 'MANAGER' },
      { userId: target.id, role: 'MEMBER' },
    ]);
    const managerAccess = await accessOf(manager.id);

    // 앞선 요청 = OWNER가 MANAGER를 내보냄
    const res = await whileAnotherRequestHolds(
      (tx) => lockWorkspaceRow(tx, workspaceId),
      () => call('delete', managerAccess, `/workspaces/${wid}/members/${target.publicId}`),
      (tx) => tx.workspaceMember.deleteMany({ where: { workspaceId, userId: manager.id } }),
    );
    expect(res.status).toBe(404);
    expect(errorCode(res)).toBe('NOT_FOUND');
    expect(await prisma.workspaceMember.count({ where: { workspaceId, userId: target.id } })).toBe(
      1,
    );
    expect(
      await prisma.activityLog.count({ where: { workspaceId, action: 'member.removed' } }),
    ).toBe(0);
  });

  it('워크스페이스 삭제 처리 중에 요청한 OWNER가 먼저 강등되면 403이고 삭제되지 않는다', async () => {
    const ownerA = await createUser('me-del-a');
    const ownerB = await createUser('me-del-b');
    const accessA = await accessOf(ownerA.id);
    const { wid, workspaceId } = await createWorkspace(accessA);
    await addOwner(workspaceId, ownerB.id);

    // 앞선 요청 = OWNER B가 A를 MANAGER로 내림
    const res = await whileAnotherRequestHolds(
      (tx) => lockWorkspaceRow(tx, workspaceId),
      () => call('delete', accessA, `/workspaces/${wid}`),
      (tx) =>
        tx.workspaceMember.updateMany({
          where: { workspaceId, userId: ownerA.id },
          data: { role: 'MANAGER' },
        }),
    );
    expect(res.status).toBe(403);
    expect(errorCode(res)).toBe('FORBIDDEN');
    const ws = await prisma.workspace.findUniqueOrThrow({ where: { id: workspaceId } });
    expect(ws.deletedAt).toBeNull();
    expect(
      await prisma.activityLog.count({ where: { workspaceId, action: 'workspace.deleted' } }),
    ).toBe(0);
  });

  it('삭제 처리 중에 같은 워크스페이스의 삭제가 먼저 끝나면 404이고 처음 삭제 시각이 유지된다', async () => {
    const owner = await createUser('me-del-twice');
    const ownerAccess = await accessOf(owner.id);
    const { wid, workspaceId } = await createWorkspace(ownerAccess);
    const firstDeletedAt = new Date('2026-01-01T00:00:00Z');

    // 앞선 요청 = 같은 워크스페이스의 삭제가 먼저 커밋됨
    const res = await whileAnotherRequestHolds(
      (tx) => lockWorkspaceRow(tx, workspaceId),
      () => call('delete', ownerAccess, `/workspaces/${wid}`),
      (tx) =>
        tx.workspace.update({ where: { id: workspaceId }, data: { deletedAt: firstDeletedAt } }),
    );
    expect(res.status).toBe(404);
    expect(errorCode(res)).toBe('NOT_FOUND');
    const ws = await prisma.workspace.findUniqueOrThrow({ where: { id: workspaceId } });
    expect(ws.deletedAt?.toISOString()).toBe(firstDeletedAt.toISOString());
    expect(
      await prisma.activityLog.count({ where: { workspaceId, action: 'workspace.deleted' } }),
    ).toBe(0);
  });

  // ---------- 탈퇴와 겹친 멤버십 생성 ----------

  /** 회원 탈퇴 트랜잭션처럼 사용자 행 → 그 사용자의 멤버 행 순서로 잠근다 */
  const lockWithdrawingUser = async (tx: Prisma.TransactionClient, userId: bigint) => {
    await tx.$queryRaw`SELECT id FROM users WHERE id = ${userId} FOR UPDATE`;
    await tx.$queryRaw`SELECT id FROM workspace_members WHERE user_id = ${userId} FOR UPDATE`;
  };
  const markWithdrawn = (tx: Prisma.TransactionClient, userId: bigint) =>
    tx.user.update({
      where: { id: userId },
      data: { status: 'WITHDRAWN', deletedAt: new Date() },
    });

  it('초대 수락 처리 중에 같은 계정의 탈퇴가 먼저 끝나면 401이고 멤버십이 생기지 않는다', async () => {
    const owner = await createUser('wd-acc-owner');
    const invitee = await createUser('wd-acc-invitee');
    const ownerAccess = await accessOf(owner.id);
    const inviteeAccess = await accessOf(invitee.id);
    const { wid, workspaceId } = await createWorkspace(ownerAccess);
    const created = await call('post', ownerAccess, `/workspaces/${wid}/invitations`, {
      email: invitee.email,
      role: 'MANAGER',
    }).expect(201);
    const iid = (created.body as { data: { id: string } }).data.id;

    // 앞선 요청 = 초대받은 사람의 회원 탈퇴
    const res = await whileAnotherRequestHolds(
      (tx) => lockWithdrawingUser(tx, invitee.id),
      () => call('post', inviteeAccess, `/me/invitations/${iid}/accept`),
      (tx) => markWithdrawn(tx, invitee.id),
    );
    expect(res.status).toBe(401);
    expect(errorCode(res)).toBe('UNAUTHORIZED');
    expect(await prisma.workspaceMember.count({ where: { workspaceId, userId: invitee.id } })).toBe(
      0,
    );
    const inv = await prisma.invitation.findUniqueOrThrow({ where: { publicId: iid } });
    expect(inv.status).toBe('PENDING');
  });

  it('워크스페이스 생성 처리 중에 같은 계정의 탈퇴가 먼저 끝나면 401이고 워크스페이스가 생기지 않는다', async () => {
    const user = await createUser('wd-create');
    const access = await accessOf(user.id);

    // 앞선 요청 = 같은 계정의 회원 탈퇴
    const res = await whileAnotherRequestHolds(
      (tx) => lockWithdrawingUser(tx, user.id),
      () => call('post', access, '/workspaces', { name: 'withdrawn-ws', businessType: 'STUDIO' }),
      (tx) => markWithdrawn(tx, user.id),
    );
    expect(res.status).toBe(401);
    expect(errorCode(res)).toBe('UNAUTHORIZED');
    expect(await prisma.workspace.count({ where: { createdById: user.id } })).toBe(0);
    expect(await prisma.workspaceMember.count({ where: { userId: user.id } })).toBe(0);
  });

  /** 회원 탈퇴 트랜잭션처럼 계정을 탈퇴 상태로 바꾸고 워크스페이스·프로젝트 멤버십을 지운다 */
  const withdrawMemberships = async (tx: Prisma.TransactionClient, userId: bigint) => {
    await markWithdrawn(tx, userId);
    await tx.workspaceMember.deleteMany({ where: { userId } });
    await tx.projectMember.deleteMany({ where: { userId } });
  };

  it('담당자 배정 처리 중에 대상의 회원 탈퇴가 먼저 끝나면 404이고 배정이 남지 않는다', async () => {
    const owner = await createUser('wd-asg-owner');
    const member = await createUser('wd-asg-member');
    const ownerAccess = await accessOf(owner.id);
    const { wid } = await createWorkspace(ownerAccess, [{ userId: member.id, role: 'MEMBER' }]);
    const pid = await createProject(ownerAccess, wid, 'wd-asg-project');

    // 앞선 요청 = 대상 멤버의 회원 탈퇴 (OWNER가 아니므로 워크스페이스 행은 잠그지 않는다)
    const res = await whileAnotherRequestHolds(
      (tx) => lockWithdrawingUser(tx, member.id),
      () => call('post', ownerAccess, `/projects/${pid}/assignees`, { userId: member.publicId }),
      (tx) => withdrawMemberships(tx, member.id),
    );
    expect(res.status).toBe(404);
    expect(errorCode(res)).toBe('NOT_FOUND');
    expect(await prisma.projectMember.count({ where: { userId: member.id } })).toBe(0);
  });

  it('프로젝트 생성 처리 중에 지정한 담당자의 회원 탈퇴가 먼저 끝나면 400이고 프로젝트가 생기지 않는다', async () => {
    const owner = await createUser('wd-asg-c-owner');
    const member = await createUser('wd-asg-c-member');
    const ownerAccess = await accessOf(owner.id);
    const { wid, workspaceId } = await createWorkspace(ownerAccess, [
      { userId: member.id, role: 'MEMBER' },
    ]);

    // 앞선 요청 = 지정한 담당자의 회원 탈퇴
    const res = await whileAnotherRequestHolds(
      (tx) => lockWithdrawingUser(tx, member.id),
      () =>
        call('post', ownerAccess, `/workspaces/${wid}/projects`, {
          title: 'wd-asg-c-project',
          clientName: 'c',
          assigneeIds: [member.publicId],
        }),
      (tx) => withdrawMemberships(tx, member.id),
    );
    expect(res.status).toBe(400);
    expect(errorCode(res)).toBe('VALIDATION_FAILED');
    expect((res.body as { error: { details: string[] } }).error.details).toEqual([member.publicId]);
    expect(await prisma.project.count({ where: { workspaceId } })).toBe(0);
    expect(await prisma.projectMember.count({ where: { userId: member.id } })).toBe(0);
  });

  // ---------- 만료된 초대 취소 ----------

  it('만료된 초대는 취소할 수 없고(404) 상태와 활동 기록이 그대로다', async () => {
    const owner = await createUser('exp-owner');
    const ownerAccess = await accessOf(owner.id);
    const { wid, workspaceId } = await createWorkspace(ownerAccess);
    const pid = await createProject(ownerAccess, wid, 'exp-project');

    const wsInv = await call('post', ownerAccess, `/workspaces/${wid}/invitations`, {
      email: email('exp-member'),
      role: 'MEMBER',
    }).expect(201);
    const clientInv = await call('post', ownerAccess, `/projects/${pid}/clients/invitations`, {
      email: email('exp-client'),
    }).expect(201);
    const wsIid = (wsInv.body as { data: { id: string } }).data.id;
    const clientIid = (clientInv.body as { data: { id: string } }).data.id;
    // 7일이 지난 것처럼 만든다 (DB 값은 PENDING 그대로, 목록에서는 EXPIRED로 보인다)
    await prisma.invitation.updateMany({
      where: { publicId: { in: [wsIid, clientIid] } },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });

    const wsRes = await call('delete', ownerAccess, `/workspaces/${wid}/invitations/${wsIid}`);
    const clientRes = await call(
      'delete',
      ownerAccess,
      `/projects/${pid}/clients/invitations/${clientIid}`,
    );
    expect([wsRes.status, clientRes.status]).toEqual([404, 404]);
    expect(errorCode(wsRes)).toBe('NOT_FOUND');
    expect(errorCode(clientRes)).toBe('NOT_FOUND');

    const after = await prisma.invitation.findMany({
      where: { publicId: { in: [wsIid, clientIid] } },
    });
    expect(after.map((i) => i.status)).toEqual(['PENDING', 'PENDING']);
    expect(
      await prisma.activityLog.count({ where: { workspaceId, action: 'invitation.revoked' } }),
    ).toBe(0);
  });

  // ---------- 담당자 배정과 겹친 내보내기 ----------

  it('담당자 배정 처리 중에 대상이 워크스페이스에서 먼저 내보내지면 404이고 배정이 남지 않는다', async () => {
    const owner = await createUser('asg-owner');
    const member = await createUser('asg-member');
    const ownerAccess = await accessOf(owner.id);
    const { wid, workspaceId } = await createWorkspace(ownerAccess, [
      { userId: member.id, role: 'MEMBER' },
    ]);
    const pid = await createProject(ownerAccess, wid, 'asg-project');

    // 앞선 요청 = OWNER가 그 멤버를 내보냄 (멤버 행과 담당자 배정을 지운다)
    const res = await whileAnotherRequestHolds(
      (tx) => lockWorkspaceRow(tx, workspaceId),
      () => call('post', ownerAccess, `/projects/${pid}/assignees`, { userId: member.publicId }),
      async (tx) => {
        await tx.workspaceMember.deleteMany({ where: { workspaceId, userId: member.id } });
        await tx.projectMember.deleteMany({
          where: { userId: member.id, role: 'ASSIGNEE', project: { workspaceId } },
        });
      },
    );
    expect(res.status).toBe(404);
    expect(errorCode(res)).toBe('NOT_FOUND');
    expect(await prisma.projectMember.count({ where: { userId: member.id } })).toBe(0);
  });

  it('프로젝트 생성 처리 중에 지정한 담당자가 먼저 내보내지면 400이고 프로젝트가 생기지 않는다', async () => {
    const owner = await createUser('asg-c-owner');
    const member = await createUser('asg-c-member');
    const ownerAccess = await accessOf(owner.id);
    const { wid, workspaceId } = await createWorkspace(ownerAccess, [
      { userId: member.id, role: 'MEMBER' },
    ]);

    // 앞선 요청 = OWNER가 그 멤버를 내보냄
    const res = await whileAnotherRequestHolds(
      (tx) => lockWorkspaceRow(tx, workspaceId),
      () =>
        call('post', ownerAccess, `/workspaces/${wid}/projects`, {
          title: 'asg-c-project',
          clientName: 'c',
          assigneeIds: [member.publicId],
        }),
      (tx) => tx.workspaceMember.deleteMany({ where: { workspaceId, userId: member.id } }),
    );
    expect(res.status).toBe(400);
    expect(errorCode(res)).toBe('VALIDATION_FAILED');
    expect(await prisma.project.count({ where: { workspaceId } })).toBe(0);
    expect(await prisma.projectMember.count({ where: { userId: member.id } })).toBe(0);
  });

  // ---------- 잠금 순서: 워크스페이스 행 → 프로젝트 행 ----------

  it('워크스페이스 행을 잡은 요청이 프로젝트 행을 공유 잠금으로 기다려도 프로젝트 쓰기와 교착 없이 차례로 끝난다', async () => {
    const owner = await createUser('lock-owner');
    const ownerAccess = await accessOf(owner.id);
    const { wid, workspaceId } = await createWorkspace(ownerAccess);
    const pid = await createProject(ownerAccess, wid, 'lock-project');
    const { id: projectId } = await prisma.project.findUniqueOrThrow({ where: { publicId: pid } });
    const api = (method: 'put' | 'patch' | 'post', path: string, body: object) => () =>
      call(method, ownerAccess, `/projects/${pid}${path}`, body);

    // 앞선 요청 = 광고주 초대 발송처럼 워크스페이스 행을 FOR UPDATE로 잡고, 프로젝트 ID가 들어간 행을 넣을 때의
    // 외래 키 확인처럼 프로젝트 행에 공유 잠금을 건다. 프로젝트 쓰기는 그동안 워크스페이스 행에서 기다렸다가 이어서 끝난다
    const writes: [string, () => request.Test][] = [
      ['브리프 저장', api('put', '/brief', { productName: '캔들' })],
      ['프로젝트 수정', api('patch', '', { title: 'lock-project-renamed' })],
      ['상태 변경', api('post', '/status', { status: 'BRIEFING' })],
      ['보관', api('post', '/archive', {})],
      ['보관 해제', api('post', '/unarchive', {})],
    ];
    for (const [name, send] of writes) {
      const res = await whileAnotherRequestHolds(
        (tx) => lockWorkspaceRow(tx, workspaceId),
        send,
        (tx) => tx.$queryRaw`SELECT id FROM projects WHERE id = ${projectId} FOR SHARE`,
      );
      expect({ name, status: res.status }).toEqual({ name, status: 200 });
    }
  });

  it('광고주 제외 처리 중에 그 사람의 탈퇴가 워크스페이스 행을 먼저 잡으면, 교착 없이 탈퇴가 끝난 뒤 제외는 404다', async () => {
    const owner = await createUser('lock-client-owner');
    const client = await createUser('lock-client-client');
    const ownerAccess = await accessOf(owner.id);
    const { wid, workspaceId } = await createWorkspace(ownerAccess);
    const pid = await createProject(ownerAccess, wid, 'lock-client-project');
    const { id: projectId } = await prisma.project.findUniqueOrThrow({ where: { publicId: pid } });
    await prisma.projectMember.create({ data: { projectId, userId: client.id, role: 'CLIENT' } });

    // 앞선 요청 = 회원 탈퇴(user.service.ts withdrawInTx)와 같은 순서: 워크스페이스 행을 FOR UPDATE로 잡은 뒤
    // 그 사람의 프로젝트 멤버 행을 지운다. 광고주 제외가 멤버 행을 먼저 지우고 활동 기록 INSERT에서 워크스페이스 행을
    // 기다리는 순서였다면, 두 트랜잭션이 서로를 기다려 DB가 한쪽을 교착으로 취소한다 (API 500 또는 앞선 요청 실패)
    const res = await whileAnotherRequestHolds(
      (tx) => lockWorkspaceRow(tx, workspaceId),
      () => call('delete', ownerAccess, `/projects/${pid}/clients/${client.publicId}`),
      (tx) => tx.projectMember.deleteMany({ where: { userId: client.id } }),
    );
    expect(res.status).toBe(404);
    expect(errorCode(res)).toBe('NOT_FOUND');
    expect(await prisma.projectMember.count({ where: { userId: client.id } })).toBe(0);
    expect(
      await prisma.activityLog.count({ where: { projectId, action: 'project.client_removed' } }),
    ).toBe(0);
  });

  // ---------- 광고주 스스로 나가기 ----------

  it('광고주는 받은 프로젝트에서 스스로 나가고, 나간 뒤엔 404 · 팀에 기록·알림 · 만든 공유 링크는 거둔다', async () => {
    const owner = await createUser('leave-owner');
    const client = await createUser('leave-client');
    const ownerAccess = await accessOf(owner.id);
    const clientAccess = await accessOf(client.id);
    const { wid } = await createWorkspace(ownerAccess);
    const pid = await createProject(ownerAccess, wid, 'leave-project');
    const { id: projectId } = await prisma.project.findUniqueOrThrow({ where: { publicId: pid } });
    await prisma.projectMember.create({ data: { projectId, userId: client.id, role: 'CLIENT' } });
    const link = await prisma.shareLink.create({
      data: {
        publicId: publicId(),
        projectId,
        tokenHash: `leave${run}`.padEnd(64, '0'),
        expiresAt: new Date(Date.now() + 86_400_000),
        createdById: client.id,
      },
    });

    // 팀(작업실 대표)은 이 길로 나갈 수 없다
    const team = await call('post', ownerAccess, `/projects/${pid}/clients/me/leave`);
    expect(team.status).toBe(403);

    const left = await call('post', clientAccess, `/projects/${pid}/clients/me/leave`);
    expect(left.status).toBe(204);
    expect(await prisma.projectMember.count({ where: { projectId, userId: client.id } })).toBe(0);
    expect((await call('get', clientAccess, `/projects/${pid}`)).status).toBe(404);
    expect(
      await prisma.activityLog.count({
        where: { projectId, action: 'project.client_left', actorId: client.id },
      }),
    ).toBe(1);
    expect(
      (await prisma.shareLink.findUniqueOrThrow({ where: { id: link.id } })).revokedReason,
    ).toBe('CREATOR_LEFT');
    // 알림은 활동 기록 뒤 따로 나뉘므로 잠깐 기다려 확인한다 (activity fanout)
    let notified = 0;
    for (let i = 0; i < 20 && notified === 0; i++) {
      notified = await prisma.notification.count({ where: { userId: owner.id, projectId } });
      if (!notified) await new Promise((r) => setTimeout(r, 100));
    }
    expect(notified).toBeGreaterThan(0);
    // 두 번 나가기는 404 (이미 참여자가 아니다)
    expect((await call('post', clientAccess, `/projects/${pid}/clients/me/leave`)).status).toBe(
      404,
    );
  });

  // ---------- 워크스페이스 삭제와 겹친 쓰기 ----------

  /** 워크스페이스 삭제 트랜잭션처럼 워크스페이스 행을 잡은 상태에서 삭제 시각을 채운다 */
  const markDeleted = (tx: Prisma.TransactionClient, workspaceId: bigint) =>
    tx.workspace.update({ where: { id: workspaceId }, data: { deletedAt: new Date() } });

  it('프로젝트 생성 처리 중에 워크스페이스 삭제가 먼저 끝나면 404이고 행이 남지 않는다', async () => {
    const owner = await createUser('del-write-owner');
    const ownerAccess = await accessOf(owner.id);

    // 프로젝트 생성은 삭제가 아직 커밋되지 않은 워크스페이스로 시작해야 하므로 새 워크스페이스로 본다
    const second = await createWorkspace(ownerAccess);
    const project = await whileAnotherRequestHolds(
      (tx) => lockWorkspaceRow(tx, second.workspaceId),
      () =>
        call('post', ownerAccess, `/workspaces/${second.wid}/projects`, {
          title: 'del-write-new',
          clientName: 'c',
        }),
      (tx) => markDeleted(tx, second.workspaceId),
    );
    expect(project.status).toBe(404);
    expect(await prisma.project.count({ where: { workspaceId: second.workspaceId } })).toBe(0);
    expect(
      await prisma.activityLog.count({
        where: { workspaceId: second.workspaceId, action: 'project.created' },
      }),
    ).toBe(0);
  });

  it('역할 변경·이름 변경 처리 중에 워크스페이스 삭제가 먼저 끝나면 404이고 바뀌지 않는다', async () => {
    const owner = await createUser('del-mem-owner');
    const member = await createUser('del-mem-member');
    const ownerAccess = await accessOf(owner.id);

    const a = await createWorkspace(ownerAccess, [{ userId: member.id, role: 'MEMBER' }]);
    const roleRes = await whileAnotherRequestHolds(
      (tx) => lockWorkspaceRow(tx, a.workspaceId),
      () =>
        call('patch', ownerAccess, `/workspaces/${a.wid}/members/${member.publicId}`, {
          role: 'MANAGER',
        }),
      (tx) => markDeleted(tx, a.workspaceId),
    );
    expect(roleRes.status).toBe(404);
    const m = await prisma.workspaceMember.findFirstOrThrow({
      where: { workspaceId: a.workspaceId, userId: member.id },
    });
    expect(m.role).toBe('MEMBER');
    expect(
      await prisma.activityLog.count({
        where: { workspaceId: a.workspaceId, action: 'member.role_changed' },
      }),
    ).toBe(0);

    const b = await createWorkspace(ownerAccess);
    const renameRes = await whileAnotherRequestHolds(
      (tx) => lockWorkspaceRow(tx, b.workspaceId),
      () => call('patch', ownerAccess, `/workspaces/${b.wid}`, { name: 'renamed-after-delete' }),
      (tx) => markDeleted(tx, b.workspaceId),
    );
    expect(renameRes.status).toBe(404);
    const ws = await prisma.workspace.findUniqueOrThrow({ where: { id: b.workspaceId } });
    expect(ws.name).toBe('members-ws');
    expect(
      await prisma.activityLog.count({
        where: { workspaceId: b.workspaceId, action: 'workspace.updated' },
      }),
    ).toBe(0);
  });

  it('이름 변경 처리 중에 다른 OWNER가 요청한 OWNER를 MEMBER로 내리면 403이고 이름은 그대로다', async () => {
    const ownerA = await createUser('ren-role-a');
    const ownerB = await createUser('ren-role-b');
    const accessA = await accessOf(ownerA.id);
    const { wid, workspaceId } = await createWorkspace(accessA);
    await prisma.workspaceMember.create({
      data: { workspaceId, userId: ownerB.id, role: 'OWNER' },
    });

    const res = await whileAnotherRequestHolds(
      (tx) => lockWorkspaceRow(tx, workspaceId),
      () => call('patch', accessA, `/workspaces/${wid}`, { name: 'renamed-by-demoted' }),
      (tx) =>
        tx.workspaceMember.updateMany({
          where: { workspaceId, userId: ownerA.id },
          data: { role: 'MEMBER' },
        }),
    );
    expect(res.status).toBe(403);
    const ws = await prisma.workspace.findUniqueOrThrow({ where: { id: workspaceId } });
    expect(ws.name).toBe('members-ws');
  });

  // ---------- 초대 발송과 겹친 멤버 합류 ----------

  it('초대 발송 처리 중에 받는 사람이 먼저 멤버가 되면 409 ALREADY_MEMBER이고 초대가 생기지 않는다', async () => {
    const owner = await createUser('join-race-owner');
    const invitee = await createUser('join-race-invitee');
    const ownerAccess = await accessOf(owner.id);
    const { wid, workspaceId } = await createWorkspace(ownerAccess);

    // 앞선 요청 = 그 사람이 다른 초대를 수락해 멤버로 합류
    const res = await whileAnotherRequestHolds(
      (tx) => lockWorkspaceRow(tx, workspaceId),
      () =>
        call('post', ownerAccess, `/workspaces/${wid}/invitations`, {
          email: invitee.email,
          role: 'MANAGER',
        }),
      (tx) =>
        tx.workspaceMember.create({ data: { workspaceId, userId: invitee.id, role: 'MEMBER' } }),
    );
    expect(res.status).toBe(409);
    expect(errorCode(res)).toBe('ALREADY_MEMBER');
    expect(await prisma.invitation.count({ where: { workspaceId, email: invitee.email } })).toBe(0);
  });

  // ---------- 활동할 수 없는 계정(정지·탈퇴)과 OWNER ----------

  /** 이 워크스페이스의 멤버 역할 (사용자 id → 역할). 나간 사람은 빠진다 */
  const rolesOf = async (workspaceId: bigint) =>
    new Map(
      (await prisma.workspaceMember.findMany({ where: { workspaceId } })).map((m) => [
        m.userId,
        m.role,
      ]),
    );
  const transferLogs = (workspaceId: bigint) =>
    prisma.activityLog.count({ where: { workspaceId, action: 'workspace.ownership_transferred' } });

  it('이용 정지된 멤버에게는 OWNER를 넘기고 나갈 수 없고(400), 다시 활동 중이 되면 넘길 수 있다', async () => {
    const owner = await createUser('susp-tr-owner');
    const target = await createUser('susp-tr-target');
    const ownerAccess = await accessOf(owner.id);
    const { wid, workspaceId } = await createWorkspace(ownerAccess, [
      { userId: target.id, role: 'MEMBER' },
    ]);
    await prisma.user.update({ where: { id: target.id }, data: { status: 'SUSPENDED' } });
    const transfer = () =>
      call('post', ownerAccess, `/workspaces/${wid}/transfer-ownership`, {
        userId: target.publicId,
        myNextRole: 'LEAVE',
      });

    const res = await transfer();
    expect(res.status).toBe(400);
    expect(errorCode(res)).toBe('VALIDATION_FAILED');
    // 아무것도 바뀌지 않는다: 원래 OWNER는 그대로 OWNER로 남고, 대상도 MEMBER 그대로
    let roles = await rolesOf(workspaceId);
    expect(roles.get(owner.id)).toBe('OWNER');
    expect(roles.get(target.id)).toBe('MEMBER');
    expect(await transferLogs(workspaceId)).toBe(0);

    // 정지가 풀린(활동 중인) 멤버에게는 그대로 넘길 수 있다
    await prisma.user.update({ where: { id: target.id }, data: { status: 'ACTIVE' } });
    await transfer().expect(200);
    roles = await rolesOf(workspaceId);
    expect(roles.get(owner.id)).toBeUndefined();
    expect(roles.get(target.id)).toBe('OWNER');
    expect(await transferLogs(workspaceId)).toBe(1);
  });

  it('OWNER 넘기기 처리 중에 대상의 회원 탈퇴가 먼저 끝나면 404이고, 원래 OWNER가 그대로 남는다', async () => {
    const owner = await createUser('wd-tr-owner');
    const target = await createUser('wd-tr-target');
    const ownerAccess = await accessOf(owner.id);
    const { wid, workspaceId } = await createWorkspace(ownerAccess, [
      { userId: target.id, role: 'MEMBER' },
    ]);

    // 앞선 요청 = 대상의 회원 탈퇴: 사용자 행을 FOR UPDATE로 잡고, 계정을 탈퇴 상태로 바꾸며 멤버십을 지운다
    // (user.service.ts withdrawInTx와 같은 순서·변경. 대상은 OWNER가 아니므로 이 워크스페이스 행은 잡지 않는다)
    const res = await whileAnotherRequestHolds(
      (tx) => tx.$queryRaw`SELECT id FROM users WHERE id = ${target.id} FOR UPDATE`,
      () =>
        call('post', ownerAccess, `/workspaces/${wid}/transfer-ownership`, {
          userId: target.publicId,
          myNextRole: 'LEAVE',
        }),
      async (tx) => {
        await tx.user.update({
          where: { id: target.id },
          data: { status: 'WITHDRAWN', deletedAt: new Date() },
        });
        await tx.workspaceMember.deleteMany({ where: { userId: target.id } });
      },
    );
    expect(res.status).toBe(404);
    expect(errorCode(res)).toBe('NOT_FOUND');
    const roles = await rolesOf(workspaceId);
    expect(roles.get(owner.id)).toBe('OWNER');
    expect(roles.has(target.id)).toBe(false);
    expect(await transferLogs(workspaceId)).toBe(0);
  });

  it('남는 다른 OWNER가 이용 정지된 계정뿐이면 나가기·강등·회원 탈퇴는 막히고(409), 정지된 OWNER를 내리는 것은 된다', async () => {
    const owner = await createUser('susp-last-owner');
    const suspended = await createUser('susp-last-co');
    const ownerAccess = await accessOf(owner.id);
    const { wid, workspaceId } = await createWorkspace(ownerAccess);
    await addOwner(workspaceId, suspended.id);
    await prisma.user.update({ where: { id: suspended.id }, data: { status: 'SUSPENDED' } });

    const leave = await call('delete', ownerAccess, `/workspaces/${wid}/members/${owner.publicId}`);
    expect(leave.status).toBe(409);
    expect(errorCode(leave)).toBe('LAST_OWNER');

    const demoteSelf = await call(
      'patch',
      ownerAccess,
      `/workspaces/${wid}/members/${owner.publicId}`,
      { role: 'MANAGER' },
    );
    expect(demoteSelf.status).toBe(409);
    expect(errorCode(demoteSelf)).toBe('LAST_OWNER');

    // 회원 탈퇴도 "유일한 OWNER"로 본다 (비밀번호 없는 계정 + 방금 로그인한 세션이라 본인 확인은 통과)
    const withdraw = await call('delete', ownerAccess, '/me', {});
    expect(withdraw.status).toBe(409);
    expect(errorCode(withdraw)).toBe('SOLE_WORKSPACE_OWNER');
    expect((await prisma.user.findUniqueOrThrow({ where: { id: owner.id } })).deletedAt).toBeNull();

    let roles = await rolesOf(workspaceId);
    expect(roles.get(owner.id)).toBe('OWNER');
    expect(roles.get(suspended.id)).toBe('OWNER');

    // 정지된 OWNER를 내리는 것은 막지 않는다 (활동 중인 OWNER = 요청한 나가 남으므로)
    await call('patch', ownerAccess, `/workspaces/${wid}/members/${suspended.publicId}`, {
      role: 'MEMBER',
    }).expect(200);
    roles = await rolesOf(workspaceId);
    expect(roles.get(owner.id)).toBe('OWNER');
    expect(roles.get(suspended.id)).toBe('MEMBER');
  });
});
