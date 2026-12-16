// 활동 알림 나누기를 트랜잭션 밖으로 (#16) e2e. 실제 앱·DB로 실행한다.
//   - 커밋되면 응답 전에 알림이 나가 있다 (afterCommitAwait)
//   - 롤백되면 기록도 알림도 없다 (예전 "변경과 함께 성공·실패" 보장)
//   - 커밋 뒤 나누지 못한 기록은 주기 점검(ActivityFanoutSweeper)이 한 번만 나눈다
//   - 트랜잭션이 잠금을 쥔 시간이 받는 사람 찾기만큼 줄었다 (측정해 로그로 남긴다)
// 실행: npm run test:e2e   (MySQL 필요)
import { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { newPublicId } from '../src/core/common/utils/crypto';
import { PrismaService } from '../src/core/infra/prisma/prisma.service';
import { ActivityLogService } from '../src/domains/activities/activity-log.service';
import { ActivityFanoutSweeper } from '../src/domains/activities/activity-fanout.sweeper';
import { NotificationService } from '../src/domains/notifications/notification.service';

const run = Date.now();

describe('활동 알림 나누기 (#16, e2e)', () => {
  let app: NestExpressApplication;
  let prisma: PrismaService;
  let activity: ActivityLogService;
  let actorId: bigint;
  let watcherId: bigint;
  let workspaceId: bigint;

  beforeAll(async () => {
    const { AppModule } = await import('../src/app.module');
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication<NestExpressApplication>();
    await app.init();
    prisma = app.get(PrismaService);
    activity = app.get(ActivityLogService);
    const mk = (n: number) =>
      prisma.user.create({
        data: {
          publicId: newPublicId(),
          email: `fanout.${run}.${n}@example.com`,
          name: `알림${n}`,
        },
        select: { id: true },
      });
    actorId = (await mk(1)).id;
    watcherId = (await mk(2)).id;
    const ws = await prisma.workspace.create({
      data: {
        publicId: newPublicId(),
        name: '알림 스튜디오',
        businessType: 'STUDIO',
        createdById: actorId,
        members: {
          create: [
            { userId: actorId, role: 'OWNER' },
            { userId: watcherId, role: 'MANAGER' },
          ],
        },
      },
      select: { id: true },
    });
    workspaceId = ws.id;
  });

  afterAll(async () => {
    await app?.close();
  });

  const input = (action: string) => ({
    workspaceId,
    actorId,
    action,
    targetType: 'workspace',
    targetId: workspaceId,
  });
  const notesFor = (action: string) =>
    prisma.notification.count({ where: { userId: watcherId, workspaceId, type: action } });

  it('커밋되면 트랜잭션이 끝날 때 이미 알림이 있고, 기록은 나눔 표시가 된다', async () => {
    const action = 'workspace.renamed';
    let txMs = 0;
    await prisma.$transaction(async (tx) => {
      const t = performance.now();
      await activity.record(tx, input(action));
      txMs = performance.now() - t;
    });
    expect(await notesFor(action)).toBe(1);
    const log = await prisma.activityLog.findFirstOrThrow({
      where: { workspaceId, action },
      select: { notifiedAt: true },
    });
    expect(log.notifiedAt).not.toBeNull();
    // 비교: 예전 방식(트랜잭션 안에서 받는 사람 찾기·알림 INSERT까지)으로 같은 일을 하면 잠금을 쥔 시간이 얼마였는지 (롤백해 흔적은 남기지 않는다)
    let oldMs = 0;
    const notifications = app.get(NotificationService);
    await prisma
      .$transaction(async (tx) => {
        const t = performance.now();
        const old = await tx.activityLog.create({ data: input(action) });
        await notifications.onActivity(tx, old);
        oldMs = performance.now() - t;
        throw new Error('measure-only');
      })
      .catch(() => undefined);
    console.log(`#16 잠금을 쥔 시간: 예전 ${oldMs.toFixed(1)}ms → 지금 ${txMs.toFixed(1)}ms`);
  });

  it('롤백되면 기록도 알림도 남지 않는다', async () => {
    const action = 'workspace.icon_changed';
    await expect(
      prisma.$transaction(async (tx) => {
        await activity.record(tx, input(action));
        throw new Error('rollback');
      }),
    ).rejects.toThrow('rollback');
    expect(await prisma.activityLog.count({ where: { workspaceId, action } })).toBe(0);
    expect(await notesFor(action)).toBe(0);
  });

  it('나누지 못한 기록은 주기 점검이 한 번만 나눈다 (겹쳐 불러도)', async () => {
    const action = 'workspace.business_type_changed';
    const log = await prisma.activityLog.create({
      data: { ...input(action), createdAt: new Date(Date.now() - 5 * 60_000) },
      select: { id: true },
    });
    const sweeper = app.get(ActivityFanoutSweeper);
    await Promise.all([sweeper.tick(), activity.fanout(log.id), activity.fanout(log.id)]);
    expect(await notesFor(action)).toBe(1);
    await sweeper.tick();
    expect(await notesFor(action)).toBe(1);
  });
});
