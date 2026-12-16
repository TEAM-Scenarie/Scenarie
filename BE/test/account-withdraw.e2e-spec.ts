// 회원 탈퇴의 "OWNER 최소 1명" 규칙이 다른 요청과 같은 순간 겹칠 때의 동작 e2e 테스트.
// (탈퇴와 겹친 같은 계정의 정보 수정·비밀번호 변경이 탈퇴가 지운 정보를 다시 저장하지 않는지도 함께 본다)
// 실제 앱·DB로 실행한다.
// 실행: npm run test:e2e   (MySQL 필요)
//
// [동시에 들어온 요청을 재현하는 방법]
//   테스트가 직접 트랜잭션을 열어 워크스페이스 행 잠금을 먼저 잡고("앞선 요청"), 그 상태에서 탈퇴 API를 보낸다.
//   탈퇴 요청은 잠금에서 기다리게 되고, 그 사이 테스트 트랜잭션이 역할을 바꾸거나 워크스페이스를 만들고 커밋한다.
//   → "탈퇴가 OWNER 수를 확인하기 전에 다른 요청이 먼저 끝난" 상황이 매번 같은 순서로 만들어진다.
//   앞선 요청은 앱과 다른 DB 클라이언트(other)로 실행한다. (test/workspace-members.e2e-spec.ts와 같은 방식)
import { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { ThrottlerStorage, ThrottlerStorageService } from '@nestjs/throttler';
import { Prisma, PrismaClient } from '../src/generated/prisma/client';
import { prismaAdapter } from '../src/core/infra/prisma/prisma.service';
import request, { Response } from 'supertest';
import type { App } from 'supertest/types';
import { randomToken, sha256 } from '../src/core/common/utils/crypto';
import { hashPassword } from '../src/core/common/utils/password';
import { withdrawnEmail } from '../src/core/common/utils/reserved-email';
import { openPii, piiIndex } from '../src/core/common/utils/pii';
import { PrismaService } from '../src/core/infra/prisma/prisma.service';
import { AuthService } from '../src/domains/auth/auth.service';
import { LoginAttemptService } from '../src/domains/auth/login-attempt.service';
import { UserService } from '../src/domains/users/user.service';
import { waitUntilBlocked } from './lock-wait';

const run = Date.now();
const email = (name: string) => `wd-${name}.${run}@example.com`;
let seq = 0;
const publicId = () => `01WDR${String(run).slice(-12)}${String(++seq).padStart(9, '0')}`;

describe('회원 탈퇴와 워크스페이스 OWNER 규칙 (e2e)', () => {
  let app: NestExpressApplication;
  let http: App;
  let prisma: PrismaService;
  let auth: AuthService;
  let other: PrismaClient; // "앞선 요청" 전용 DB 클라이언트 (DATABASE_URL은 setup-env.ts가 테스트 DB로 바꿔 둠)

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
    // "앞선 요청" 쪽도 커넥션을 두 개 미리 열어 둔다. 앞선 요청 두 개가 동시에 트랜잭션을 여는 테스트가 있는데,
    // 새 커넥션을 여는 데는 환경에 따라 수 초가 걸릴 수 있다 (예: Windows에서 localhost가 IPv6(::1)부터 시도해 약 2초).
    // 그러면 두 번째 트랜잭션이 시작 대기 시간(기본 2초) 안에 커넥션을 얻지 못해 테스트 내용과 관계없이 실패한다.
    await Promise.all([1, 2].map(() => other.$queryRaw`SELECT SLEEP(0.05)`));
  });

  afterAll(async () => {
    await other?.$disconnect();
    await app?.close(); // 앱 시작에 실패했으면 app이 없다 (원래 오류가 가려지지 않게)
  });

  // 탈퇴 API는 같은 IP에서 분당 5회로 제한된다(STRICT). 이 파일은 테스트마다 탈퇴를 부르므로,
  // 앞 테스트의 호출 수가 뒤 테스트의 429로 이어지지 않게 테스트마다 호출 기록을 비운다.
  // (메모리 저장소의 정리 함수가 기록을 모두 지운다. 다음 호출부터 다시 센다)
  beforeEach(() => app.get<ThrottlerStorageService>(ThrottlerStorage).onApplicationShutdown());

  // ---------- 도우미 ----------

  /** password를 주면 비밀번호가 있는 계정, verified: false면 이메일 미인증 계정 */
  const createUser = async (name: string, opts: { password?: string; verified?: boolean } = {}) =>
    prisma.user.create({
      data: {
        publicId: publicId(),
        email: email(name),
        name,
        passwordHash: opts.password ? await hashPassword(opts.password) : null,
        emailVerifiedAt: opts.verified === false ? null : new Date(),
      },
    });

  /** 로그인 API(분당 5회 제한)를 거치지 않고 Access Token을 만든다 */
  const accessOf = async (userId: bigint) => {
    const user = await prisma.user.findUniqueOrThrow({ where: { id: userId } });
    return (await auth.startSession(user, {})).accessToken;
  };

  /** owners 모두를 OWNER로 둔 워크스페이스를 만든다 */
  const createWorkspace = async (owners: bigint[]) => {
    const ws = await prisma.workspace.create({
      data: {
        publicId: publicId(),
        name: `wd-ws-${seq}`,
        businessType: 'STUDIO',
        createdById: owners[0],
        members: { create: owners.map((userId) => ({ userId, role: 'OWNER' as const })) },
      },
    });
    return ws.id;
  };

  const ownerCount = (workspaceId: bigint) =>
    prisma.workspaceMember.count({ where: { workspaceId, role: 'OWNER' } });

  /** 회원 탈퇴. body가 없으면 본문 없이 보낸다 (비밀번호 없는 계정 + 방금 만든 세션 = 최근 로그인) */
  const withdraw = (access: string, body?: { currentPassword?: string }) => {
    const req = request(http).delete('/api/v1/me').set('Authorization', `Bearer ${access}`);
    return body ? req.send(body) : req;
  };

  type Tx = Prisma.TransactionClient;

  /**
   * "앞선 요청"이 lock으로 행 잠금을 잡고 있는 동안 API 요청(send)을 보내고,
   * 앞선 요청이 change를 커밋한 뒤 응답을 받는다.
   */
  async function whileLocked(
    lock: (tx: Tx) => Promise<unknown>,
    send: () => request.Test,
    change: (tx: Tx) => Promise<unknown>,
  ): Promise<Response> {
    const { pending } = await other.$transaction(
      async (tx) => {
        await lock(tx);
        // then()을 불러야 요청이 실제로 나간다. 응답은 커밋 뒤에 받으므로 Promise만 꺼내 둔다
        const pending = send().then((r) => r);
        // 보낸 요청이 이 트랜잭션의 행 잠금에서 기다리는 단계까지 온 것을 확인한다 (test/lock-wait.ts)
        await waitUntilBlocked(tx, pending);
        await change(tx);
        return { pending }; // 객체로 감싸야 커밋 전에 응답을 기다리지 않는다
      },
      { timeout: 10_000 },
    );
    return pending;
  }

  /** "앞선 요청"이 워크스페이스 행 잠금을 잡고 있는 동안 탈퇴 요청을 보내고, change를 커밋한 뒤 응답을 받는다 */
  const whileWorkspaceLocked = (
    workspaceId: bigint,
    send: () => request.Test,
    change: (tx: Tx) => Promise<unknown>,
  ) =>
    whileLocked(
      (tx) => tx.$queryRaw`SELECT id FROM workspaces WHERE id = ${workspaceId} FOR UPDATE`,
      send,
      change,
    );

  /** "앞선 요청"이 사용자 행 잠금을 잡고 있는 동안 API 요청을 보내고, change를 커밋한 뒤 응답을 받는다 */
  const whileUserLocked = (
    userId: bigint,
    send: () => request.Test,
    change: (tx: Tx) => Promise<unknown>,
  ) =>
    whileLocked(
      (tx) => tx.$queryRaw`SELECT id FROM users WHERE id = ${userId} FOR UPDATE`,
      send,
      change,
    );

  const errorCode = (res: Response) => (res.body as { error: { code: string } }).error.code;

  const isWithdrawn = async (userId: bigint) =>
    (await prisma.user.findUniqueOrThrow({ where: { id: userId } })).status === 'WITHDRAWN';

  // ---------- 테스트 ----------

  it('같은 워크스페이스의 OWNER 두 명이 동시에 탈퇴하면 한 명만 탈퇴되고 OWNER가 남는다', async () => {
    const a = await createUser('both-a');
    const b = await createUser('both-b');
    const workspaceId = await createWorkspace([a.id, b.id]);
    const [accessA, accessB] = await Promise.all([accessOf(a.id), accessOf(b.id)]);

    // 두 탈퇴가 모두 OWNER 수를 세기 전 지점(워크스페이스 행 잠금)에 모인 뒤 함께 출발하게 한다.
    // 그냥 동시에 보내면 우연히 차례로 처리될 수 있고, 그러면 뒤 요청은 잠금이 없어도 "OWNER 1명"을 보고 409가 되어
    // 탈퇴 쪽 워크스페이스 행 잠금이 빠져도 통과한다.
    const { pending } = await other.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM workspaces WHERE id = ${workspaceId} FOR UPDATE`;
        const pending = [withdraw(accessA).then((r) => r), withdraw(accessB).then((r) => r)];
        await waitUntilBlocked(tx, pending, { count: 2 });
        return { pending }; // 아무것도 바꾸지 않고 커밋 → 두 탈퇴가 잠금을 차례로 얻는다
      },
      { timeout: 10_000 },
    );
    const results = await Promise.all(pending);

    expect(results.map((r) => r.status).sort()).toEqual([204, 409]);
    expect(errorCode(results.find((r) => r.status === 409)!)).toBe('SOLE_WORKSPACE_OWNER');
    expect(await ownerCount(workspaceId)).toBe(1);
  });

  it('탈퇴 처리 중에 다른 OWNER가 먼저 강등되면 탈퇴는 409이고 OWNER가 남는다', async () => {
    const a = await createUser('demote-a');
    const b = await createUser('demote-b');
    const workspaceId = await createWorkspace([a.id, b.id]);
    const accessA = await accessOf(a.id);

    // 앞선 요청 = B를 MANAGER로 강등 (역할 변경 API의 트랜잭션처럼 워크스페이스 행을 잠그고 바꾼다)
    const res = await whileWorkspaceLocked(
      workspaceId,
      () => withdraw(accessA),
      (tx) =>
        tx.workspaceMember.updateMany({
          where: { workspaceId, userId: b.id },
          data: { role: 'MANAGER' },
        }),
    );

    expect(res.status).toBe(409);
    expect(errorCode(res)).toBe('SOLE_WORKSPACE_OWNER');
    expect(await isWithdrawn(a.id)).toBe(false);
    expect(await ownerCount(workspaceId)).toBe(1);
  });

  it('탈퇴 처리 중에 새 워크스페이스의 OWNER가 되면 그 워크스페이스도 확인해 409', async () => {
    const a = await createUser('new-a');
    const b = await createUser('new-b');
    const shared = await createWorkspace([a.id, b.id]); // 다른 OWNER가 있어 탈퇴를 막지 않는 워크스페이스
    const accessA = await accessOf(a.id);

    // 앞선 요청 = A가 새 워크스페이스를 만든다 (A가 유일한 OWNER)
    let created = 0n;
    const res = await whileWorkspaceLocked(
      shared,
      () => withdraw(accessA),
      async (tx) => {
        const ws = await tx.workspace.create({
          data: {
            publicId: publicId(),
            name: 'wd-new-ws',
            businessType: 'STUDIO',
            createdById: a.id,
            members: { create: { userId: a.id, role: 'OWNER' } },
          },
        });
        created = ws.id;
      },
    );

    expect(res.status).toBe(409);
    expect((res.body as { error: { details: string[] } }).error.details).toEqual(['wd-new-ws']);
    expect(await isWithdrawn(a.id)).toBe(false);
    expect(await ownerCount(created)).toBe(1); // 새 워크스페이스의 OWNER 멤버십이 그대로 남는다
  });

  it('탈퇴가 잠그지 않은 워크스페이스의 OWNER가 되었고 그 사이 그곳의 다른 OWNER가 강등되면, 다시 잠그고 세어 409', async () => {
    // 탈퇴가 잠글 목록을 읽은 "뒤에" A가 OWNER 두 명(A·C) 중 하나인 새 워크스페이스가 생기고,
    // 탈퇴가 처음 그 워크스페이스의 OWNER 수를 셀 때는 C의 강등이 아직 커밋되지 않은 상황.
    // 잠그지 않은 워크스페이스의 수(2명)를 그대로 믿으면 A가 탈퇴되고, 강등이 커밋되면 OWNER가 0명이 된다.
    // 잠그지 않은 워크스페이스가 보이면 목록을 다시 읽어 그 행까지 잠근 뒤 세어야 한다 (user.service.ts withdrawInTx).
    const a = await createUser('unlocked-a');
    const b = await createUser('unlocked-b');
    const c = await createUser('unlocked-c');
    const shared = await createWorkspace([a.id, b.id]); // 다른 OWNER가 있어 탈퇴를 막지 않는 워크스페이스
    const accessA = await accessOf(a.id);

    let unlocked = 0n;
    let releaseDemotion!: () => void;
    const demotionReleased = new Promise<void>((r) => (releaseDemotion = r));
    let demotion: Promise<unknown> = Promise.resolve();
    let demotionTx!: Prisma.TransactionClient;

    // 앞선 요청 1 = shared 행을 잡아 탈퇴를 "잠글 목록(shared)을 읽은 뒤" 지점에 세워 둔다
    const { pending } = await other.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM workspaces WHERE id = ${shared} FOR UPDATE`;
        const pending = withdraw(accessA).then((r) => r);
        await waitUntilBlocked(tx, pending);

        // 그 사이 A·C가 OWNER인 새 워크스페이스가 생긴다 (바로 커밋)
        unlocked = (
          await prisma.workspace.create({
            data: {
              publicId: publicId(),
              name: 'wd-unlocked-ws',
              businessType: 'STUDIO',
              createdById: c.id,
              members: {
                create: [
                  { userId: a.id, role: 'OWNER' },
                  { userId: c.id, role: 'OWNER' },
                ],
              },
            },
          })
        ).id;

        // 앞선 요청 2 = 그 워크스페이스에서 C를 강등한다 (역할 변경처럼 워크스페이스 행을 잡고 바꾼 뒤, 커밋은 나중에)
        demotionTx = await new Promise<Prisma.TransactionClient>((ready, fail) => {
          demotion = other.$transaction(
            async (tx2) => {
              await tx2.$queryRaw`SELECT id FROM workspaces WHERE id = ${unlocked} FOR UPDATE`;
              await tx2.workspaceMember.updateMany({
                where: { workspaceId: unlocked, userId: c.id },
                data: { role: 'MANAGER' },
              });
              ready(tx2);
              await demotionReleased;
            },
            { timeout: 15_000 },
          );
          // 준비 전에 실패하면 여기서 알린다 (준비 뒤의 실패는 아래 await demotion에서 드러난다)
          demotion.catch(fail);
        });
        return { pending }; // shared를 풀어 탈퇴를 진행시킨다 (C의 강등은 아직 커밋 전)
      },
      { timeout: 10_000 },
    );

    // 탈퇴는 새 워크스페이스를 보고(잠그지 않음) 다시 시도하며 그 행을 잠그려다 강등 쪽에서 기다리게 된다.
    // (잠그지 않은 수를 믿으면 기다리지 않고 바로 탈퇴를 끝낸다 → 아래 확인에서 실패)
    try {
      await waitUntilBlocked(demotionTx, pending);
    } finally {
      releaseDemotion();
      await demotion;
    }

    const res = await pending;
    expect(res.status).toBe(409);
    expect(errorCode(res)).toBe('SOLE_WORKSPACE_OWNER');
    expect((res.body as { error: { details: string[] } }).error.details).toEqual([
      'wd-unlocked-ws',
    ]);
    expect(await isWithdrawn(a.id)).toBe(false);
    expect(await ownerCount(unlocked)).toBe(1); // A가 남아 OWNER 0명이 되지 않는다
  });

  it('다른 OWNER가 있는 워크스페이스만 있으면 탈퇴되고, 남은 OWNER는 그대로다', async () => {
    const a = await createUser('ok-a');
    const b = await createUser('ok-b');
    const workspaceId = await createWorkspace([a.id, b.id]);

    await withdraw(await accessOf(a.id)).expect(204);

    expect(await isWithdrawn(a.id)).toBe(true);
    const members = await prisma.workspaceMember.findMany({ where: { workspaceId } });
    expect(members.map((m) => [m.userId, m.role])).toEqual([[b.id, 'OWNER']]);
  });

  it('결제 기록이 있는 계정이 탈퇴하면 거래 상대(이메일·이름·청구서)를 분리 보관하고, 구독의 결제 수단은 비운다. 거래가 없으면 남기지 않는다', async () => {
    const a = await createUser('paid-a');
    const now = new Date();
    const sub = await prisma.subscription.create({
      data: {
        publicId: publicId(),
        userId: a.id,
        status: 'ACTIVE',
        priceKrw: 19_000,
        billingKeyEnc: 'sealed-test-key',
        customerKey: `u_test_${a.id}`,
      },
    });
    const inv = await prisma.invoice.create({
      data: {
        publicId: publicId(),
        subscriptionId: sub.id,
        userId: a.id,
        periodStart: now,
        periodEnd: new Date(now.getTime() + 30 * 86_400_000),
        amountKrw: 19_000,
        status: 'PAID',
      },
    });
    await withdraw(await accessOf(a.id)).expect(204);

    const kept = await prisma.withdrawnBillingRecord.findMany({
      where: { userPublicId: a.publicId },
    });
    expect(kept).toHaveLength(1);
    expect(kept[0]).toMatchObject({ invoiceIds: [inv.publicId] });
    // 이메일·이름은 암호화돼 원문이 DB에 없고, 풀면 원래 값이다. 색인으로 이메일 전체를 찾을 수 있다
    expect(kept[0].email).not.toContain(a.email);
    expect(openPii(kept[0].email)).toBe(a.email);
    expect(openPii(kept[0].name)).toBe(a.name);
    expect(kept[0].emailIndex).toBe(piiIndex(a.email));
    expect(
      (await prisma.subscription.findUniqueOrThrow({ where: { id: sub.id } })).billingKeyEnc,
    ).toBeNull();

    // 거래가 없는 계정은 남기지 않는다
    const b = await createUser('paid-none');
    await withdraw(await accessOf(b.id)).expect(204);
    expect(await prisma.withdrawnBillingRecord.count({ where: { userPublicId: b.publicId } })).toBe(
      0,
    );
  });

  it('담당자였던 사람이 탈퇴하면 프로젝트마다 담당 해제 기록(member_withdrawn)이 탈퇴 표시 이름으로 남는다', async () => {
    const owner = await createUser('as-owner');
    const leaver = await createUser('as-leaver');
    const workspaceId = await createWorkspace([owner.id]);
    await prisma.workspaceMember.create({
      data: { workspaceId, userId: leaver.id, role: 'MEMBER' },
    });
    const project = await prisma.project.create({
      data: {
        publicId: publicId(),
        workspaceId,
        title: '담당 해제 기록',
        clientName: '광고주',
        createdById: owner.id,
        members: { create: { userId: leaver.id, role: 'ASSIGNEE' } },
      },
    });

    await withdraw(await accessOf(leaver.id)).expect(204);

    const logs = await prisma.activityLog.findMany({
      where: { projectId: project.id, action: 'project.assignee_removed' },
    });
    expect(logs).toHaveLength(1);
    expect(logs[0].actorId).toBe(leaver.id);
    const payload = logs[0].payload as { reason: string; name: string };
    expect(payload.reason).toBe('member_withdrawn');
    expect(payload.name).not.toBe('as-leaver'); // 실명이 아니라 탈퇴 표시 이름
    expect(await prisma.projectMember.count({ where: { projectId: project.id } })).toBe(0);
  });

  // ---------- 탈퇴가 워크스페이스 활동 기록에 남기는 것 ----------

  it('속해 있던 워크스페이스마다 member.withdrawn이 탈퇴 표시 이름·직전 역할로 남고, 삭제된 워크스페이스에는 남지 않는다', async () => {
    const owner = await createUser('mw-owner');
    const leaver = await createUser('mw-leaver');
    const asMember = await createWorkspace([owner.id]);
    const asCoOwner = await createWorkspace([owner.id, leaver.id]);
    const deleted = await createWorkspace([owner.id]);
    await prisma.workspaceMember.createMany({
      data: [
        { workspaceId: asMember, userId: leaver.id, role: 'MANAGER' },
        { workspaceId: deleted, userId: leaver.id, role: 'MEMBER' },
      ],
    });
    await prisma.workspace.update({ where: { id: deleted }, data: { deletedAt: new Date() } });

    await withdraw(await accessOf(leaver.id)).expect(204);

    const logs = await prisma.activityLog.findMany({
      where: { action: 'member.withdrawn', targetId: leaver.id },
      orderBy: { workspaceId: 'asc' },
    });
    expect(
      logs.map((l) => ({
        workspaceId: l.workspaceId,
        actorId: l.actorId,
        projectId: l.projectId,
        targetType: l.targetType,
        payload: l.payload,
      })),
    ).toEqual(
      [
        { workspaceId: asMember, role: 'MANAGER' },
        { workspaceId: asCoOwner, role: 'OWNER' },
      ].map(({ workspaceId, role }) => ({
        workspaceId,
        actorId: leaver.id,
        projectId: null, // 프로젝트 밖(워크스페이스 단위) 기록 → ?scope=workspace에 나온다
        targetType: 'member',
        payload: { userId: leaver.publicId, name: '탈퇴한 사용자', role },
      })),
    );
  });

  it('탈퇴하면 나에게 온 초대 기록(invitation.*)의 이메일이 탈퇴 표시 이메일로 바뀌고, 다른 사람의 주소와 나머지 값은 그대로다', async () => {
    const owner = await createUser('ie-owner');
    const leaver = await createUser('ie-leaver');
    const bystander = await createUser('ie-bystander');
    const workspaceId = await createWorkspace([owner.id]);
    const otherWs = await createWorkspace([owner.id]);
    await prisma.workspaceMember.create({
      data: { workspaceId, userId: leaver.id, role: 'MEMBER' },
    });

    /** 초대 행과 그 초대의 활동 기록 (초대 API가 남기는 것과 같은 모양) */
    const invitationWithLogs = async (
      wsId: bigint,
      to: string,
      logs: { action: string; actorId: bigint; payload: Prisma.InputJsonValue }[],
    ) => {
      const inv = await prisma.invitation.create({
        data: {
          publicId: publicId(),
          workspaceId: wsId,
          type: 'WORKSPACE',
          role: 'MEMBER',
          email: to,
          tokenHash: sha256(randomToken()),
          invitedById: owner.id,
          status: 'ACCEPTED',
          acceptedAt: new Date(),
          expiresAt: new Date(Date.now() + 86_400_000),
        },
      });
      for (const l of logs) {
        await prisma.activityLog.create({
          data: { workspaceId: wsId, targetType: 'invitation', targetId: inv.id, ...l },
        });
      }
    };
    await invitationWithLogs(workspaceId, leaver.email, [
      {
        action: 'invitation.created',
        actorId: owner.id,
        payload: { email: leaver.email, role: 'MEMBER' },
      },
      {
        action: 'invitation.accepted',
        actorId: leaver.id,
        payload: { email: leaver.email, role: 'MEMBER' },
      },
    ]);
    // 멤버가 아닌 워크스페이스에서 받았다가 거절한 초대도 바뀐다 (주소로 고른다)
    await invitationWithLogs(otherWs, leaver.email, [
      { action: 'invitation.declined', actorId: leaver.id, payload: { email: leaver.email } },
    ]);
    // 다른 사람에게 간 초대 기록은 그대로다
    await invitationWithLogs(workspaceId, bystander.email, [
      {
        action: 'invitation.revoked',
        actorId: owner.id,
        payload: { email: bystander.email, reason: 'revoked' },
      },
    ]);

    await withdraw(await accessOf(leaver.id)).expect(204);

    const anonymized = (await prisma.user.findUniqueOrThrow({ where: { id: leaver.id } })).email;
    expect(anonymized).toMatch(/@deleted\.invalid$/);
    const payloads = await prisma.activityLog.findMany({
      where: { workspaceId: { in: [workspaceId, otherWs] }, targetType: 'invitation' },
      orderBy: { id: 'asc' },
      select: { action: true, payload: true },
    });
    expect(payloads).toEqual([
      { action: 'invitation.created', payload: { email: anonymized, role: 'MEMBER' } },
      { action: 'invitation.accepted', payload: { email: anonymized, role: 'MEMBER' } },
      { action: 'invitation.declined', payload: { email: anonymized } },
      { action: 'invitation.revoked', payload: { email: bystander.email, reason: 'revoked' } },
    ]);
    // 원래 주소는 어느 활동 기록에도 남지 않는다
    const all = await prisma.activityLog.findMany({
      where: { workspaceId: { in: [workspaceId, otherWs] } },
      select: { payload: true },
    });
    expect(JSON.stringify(all.map((a) => a.payload))).not.toContain(leaver.email);
  });

  it('멤버로만 속한 워크스페이스도 탈퇴가 먼저 잠근다: 그곳의 멤버 변경이 워크스페이스 행을 쥐고 있으면 기다렸다가, 끝난 뒤의 멤버십으로 기록한다', async () => {
    // 탈퇴는 속한 워크스페이스마다 member.withdrawn을 넣으므로(외래 키 확인으로 그 워크스페이스 행에 공유 잠금),
    // 내 멤버 행을 쥔 채 그 행을 기다리면 같은 워크스페이스에서 나를 내보내는 요청(워크스페이스 행 → 내 멤버 행)과 서로를 기다린다.
    // 그래서 탈퇴는 멤버로만 속한 워크스페이스 행도 맨 앞에서 FOR UPDATE로 잡는다 (user.service.ts workspaceIdsToLock).
    const owner = await createUser('ml-owner');
    const leaver = await createUser('ml-leaver');
    const workspaceId = await createWorkspace([owner.id]);
    await prisma.workspaceMember.create({
      data: { workspaceId, userId: leaver.id, role: 'MEMBER' },
    });

    const access = await accessOf(leaver.id);

    // 앞선 요청 = 내보내기(워크스페이스 행 FOR UPDATE → 대상 멤버 행 삭제). 탈퇴가 워크스페이스 행에서 기다려야 한다
    let removed = -1;
    const res = await whileWorkspaceLocked(
      workspaceId,
      () => withdraw(access),
      async (tx) => {
        removed = (
          await tx.workspaceMember.deleteMany({ where: { workspaceId, userId: leaver.id } })
        ).count;
      },
    );

    expect(res.status).toBe(204);
    // 탈퇴가 워크스페이스 행에서 기다렸으므로 내보내기가 먼저 멤버 행을 지웠다
    // (탈퇴가 이 워크스페이스 행을 잡지 않으면 기다리지 않고 먼저 끝나 멤버 행을 지우고, 내보내기는 0건이 된다)
    expect(removed).toBe(1);
    expect(await isWithdrawn(leaver.id)).toBe(true);
    // 내보내기가 먼저 끝났으므로 이 워크스페이스에는 탈퇴 기록을 남기지 않는다 (이미 멤버가 아니었다)
    expect(
      await prisma.activityLog.count({ where: { workspaceId, action: 'member.withdrawn' } }),
    ).toBe(0);
  });

  // ---------- 탈퇴한 계정의 익명 이메일 ----------

  it('탈퇴한 계정의 이메일은 publicId만으로 정해지지 않아, 비슷한 주소의 계정이 있어도 탈퇴된다', async () => {
    const a = await createUser('anon-a');
    // publicId만으로 만든 익명 주소 모양을 다른 계정이 이미 쓰고 있는 상태 (임의 문자열이 붙으므로 겹치지 않아야 한다)
    const plain = `withdrawn+${a.publicId.toLowerCase()}@deleted.invalid`;
    await prisma.user.create({ data: { publicId: publicId(), email: plain, name: 'anon-other' } });

    await withdraw(await accessOf(a.id)).expect(204);

    const after = await prisma.user.findUniqueOrThrow({ where: { id: a.id } });
    expect(after.status).toBe('WITHDRAWN');
    const [local, domain] = after.email.split('@');
    expect(domain).toBe('deleted.invalid');
    expect(local.startsWith(`withdrawn+${a.publicId}.`)).toBe(true);
    expect(local.length).toBeGreaterThan(`withdrawn+${a.publicId}.`.length + 8); // 임의 문자열이 붙는다
  });

  it('가입·이메일 변경은 예약된 .invalid 도메인 주소를 받지 않는다', async () => {
    const signup = (addr: string) =>
      request(http).post('/api/v1/auth/signup').send({
        email: addr,
        password: 'candle-sunset-42',
        name: 'reserved',
        agreeTerms: true,
        agreePrivacy: true,
      });
    await signup(`withdrawn+01abc.${run}@DELETED.invalid`).expect(400);
    await signup(`someone.${run}@example.invalid`).expect(400);
    expect(
      await prisma.user.count({
        where: {
          email: {
            in: [`withdrawn+01abc.${run}@deleted.invalid`, `someone.${run}@example.invalid`],
          },
        },
      }),
    ).toBe(0);

    const u = await createUser('anon-change');
    await request(http)
      .post('/api/v1/me/email')
      .set('Authorization', `Bearer ${await accessOf(u.id)}`)
      .send({ newEmail: `moved.${run}@deleted.invalid` })
      .expect(400);
  });

  // ---------- 탈퇴와 겹친 같은 계정의 변경 ----------

  /**
   * "앞선 요청" = 이 계정의 회원 탈퇴. 사용자 행을 잡고 있는 동안 API 요청을 보내고,
   * 탈퇴처럼 이름·전화번호·비밀번호·이메일을 지우고 커밋한 뒤 응답을 받는다.
   * (API 요청은 로그인 확인을 마친 뒤 사용자 행에서 기다리게 된다)
   */
  const whileWithdrawing = (user: { id: bigint; publicId: string }, send: () => request.Test) =>
    whileUserLocked(user.id, send, async (tx) => {
      await tx.user.update({
        where: { id: user.id },
        data: {
          status: 'WITHDRAWN',
          deletedAt: new Date(),
          email: withdrawnEmail(user.publicId),
          name: '탈퇴한 사용자',
          phone: null,
          passwordHash: null,
        },
      });
      await tx.authProvider.deleteMany({ where: { userId: user.id } });
      await tx.emailToken.deleteMany({ where: { userId: user.id } });
    });

  /** 메일 링크 토큰을 직접 만든다 (메일 발송을 거치지 않음) */
  const createEmailToken = async (userId: bigint, purpose: 'VERIFY_EMAIL' | 'RESET_PASSWORD') => {
    const token = randomToken();
    await prisma.emailToken.create({
      data: {
        userId,
        purpose,
        tokenHash: sha256(token),
        expiresAt: new Date(Date.now() + 10 * 60 * 1000),
      },
    });
    return token;
  };

  const userOf = (userId: bigint) => prisma.user.findUniqueOrThrow({ where: { id: userId } });

  it('내 정보 수정 처리 중에 같은 계정의 탈퇴가 먼저 끝나면 401이고 이름·전화번호가 다시 저장되지 않는다', async () => {
    const u = await createUser('same-patch');
    const access = await accessOf(u.id);

    const res = await whileWithdrawing(u, () =>
      request(http)
        .patch('/api/v1/me')
        .set('Authorization', `Bearer ${access}`)
        .send({ name: '홍길동', phone: '010-1234-5678' }),
    );
    expect(res.status).toBe(401);
    expect(errorCode(res)).toBe('UNAUTHORIZED');
    const after = await userOf(u.id);
    expect([after.name, after.phone]).toEqual(['탈퇴한 사용자', null]);
  });

  it('비밀번호 변경 처리 중에 같은 계정의 탈퇴가 먼저 끝나면 401이고 비밀번호가 다시 저장되지 않는다', async () => {
    const u = await createUser('same-change', { password: 'old-password1' });
    const access = await accessOf(u.id);

    const res = await whileWithdrawing(u, () =>
      request(http)
        .patch('/api/v1/me/password')
        .set('Authorization', `Bearer ${access}`)
        .send({ currentPassword: 'old-password1', newPassword: 'new-password1' }),
    );
    expect(res.status).toBe(401);
    expect((await userOf(u.id)).passwordHash).toBeNull();
  });

  it('비밀번호 설정 처리 중에 같은 계정의 탈퇴가 먼저 끝나면 401이고 비밀번호가 저장되지 않는다', async () => {
    const u = await createUser('same-set'); // 비밀번호 없는 계정
    const access = await accessOf(u.id); // 방금 만든 세션 = 최근 로그인

    const res = await whileWithdrawing(u, () =>
      request(http)
        .post('/api/v1/me/password')
        .set('Authorization', `Bearer ${access}`)
        .send({ newPassword: 'candle-sunset-42' }),
    );
    expect(res.status).toBe(401);
    expect((await userOf(u.id)).passwordHash).toBeNull();
  });

  it('비밀번호 재설정 처리 중에 같은 계정의 탈퇴가 먼저 끝나면 INVALID_TOKEN이고 비밀번호가 저장되지 않는다', async () => {
    const u = await createUser('same-reset');
    const token = await createEmailToken(u.id, 'RESET_PASSWORD');

    const res = await whileWithdrawing(u, () =>
      request(http)
        .post('/api/v1/auth/password/reset')
        .send({ token, newPassword: 'new-password1' }),
    );
    expect(res.status).toBe(400);
    expect(errorCode(res)).toBe('INVALID_TOKEN');
    const after = await userOf(u.id);
    expect(after.passwordHash).toBeNull();
    expect(after.tokenVersion).toBe(u.tokenVersion);
  });

  it('이메일 인증 처리 중에 같은 계정의 탈퇴가 먼저 끝나면 INVALID_TOKEN이고 계정이 바뀌지 않는다', async () => {
    const u = await createUser('same-verify', { verified: false });
    const token = await createEmailToken(u.id, 'VERIFY_EMAIL');

    const res = await whileWithdrawing(u, () =>
      request(http).post('/api/v1/auth/verify-email').send({ token }),
    );
    expect(res.status).toBe(400);
    expect(errorCode(res)).toBe('INVALID_TOKEN');
    const after = await userOf(u.id);
    expect(after.emailVerifiedAt).toBeNull();
    expect(after.tokenVersion).toBe(u.tokenVersion);
  });

  /**
   * "앞선 요청" = 이 계정의 상태 변경. 사용자 행을 잡고 있는 동안 API 요청을 보내고, 상태 값(data)만 바꾼 뒤 커밋한다.
   * 메일 링크(email_tokens)는 그대로 둔다.
   *   위의 탈퇴 재현(whileWithdrawing)은 실제 탈퇴처럼 메일 링크도 함께 지우므로, 요청은 링크 사용 처리에서 먼저 막혀
   *   그 뒤의 "잠근 뒤 계정 상태 확인"까지 가지 않는다. 여기서는 링크가 남아 있어 사용 처리를 통과한 경우에도
   *   상태 확인이 계정을 바꾸지 않게 막는지 본다 (정지처럼 링크를 지우지 않는 상태 변경).
   */
  const whileStatusChanges = (
    userId: bigint,
    data: Prisma.UserUpdateInput,
    send: () => request.Test,
  ) => whileUserLocked(userId, send, (tx) => tx.user.update({ where: { id: userId }, data }));

  const tokenRow = (token: string) =>
    prisma.emailToken.findUniqueOrThrow({ where: { tokenHash: sha256(token) } });

  it('비밀번호 재설정 처리 중에 계정 상태가 바뀌면(메일 링크는 남음) INVALID_TOKEN이고, 비밀번호도 링크 사용 처리도 남지 않는다', async () => {
    const u = await createUser('status-reset');
    const token = await createEmailToken(u.id, 'RESET_PASSWORD');

    const res = await whileStatusChanges(u.id, { status: 'WITHDRAWN', deletedAt: new Date() }, () =>
      request(http)
        .post('/api/v1/auth/password/reset')
        .send({ token, newPassword: 'new-password1' }),
    );
    expect(res.status).toBe(400);
    expect(errorCode(res)).toBe('INVALID_TOKEN');
    const after = await userOf(u.id);
    expect(after.passwordHash).toBeNull();
    expect(after.tokenVersion).toBe(u.tokenVersion);
    expect((await tokenRow(token)).usedAt).toBeNull(); // 롤백되어 링크도 사용되지 않은 상태로 남는다
  });

  it('이메일 인증 처리 중에 계정이 정지되면(메일 링크는 남음) INVALID_TOKEN이고, 인증·링크 사용 처리가 남지 않는다', async () => {
    const u = await createUser('status-verify', { verified: false });
    const token = await createEmailToken(u.id, 'VERIFY_EMAIL');

    const res = await whileStatusChanges(u.id, { status: 'SUSPENDED' }, () =>
      request(http).post('/api/v1/auth/verify-email').send({ token }),
    );
    expect(res.status).toBe(400);
    expect(errorCode(res)).toBe('INVALID_TOKEN');
    const after = await userOf(u.id);
    expect(after.emailVerifiedAt).toBeNull();
    expect(after.tokenVersion).toBe(u.tokenVersion);
    expect((await tokenRow(token)).usedAt).toBeNull();
  });

  // ---------- 탈퇴 전 본인 확인 ----------

  /** 세션이 시작된 시각을 minutes분 전으로 옮긴다 (최근 로그인 확인용) */
  const startSessionAgo = async (userId: bigint, minutes: number) => {
    const user = await prisma.user.findUniqueOrThrow({ where: { id: userId } });
    const r = await auth.startSession(user, {});
    await prisma.refreshToken.updateMany({
      where: { familyId: r.refresh.familyId },
      data: { createdAt: new Date(Date.now() - minutes * 60 * 1000) },
    });
    return r.accessToken;
  };

  it('비밀번호 계정은 현재 비밀번호가 없거나 틀리면 400 INVALID_PASSWORD이고 탈퇴되지 않는다', async () => {
    const u = await createUser('confirm-pw', { password: 'old-password1' });
    const access = await accessOf(u.id);

    const missing = await withdraw(access);
    expect(missing.status).toBe(400);
    expect(errorCode(missing)).toBe('INVALID_PASSWORD');
    const wrong = await withdraw(access, { currentPassword: 'wrong-password1' });
    expect(wrong.status).toBe(400);
    expect(errorCode(wrong)).toBe('INVALID_PASSWORD');
    expect(await isWithdrawn(u.id)).toBe(false);
    expect((await userOf(u.id)).email).toBe(u.email);

    await withdraw(access, { currentPassword: 'old-password1' }).expect(204);
    expect(await isWithdrawn(u.id)).toBe(true);
  });

  it('비밀번호 없는 계정은 로그인한 지 10분이 지난 세션이면 403 RECENT_LOGIN_REQUIRED이고 탈퇴되지 않는다', async () => {
    const u = await createUser('confirm-recent');

    const res = await withdraw(await startSessionAgo(u.id, 20));
    expect(res.status).toBe(403);
    expect(errorCode(res)).toBe('RECENT_LOGIN_REQUIRED');
    expect(await isWithdrawn(u.id)).toBe(false);

    // 다시 로그인한 세션에서는 탈퇴된다
    await withdraw(await startSessionAgo(u.id, 1)).expect(204);
    expect(await isWithdrawn(u.id)).toBe(true);
  });

  it('본인 확인 뒤 탈퇴 처리 전에 비밀번호가 재설정되면 401이고 탈퇴되지 않는다', async () => {
    const u = await createUser('confirm-race', { password: 'old-password1' });
    const access = await accessOf(u.id);
    // 확인을 마친 직후에 재설정이 끝난 상황: 재설정처럼 비밀번호를 바꾸고 tokenVersion을 올린다
    const spy = jest.spyOn(UserService.prototype, 'confirmOwner');
    spy.mockImplementationOnce(async function (this: UserService, ...args) {
      spy.mockRestore();
      await this.confirmOwner(...args);
      await prisma.user.update({
        where: { id: u.id },
        data: { passwordHash: await hashPassword('new-password1'), tokenVersion: { increment: 1 } },
      });
    });
    try {
      const res = await withdraw(access, { currentPassword: 'old-password1' });
      expect(res.status).toBe(401);
      expect(errorCode(res)).toBe('UNAUTHORIZED');
    } finally {
      spy.mockRestore();
    }
    const after = await userOf(u.id);
    expect(after.status).toBe('ACTIVE');
    expect(after.email).toBe(u.email);
    expect(after.passwordHash).not.toBeNull();
  });

  it('탈퇴는 같은 IP에서 분당 5회를 넘으면 429', async () => {
    const u = await createUser('confirm-throttle', { password: 'old-password1' });
    const access = await accessOf(u.id);
    const statuses: number[] = [];
    for (let i = 0; i < 6; i++) {
      const res = await withdraw(access, { currentPassword: 'wrong-password1' });
      statuses.push(res.status);
      if (res.status === 429) break;
    }
    expect(statuses).toEqual([400, 400, 400, 400, 400, 429]);
    expect(await isWithdrawn(u.id)).toBe(false);
    app.get(LoginAttemptService).reset(u.email); // 계정별 실패 기록이 다른 테스트에 남지 않게
  });
});
