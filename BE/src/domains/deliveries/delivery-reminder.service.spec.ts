// 납품 알림 메일 작업(delivery-reminder.service.ts)의 납품 알림·광고주 결정 알림 단위 테스트.
// DB·알림 대기열·메일은 가짜로 두고, "보내기 직전에 무엇을 다시 확인하고 어떤 값으로 문구를 만드는지"만 본다.
// 실제 DB·Redis로 이어지는 흐름은 test/delivery-share-orders.e2e-spec.ts.
import { ConfigService } from '@nestjs/config';
import { Mail } from '../../core/infra/mail/mail.service';
import { OutboxEntry } from '../../core/infra/queue/notice-outbox.service';
import { DeliveryNoticeJobData } from '../../core/infra/queue/queues';
import { DeliveryReminderService } from './delivery-reminder.service';

const sentAt = new Date('2026-10-30T06:00:00Z');
const autoAcceptAt = new Date('2026-11-13T06:00:00Z');

function setup(row: Record<string, unknown>) {
  const delivery = {
    id: 10n,
    publicId: 'D1',
    projectId: 3n,
    title: '최종본',
    round: 2,
    status: 'SENT',
    sentAt,
    autoAcceptAt,
    autoAccepted: false,
    decisionNote: null,
    reminderCount: 0,
    createdById: 7n,
    project: { id: 3n, publicId: 'P1', title: '향수 촬영' },
    ...row,
  };
  const user = { id: 7n, publicId: 'U7', email: 'u7@example.com' };
  const prisma = {
    delivery: { findFirst: jest.fn().mockResolvedValue(delivery) },
    user: {
      findFirst: jest.fn().mockResolvedValue(user),
      findMany: jest.fn().mockResolvedValue([{ publicId: 'C1' }, { publicId: 'C2' }]),
      findUnique: jest.fn().mockResolvedValue({ publicId: 'U7' }),
    },
    projectMember: { findFirst: jest.fn().mockResolvedValue({ role: 'CLIENT' }) },
  };
  const access = { canEditProject: jest.fn().mockResolvedValue(true) };
  const mail = { send: jest.fn<Promise<void>, [Mail]>().mockResolvedValue(undefined) };
  const outbox = {
    record: jest
      .fn<Promise<unknown[]>, [unknown, OutboxEntry[]]>()
      .mockImplementation((_tx, entries) =>
        Promise.resolve(entries.map((e, i) => ({ ...e, id: `O${i}` }))),
      ),
    relay: jest.fn().mockResolvedValue(undefined),
  };
  const config = new ConfigService({
    DELIVERY_AUTO_ACCEPT_DAYS: 14,
    DELIVERY_REMINDER_DAYS: [3, 7],
    APP_WEB_URL: 'http://localhost:5173',
  });
  const service = new DeliveryReminderService(
    prisma as never,
    {} as never,
    access as never,
    mail as never,
    config as never,
    outbox as never,
  );
  return { service, prisma, access, mail, outbox };
}

const sentJob: DeliveryNoticeJobData = { kind: 'SENT', deliveryId: 'D1', userId: 'C1' };
const decidedJob: DeliveryNoticeJobData = { kind: 'DECIDED', deliveryId: 'D1', userId: 'U7' };

/**
 * 대조군: 조건이 모두 맞는 같은 작업은 실제로 메일 한 통을 보낸다.
 * "보내지 않는다"만 확인하면, 작업 종류를 아예 처리하지 못해 아무것도 보내지 않는 경우와 구별되지 않는다.
 * 그래서 보내지 않는 경우를 확인하는 테스트마다 이 대조군을 함께 돌려, 막은 것이 그 조건 때문임을 보인다.
 */
async function expectSentWhenAllowed(
  job: DeliveryNoticeJobData,
  row: Record<string, unknown> = {},
) {
  const ok = setup(row);
  await ok.service.deliver(job);
  expect(ok.mail.send).toHaveBeenCalledTimes(1);
}

