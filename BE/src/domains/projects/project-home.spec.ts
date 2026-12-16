// ProjectService.home: 작업실마다 상한(1,000개)을 따로 보장하는지.
// 프로젝트가 아주 많은 작업실 하나가 다른 작업실의 홈 목록을 비우면 안 된다 (DB는 가짜로, where·take를 그대로 따른다)
import { ProjectService } from './project.service';

const project = (i: number, workspaceId: bigint) => ({
  publicId: `P${i}`,
  workspaceId,
  title: `프로젝트 ${i}`,
  clientName: '',
  status: 'IN_PROGRESS',
  dueDate: null,
  members: [],
  archivedAt: null,
  createdAt: new Date(0),
  updatedAt: new Date(0),
});

describe('ProjectService.home', () => {
  it('큰 작업실 A(2,001개)가 있어도 B의 프로젝트가 나오고, A만 cut=true다', async () => {
    const rows = [...Array.from({ length: 2001 }, (_, i) => project(i, 1n)), project(9999, 2n)];
    const service = Object.create(ProjectService.prototype) as ProjectService;
    Object.assign(service, {
      listClientProjects: () => Promise.resolve([]),
      prisma: {
        workspaceMember: {
          findMany: () =>
            Promise.resolve([
              { workspaceId: 1n, role: 'OWNER', workspace: { publicId: 'A' } },
              { workspaceId: 2n, role: 'OWNER', workspace: { publicId: 'B' } },
            ]),
        },
        project: {
          findMany: ({ where, take }: { where: { workspaceId?: bigint }; take: number }) =>
            rows
              .filter((p) => where.workspaceId === undefined || p.workspaceId === where.workspaceId)
              .slice(0, take),
        },
      },
    });
    const { teams } = await service.home(1n);
    expect(teams[0]).toMatchObject({ workspaceId: 'A', cut: true });
    expect(teams[0].projects).toHaveLength(1000);
    expect(teams[1]).toMatchObject({ workspaceId: 'B', cut: false });
    expect(teams[1].projects.map((p) => p.id)).toEqual(['P9999']);
  });
});
