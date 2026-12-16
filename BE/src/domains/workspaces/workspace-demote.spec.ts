// MEMBER로 강등된 사람의 알림 정리 범위: 담당(ASSIGNEE) 프로젝트 알림만 남기고 작업실 단위·다른 프로젝트 알림은 지운다
import { WorkspaceService } from './workspace.service';

describe('WorkspaceService removeNotificationsOfDemoted', () => {
  it('담당 프로젝트 밖의 그 작업실 알림만 지운다', async () => {
    const tx = {
      projectMember: { findMany: jest.fn().mockResolvedValue([{ projectId: 7n }]) },
      notification: { deleteMany: jest.fn().mockResolvedValue({ count: 2 }) },
    };
    // private 메서드라 생성자 의존성 없이 프로토타입으로 직접 부른다
    const service = Object.create(WorkspaceService.prototype) as {
      removeNotificationsOfDemoted(tx: unknown, workspaceId: bigint, userId: bigint): Promise<void>;
    };
    await service.removeNotificationsOfDemoted(tx, 1n, 9n);

    expect(tx.projectMember.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { userId: 9n, role: 'ASSIGNEE', project: { workspaceId: 1n } },
      }),
    );
    expect(tx.notification.deleteMany).toHaveBeenCalledWith({
      where: {
        userId: 9n,
        workspaceId: 1n,
        OR: [{ projectId: null }, { projectId: { notIn: [7n] } }],
      },
    });
  });
});