describe('DeliveryReminderService 납품 알림 (SENT)', () => {
  it('보낼 때의 회차 행으로 문구를 만든다 (요청이 읽은 값이 아니라 커밋된 제목·기한)', async () => {
    const { service, mail, prisma } = setup({ title: '최종본 v2' });
    await service.deliver(sentJob);
    expect(mail.send).toHaveBeenCalledTimes(1);
    const sent = mail.send.mock.calls[0][0];
    expect(sent.to).toBe('u7@example.com');
    expect(sent.subject).toBe('[Scenarié] "향수 촬영" 2회차 납품');
    expect(sent.text).toContain('결과물 「최종본 v2」이 도착했어요');
    expect(sent.text).toContain('자동으로 수령 확인돼요');
    // 받는 사람은 지금도 이 프로젝트의 광고주여야 한다
    expect(prisma.projectMember.findFirst).toHaveBeenCalledWith({
      where: { projectId: 3n, userId: 7n, role: 'CLIENT' },
    });
  });

  it('받는 사람은 정상 계정·탈퇴하지 않음·이메일 인증을 모두 만족해야 한다 (리마인더와 같은 기준)', async () => {
    const { service, mail, prisma } = setup({});
    prisma.user.findFirst.mockResolvedValueOnce(null);
    await service.deliver(sentJob);
    expect(prisma.user.findFirst).toHaveBeenCalledWith({
      where: { publicId: 'C1', status: 'ACTIVE', deletedAt: null, emailVerifiedAt: { not: null } },
    });
    expect(mail.send).not.toHaveBeenCalled();
    await expectSentWhenAllowed(sentJob);
  });

  it('납품이 커밋되지 않았으면(롤백) 보내지 않는다', async () => {
    const { service, mail } = setup({ status: 'PREPARING', sentAt: null, autoAcceptAt: null });
    await service.deliver(sentJob);
    expect(mail.send).not.toHaveBeenCalled();
    await expectSentWhenAllowed(sentJob);
  });

  it('그 사이 다른 광고주가 응답했어도 납품 안내는 보내되, 지난 자동 확정 기한은 적지 않는다', async () => {
    const { service, mail } = setup({ status: 'ACCEPTED', decidedAt: new Date() });
    await service.deliver(sentJob);
    const sent = mail.send.mock.calls[0][0];
    expect(sent.text).toContain('이 도착했어요');
    expect(sent.text).not.toContain('자동으로');
  });

  it('광고주가 더 이상 그 프로젝트의 광고주가 아니면 보내지 않는다', async () => {
    const { service, mail, prisma } = setup({});
    prisma.projectMember.findFirst.mockResolvedValueOnce(null);
    await service.deliver(sentJob);
    expect(mail.send).not.toHaveBeenCalled();
    await expectSentWhenAllowed(sentJob);
  });

  it('알림은 정상·인증된 광고주마다 하나씩 만든다', async () => {
    const { service, prisma } = setup({});
    const jobs = await service.sentNoticeJobs({ publicId: 'D1', projectId: 3n });
    expect(prisma.user.findMany).toHaveBeenCalledWith({
      where: {
        status: 'ACTIVE',
        deletedAt: null,
        emailVerifiedAt: { not: null },
        projectMembers: { some: { projectId: 3n, role: 'CLIENT' } },
      },
      select: { publicId: true },
    });
    expect(jobs).toEqual([
      { kind: 'SENT', deliveryId: 'D1', userId: 'C1' },
      { kind: 'SENT', deliveryId: 'D1', userId: 'C2' },
    ]);
  });

  it('알림은 주어진 트랜잭션으로 납품 알림 큐의 대기열에 쓴다 (큐에는 커밋된 뒤 relay가 넣는다)', async () => {
    const { service, outbox } = setup({});
    const tx = { marker: 'tx' };
    const records = await service.record(
      tx as never,
      await service.sentNoticeJobs({ publicId: 'D1', projectId: 3n }),
    );
    expect(outbox.record).toHaveBeenCalledWith(tx, [
      {
        queue: 'delivery-notice',
        name: 'delivery-sent',
        data: { kind: 'SENT', deliveryId: 'D1', userId: 'C1' },
      },
      {
        queue: 'delivery-notice',
        name: 'delivery-sent',
        data: { kind: 'SENT', deliveryId: 'D1', userId: 'C2' },
      },
    ]);
    // 트랜잭션 안에서는 큐에 넣지 않는다
    expect(outbox.relay).not.toHaveBeenCalled();
    await service.relay(records);
    expect(outbox.relay).toHaveBeenCalledWith(records);
  });
});

