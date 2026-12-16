import { Db } from '../../core/infra/prisma/prisma.service';
import { ActivityLogService } from '../activities/activity-log.service';
import { InvitationCleanupService } from './invitation-cleanup.service';

// 받는 사람 쪽 정리(이메일 변경·탈퇴): 만료된 초대는 건드리지 않고, 취소한 초대마다 활동 기록을 남기는지 본다
describe('InvitationCleanupService.revokeReceivedBy', () => {
  const setup = (lockedIds: bigint[]) => {
    const candidate = (id: bigint) => ({
      id,
      workspaceId: 7n,
      projectId: null,
      email: 'x@example.com',
      invitee: { uid: '123456789' },
    });
    const tx = {
      invitation: {
        findMany: jest.fn().mockResolvedValue([candidate(1n), candidate(2n)]),
        updateMany: jest.fn().mockResolvedValue({ count: lockedIds.length }),
      },
      // FOR UPDATE 뒤에도 PENDING인 행만 돌려준다 (그 사이 수락된 초대는 빠진다)
      $queryRaw: jest.fn().mockResolvedValue(lockedIds.map((id) => ({ id }))),
    };
    const activity = { recordMany: jest.fn().mockResolvedValue(undefined) };
    const service = new InvitationCleanupService(activity as unknown as ActivityLogService);
    return {
      tx,
      activity,
      run: () =>
        service.revokeReceivedBy(tx as unknown as Db, {
          inviteeId: 9n,
          reason: 'invitee_email_changed',
        }),
    };
  };

  it('만료 전 PENDING만 고르고, 잠근 뒤에도 PENDING인 초대만 바꾸며 한 건마다 기록한다', async () => {
    const { tx, activity, run } = setup([2n]);
    expect(await run()).toBe(1);

    expect(tx.invitation.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          AND: [
            { inviteeUserId: 9n },
            { status: 'PENDING', expiresAt: { gt: expect.any(Date) as Date } },
          ],
        },
      }),
    );
    expect(tx.invitation.updateMany).toHaveBeenCalledWith({
      where: { id: { in: [2n] }, status: 'PENDING' },
      data: { status: 'REVOKED' },
    });
    expect(activity.recordMany).toHaveBeenCalledWith(tx, [
      expect.objectContaining({
        workspaceId: 7n,
        actorId: 9n,
        action: 'invitation.revoked',
        targetId: 2n,
        payload: { uid: '123456789', reason: 'invitee_email_changed' },
      }),
    ]);
  });

  it('잠근 뒤 남은 초대가 없으면 바꾸지도 기록하지도 않는다', async () => {
    const { tx, activity, run } = setup([]);
    expect(await run()).toBe(0);
    expect(tx.invitation.updateMany).not.toHaveBeenCalled();
    expect(activity.recordMany).not.toHaveBeenCalled();
  });
});