describe('DeliveryReminderService 광고주 결정 알림 (DECIDED)', () => {
  it('수정 요청이면 회차 행에 저장된 광고주의 내용을 붙여 제작자에게 보낸다', async () => {
    const { service, mail } = setup({
      status: 'REVISION_REQUESTED',
      decisionNote: '색감을 따뜻하게',
    });
    await service.deliver(decidedJob);
    const sent = mail.send.mock.calls[0][0];
    expect(sent.to).toBe('u7@example.com');
    expect(sent.subject).toContain('광고주가 수정을 요청했어요');
    expect(sent.text).toContain('색감을 따뜻하게');
  });

  it('이메일 인증을 마치지 않았거나 정상 계정이 아닌 제작자에게는 보내지 않는다', async () => {
    const { service, mail, prisma } = setup({ status: 'ACCEPTED' });
    prisma.user.findFirst.mockResolvedValueOnce(null); // 조건(ACTIVE·탈퇴 안 함·인증)에 맞는 사용자 없음
    await service.deliver(decidedJob);
    expect(prisma.user.findFirst).toHaveBeenCalledWith({
      where: { publicId: 'U7', status: 'ACTIVE', deletedAt: null, emailVerifiedAt: { not: null } },
    });
    expect(mail.send).not.toHaveBeenCalled();
    await expectSentWhenAllowed(decidedJob, { status: 'ACCEPTED' });
  });

  it('지금 이 프로젝트를 다룰 수 없으면 보내지 않고, 회차를 만든 사람이 아니어도 다룰 수 있으면 보낸다', async () => {
    const a = setup({ status: 'ACCEPTED' });
    a.access.canEditProject.mockResolvedValueOnce(false);
    await a.service.deliver(decidedJob);
    expect(a.mail.send).not.toHaveBeenCalled();

    // 받는 사람은 작업을 넣을 때 정한다 (만든 사람·납품한 사람·담당자, 없으면 OWNER·MANAGER: teamRecipientIds).
    // 워커는 그 사람이 지금도 프로젝트를 다룰 수 있는지만 다시 본다
    await expectSentWhenAllowed(decidedJob, { status: 'ACCEPTED', createdById: 8n });
  });

  it('결정이 커밋되지 않았거나(아직 SENT) 자동 확정된 회차면 보내지 않는다', async () => {
    const a = setup({ status: 'SENT' });
    await a.service.deliver(decidedJob);
    expect(a.mail.send).not.toHaveBeenCalled();

    const b = setup({ status: 'ACCEPTED', autoAccepted: true });
    await b.service.deliver(decidedJob);
    expect(b.mail.send).not.toHaveBeenCalled();

    await expectSentWhenAllowed(decidedJob, { status: 'ACCEPTED' });
  });

  describe('결정 알림 받는 사람 (teamRecipientIds)', () => {
    const source = {
      publicId: 'D1',
      projectId: 3n,
      createdById: 7n,
      sentById: 8n,
      project: { id: 3n, workspaceId: 1n },
    };
    /** 후보(만든 사람·납품한 사람·담당자) 중 정상 계정인 사람과, 그중 프로젝트를 다룰 수 있는 사람을 정해 둔다 */
    function recipients(opts: {
      active: [bigint, string][];
      canEdit: bigint[];
      managers?: string[];
    }) {
      const ctx = setup({});
      const findMany = jest
        .fn()
        // 1번째: 후보 중 정상 계정, 2번째: (아무도 없을 때) 워크스페이스 OWNER·MANAGER
        .mockResolvedValueOnce(opts.active.map(([id, publicId]) => ({ id, publicId })))
        .mockResolvedValueOnce((opts.managers ?? []).map((publicId) => ({ publicId })));
      Object.assign(ctx.prisma.user, { findMany });
      Object.assign(ctx.prisma, {
        projectMember: {
          ...ctx.prisma.projectMember,
          findMany: jest.fn().mockResolvedValue([{ userId: 9n }, { userId: 7n }]),
        },
      });
      ctx.access.canEditProject.mockImplementation((id: bigint) =>
        Promise.resolve(opts.canEdit.includes(id)),
      );
      return { ...ctx, findMany };
    }

    it('만든 사람·납품한 사람·담당자 중 지금 프로젝트를 다룰 수 있는 사람에게 하나씩 (같은 사람은 한 번)', async () => {
      const r = recipients({
        active: [
          [7n, 'U7'],
          [8n, 'U8'],
          [9n, 'U9'],
        ],
        canEdit: [8n, 9n],
      });
      await expect(r.service.decisionNoticeJobs(source)).resolves.toEqual([
        { kind: 'DECIDED', deliveryId: 'D1', userId: 'U8' },
        { kind: 'DECIDED', deliveryId: 'D1', userId: 'U9' },
      ]);
      // 후보는 중복 없이 한 번에 찾는다 (만든 사람 7은 담당자로도 있다)
      const where = (r.findMany.mock.calls[0] as [{ where: { id: { in: bigint[] } } }])[0].where;
      expect(where.id.in).toEqual([7n, 8n, 9n]);
      expect(r.findMany).toHaveBeenCalledTimes(1); // 맡은 사람이 있으면 OWNER·MANAGER까지 넓히지 않는다
    });

    it('맡은 사람이 아무도 남지 않았으면 워크스페이스 OWNER·MANAGER에게 보낸다', async () => {
      const r = recipients({ active: [[7n, 'U7']], canEdit: [], managers: ['O1', 'M1'] });
      await expect(r.service.teamRecipientIds(source)).resolves.toEqual(['O1', 'M1']);
      expect(r.findMany).toHaveBeenCalledTimes(2);
    });
  });
});
