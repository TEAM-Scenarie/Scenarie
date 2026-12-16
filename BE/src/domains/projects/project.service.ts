// 프로젝트(제작 건) 로직. (기능 명세 C-1 ~ C-4, C-7)
// 광고주 초대(C-6)는 domains/invitations/invitation.service.ts, 브리프(C-5)는 domains/briefs/brief.service.ts가 담당한다.
//
// [누가 무엇을 할 수 있나] (access.service.ts의 ProjectAccessLevel)
//   VIEW   (참여자)        : 상세·참여자 목록 조회
//   EDIT   (MANAGER·담당자): 수정, 상태 변경, 광고주 초대·제외
//   MANAGE (MANAGER)       : 생성, 보관·보관 해제, 담당자 배정·해제
//   목록은 워크스페이스 MEMBER도 호출할 수 있지만, 담당자로 배정된 프로젝트만 보인다.
//   목록의 납기·담당자 필터(dueBefore·overdue·assigneeId)는 이 범위 안에서 거른다 (project-filter.ts).
//
// [보관·종료 중 쓰기 잠금] (access.service.ts 상단 주석)
//   보관된 프로젝트의 수정·상태 변경·담당자 배정은 409 PROJECT_ARCHIVED. 보관 해제로 되돌린다.
//   종료(CLOSED)된 프로젝트도 같은 동작이 409 PROJECT_CLOSED다 (종료는 되돌릴 수 없다).
//   담당자 해제·광고주 제외는 접근을 줄이는 동작이라 보관·종료 중에도 허용한다.
//
// [상태 변경의 추가 규칙] (project-status.ts [표 위에 얹는 두 가지 제한])
//   - 승인(APPROVED)으로의 수동 변경은 워크스페이스 MANAGER 이상만 (담당자 MEMBER는 403)
//   - 마지막 납품 회차가 광고주의 수정 요청 상태면 DELIVERED·CLOSED로 넘기지 않는다 (409 INVALID_DELIVERY_STATE)
//   - 지금 상태와 같은 상태를 보내면(버튼 두 번 누름) 아무것도 바꾸지 않고 200 (활동 기록 없음)
import { assertProjectAllowed } from '../plans/billing-account';
import { ConfigService } from '@nestjs/config';
import { Env } from '../../core/config/env.validation';
import { Injectable } from '@nestjs/common';
import { Prisma, ProjectStatus } from '../../generated/prisma/client';
import { Paginated } from '../../core/common/response.interceptor';
import { newPublicId } from '../../core/common/utils/crypto';
import { escapeLike } from '../../core/common/utils/like-pattern';
import { AppException } from '../../core/errors';
import { Db, PrismaService } from '../../core/infra/prisma/prisma.service';
import {
  ClientProjectView,
  fromDateString,
  ProjectDetail,
  ProjectMemberView,
  ProjectSummary,
  toDateString,
  toProjectDetail,
  toProjectMemberView,
  type AssigneeWorkspaceInfo,
  toProjectSummary,
} from './project.model';
import {
  CreateProjectDto,
  ListProjectsQuery,
  ProjectSort,
  UpdateProjectDto,
} from './project.schema';
import { toSkipTake } from '../../core/common/pagination.schema';
import {
  AccessService,
  assertNotArchived,
  hasRole,
  ProjectAccess,
  projectArchived,
  projectClosed,
  projectNotFound,
} from '../workspaces/access.service';
import { ActivityLogService } from '../activities/activity-log.service';
import { InvitationCleanupService } from '../invitations/invitation-cleanup.service';
import {
  allowedNextStatuses,
  BLOCKED_WHILE_REVISION_PENDING,
  canTransition,
  MANAGER_ONLY_TARGETS,
} from './project-status';
import { projectListFilterWhere } from './project-filter';
import { currentKstDate } from '../../core/common/utils/month';

// 사람·워크스페이스 행에서 응답에 쓰는 열만 읽는다 (아래 WITH_ASSIGNEES 주석)
const PERSON_SELECT = { publicId: true, name: true } satisfies Prisma.UserSelect;

// 목록·상세 응답에 담당자 이름이 필요하므로 항상 같이 가져온다.
// 사용자 행 전체를 읽으면 프로필 사진(BLOB)까지 프로젝트 × 담당자 수만큼 읽게 되므로, 응답에 쓰는 publicId·name만 고른다
// 홈(GET /me/home)이 작업실 하나에서 받는 프로젝트 상한. 예전 홈(teamProjects)도 100개씩 10쪽까지 받았다
const HOME_CAP = 1000;

const WITH_ASSIGNEES = {
  members: {
    where: { role: 'ASSIGNEE' },
    include: { user: { select: PERSON_SELECT } },
    orderBy: { createdAt: 'asc' },
  },
} satisfies Prisma.ProjectInclude;

/**
 * "납품 수정 요청이 남아 있는지"를 볼 마지막 회차의 조건. 준비 중(PREPARING)·폐기(DISCARDED) 회차는 광고주에게 납품한 적이 없어 빼고 본다.
 * 이 조건의 마지막 회차가 REVISION_REQUESTED면, 수정 회차를 아직 납품하지 않은 것이다 (안 만들었거나, 준비 중이거나, 폐기함).
 * 준비 중 회차를 포함하면 빈 회차를 만드는 것만으로 수정 요청이 가려져, 납품 없이 DELIVERED로 넘어갈 수 있다.
 */
const latestRoundWhere = (projectId: bigint): Prisma.DeliveryWhereInput => ({
  projectId,
  status: { notIn: ['PREPARING', 'DISCARDED'] },
});

/** "-createdAt" → { createdAt: 'desc' } */
function toOrderBy(sort: ProjectSort): Prisma.ProjectOrderByWithRelationInput[] {
  const desc = sort.startsWith('-');
  const field = (desc ? sort.slice(1) : sort) as 'createdAt' | 'updatedAt' | 'dueDate' | 'title';
  // 값이 같을 때 순서가 매번 바뀌지 않도록 id를 두 번째 정렬 기준으로 둔다 (페이지 넘길 때 중복·누락 방지)
  return [{ [field]: desc ? 'desc' : 'asc' }, { id: 'desc' }];
}

@Injectable()
export class ProjectService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: AccessService,
    private readonly activity: ActivityLogService,
    private readonly invitationCleanup: InvitationCleanupService,
    private readonly config: ConfigService<Env, true>,
  ) {}

  // ---------- 프로젝트 ----------

  /**
   * 프로젝트 생성 (C-1). 최소 권한 워크스페이스 MANAGER
   * 실패: 400 VALIDATION_FAILED (assigneeIds에 워크스페이스 멤버가 아닌 사람, details에 해당 ID)
   */
  async create(userId: bigint, wid: string, dto: CreateProjectDto): Promise<ProjectDetail> {
    const me = await this.access.requireWorkspaceRole(userId, wid, 'MANAGER');

    const assigneeIds = [...new Set(dto.assigneeIds ?? [])];

    const project = await this.prisma.$transaction(async (tx) => {
      // 담당자 ID(publicId) → 내부 userId. 모두 이 워크스페이스 멤버여야 한다.
      // 워크스페이스 행을 공유 잠금으로 잡은 뒤 확인한다 (addAssignee의 [워크스페이스 행을 잠근 뒤 ...] 설명과 같은 이유).
      // 같은 순간 담당자로 지정한 사람이 내보내지면, 내보내기가 끝난 뒤 그 사람의 배정이 새로 생기지 않게 순서를 정한다.
      // 잠금 읽기 뒤 첫 일반 조회라 앞서 커밋된 내보내기까지 반영된 값을 본다.
      // 같은 잠금에서 워크스페이스가 그 사이 삭제됐는지도 확인한다(404). 확인하지 않으면 삭제가 끝난 워크스페이스에
      // 프로젝트·담당자·활동 기록이 새로 생기고, 응답은 404(아래 get)인데 행만 남는다 (access.service.ts lockLiveWorkspaceShared)
      const limitsOn = this.config.get('PLAN_CREATE_LIMITS', { infer: true }) === 'on';
      // 한도를 세기 전에 작업실 행을 배타 잠금으로 잡는다: 공유 잠금만으로는 같은 작업실에 두 개를 정확히 동시에 만들 때
      // 둘 다 "1개"로 세어 한도를 하나 넘겼다. 같은 작업실의 프로젝트 만들기만 줄을 서고, 아래 공유 잠금은 같은 트랜잭션이라 바로 통과한다
      if (limitsOn)
        await tx.$queryRaw`SELECT id FROM workspaces WHERE id = ${me.workspaceId} FOR UPDATE`;
      await this.access.lockLiveWorkspaceShared(tx, me.workspaceId);
      // 판별 '작업실마다 프로젝트 수' 한도 (판은 이 작업실 대표의 것, 관리자 '요금제'에서 정함, plans/billing-account.ts)
      await assertProjectAllowed(tx, me.workspaceId, limitsOn);
      const candidates = assigneeIds.length
        ? await tx.workspaceMember.findMany({
            where: { workspaceId: me.workspaceId, user: { publicId: { in: assigneeIds } } },
            include: { user: true },
          })
        : [];
      // 지정한 담당자의 사용자 행을 공유 잠금으로 읽어, 같은 순간 탈퇴한 사람은 멤버가 아닌 것으로 본다.
      // 워크스페이스 행 잠금은 그 사람의 탈퇴와 순서를 정하지 못하기 때문이다 (access.service.ts lockActiveUserIds).
      // 위 조회는 탈퇴가 커밋되기 전 값을 봤을 수 있지만, 이 잠금 읽기는 탈퇴가 끝날 때까지 기다린 뒤 최신 값을 본다.
      const active = await this.access.lockActiveUserIds(
        tx,
        candidates.map((m) => m.userId),
      );
      const members = candidates.filter((m) => active.has(m.userId));
      if (members.length !== assigneeIds.length) {
        const found = new Set(members.map((m) => m.user.publicId));
        throw new AppException(
          'VALIDATION_FAILED',
          '작업실 팀원만 담당자로 정할 수 있어요.',
          assigneeIds.filter((id) => !found.has(id)),
        );
      }

      const p = await tx.project.create({
        data: {
          publicId: newPublicId(),
          workspaceId: me.workspaceId,
          title: dto.title,
          clientName: dto.clientName,
          dueDate: fromDateString(dto.dueDate),
          createdById: userId,
          members: { create: members.map((m) => ({ userId: m.userId, role: 'ASSIGNEE' })) },
        },
      });
      await this.activity.record(tx, {
        workspaceId: me.workspaceId,
        projectId: p.id,
        actorId: userId,
        action: 'project.created',
        targetType: 'project',
        targetId: p.id,
        payload: { title: p.title, clientName: p.clientName },
      });
      return p;
    });
    return this.get(userId, project.publicId);
  }

  /**
   * 프로젝트 목록 (C-2). 최소 권한 워크스페이스 MEMBER (MEMBER는 배정된 것만)
   * 응답: { items, page, size, total } → 공통 인터셉터가 { data, meta }로 바꿔준다
   */
  async list(
    userId: bigint,
    wid: string,
    query: ListProjectsQuery,
  ): Promise<Paginated<ProjectSummary> & { counts?: { overdue: number; closed: number } }> {
    const me = await this.access.requireWorkspaceRole(userId, wid, 'MEMBER');

    // MANAGER 미만(MEMBER)은 내가 담당자인 프로젝트만 (목록과 meta.counts가 같은 범위를 쓴다)
    const visible: Prisma.ProjectWhereInput = !hasRole(me.role, 'MANAGER')
      ? { members: { some: { userId, role: 'ASSIGNEE' } } }
      : {};
    const where: Prisma.ProjectWhereInput = {
      workspaceId: me.workspaceId,
      deletedAt: null,
      archivedAt: query.archived ? { not: null } : null,
      status: query.status,
      // 검색어는 제목 또는 광고주명에 포함되면 찾는다. (MySQL 기본 정렬 규칙이라 대소문자 구분 안 함)
      // contains는 LIKE '%검색어%'로 바뀌는데, Prisma가 검색어 안의 %·_ 를 이스케이프하지 않는다.
      // 그대로 두면 "%"는 모든 문자열, "_"는 아무 한 글자로 해석되어 "50%_할인"을 찾을 때 엉뚱한 결과가 나온다.
      // 그래서 글자 그대로 찾도록 직접 이스케이프한다. (core/common/utils/like-pattern.ts 참고)
      ...(query.q && {
        OR: [
          { title: { contains: escapeLike(query.q) } },
          { clientName: { contains: escapeLike(query.q) } },
        ],
      }),
      ...visible,
      // 납기·담당자 필터는 위의 범위 제한과 AND로 묶여, 원래 볼 수 있는 범위 안에서만 거른다 (project-filter.ts)
      // 필터가 없으면 빈 AND([])라 결과가 바뀌지 않는다
      AND: projectListFilterWhere(query, currentKstDate()),
    };

    // 개수와 목록을 한 트랜잭션에서 읽어 서로 어긋나지 않게 한다
    const [total, projects] = await this.prisma.$transaction([
      this.prisma.project.count({ where }),
      this.prisma.project.findMany({
        where,
        include: WITH_ASSIGNEES,
        orderBy: toOrderBy(query.sort),
        ...toSkipTake(query),
      }),
    ]);
    const page = {
      items: projects.map(toProjectSummary),
      page: query.page,
      size: query.size,
      total,
    };
    if (!query.counts) return page;
    // meta.counts (#13): 보관 안 된·볼 수 있는 프로젝트 중 마감 지남·종료 수. overdue=true / status=CLOSED 목록의 total과 같은 조건
    const base: Prisma.ProjectWhereInput = {
      workspaceId: me.workspaceId,
      deletedAt: null,
      archivedAt: null,
      ...visible,
    };
    const [overdue, closed] = await Promise.all([
      this.prisma.project.count({
        where: { ...base, AND: projectListFilterWhere({ overdue: true }, currentKstDate()) },
      }),
      this.prisma.project.count({ where: { ...base, status: 'CLOSED' } }),
    ]);
    return { ...page, counts: { overdue, closed } };
  }

  /** 프로젝트 상세 (C-3). 최소 권한 참여자 */
  async get(userId: bigint, pid: string): Promise<ProjectDetail> {
    const access = await this.access.requireProject(userId, pid, 'VIEW');
    return this.detail(access);
  }

  /**
   * 프로젝트 수정 (C-3). 최소 권한 MANAGER·담당자. 바뀐 필드만 활동 기록에 남긴다
   * 실패: 409 PROJECT_ARCHIVED (보관된 프로젝트), 409 PROJECT_CLOSED (종료된 프로젝트)
   */
  async update(userId: bigint, pid: string, dto: UpdateProjectDto): Promise<ProjectDetail> {
    // 권한·보관 여부는 여기서 먼저 확인한다 (보관 중이면 트랜잭션을 열지 않고 바로 409)
    const access = await this.access.requireProject(userId, pid, 'EDIT', { write: true });
    const { project } = access;

    await this.prisma.$transaction(async (tx) => {
      // 프로젝트 행을 잠그기 전에 워크스페이스 행부터 잡는다 (access.service.ts lockWorkspaceShared [잠금 순서]).
      // 워크스페이스·프로젝트 삭제 여부도 잠근 뒤 확인한다. requireProject 뒤 삭제가 먼저 커밋됐으면 404로 끝나,
      // 삭제된 프로젝트의 값을 바꾸고 활동 기록을 남기지 않는다 (lockWritableProject와 같은 확인)
      await this.access.lockLiveWorkspaceShared(tx, project.workspaceId, projectNotFound);
      // [바뀐 필드를 트랜잭션 안에서, 잠근 행 기준으로 고르는 이유]
      //   위 requireProject가 읽은 값은 잠금 없이 트랜잭션 밖에서 읽은 것이라, 그 뒤 다른 수정이 먼저 커밋됐을 수 있다.
      //   그 옛 값으로 "바뀐 필드"를 고르면 실제로 바뀌는 값과 기록이 어긋난다.
      //   예) 제목이 A일 때 읽은 요청이 {title: A, clientName: X}를 보내는 사이 다른 요청이 제목을 B로 커밋하면,
      //       옛 값 기준으로는 clientName만 바뀐 것으로 보이지만 저장은 제목까지 A로 되돌려, 되돌린 기록이 빠진다.
      //       {title: A}만 보냈다면 "바뀐 게 없음"으로 끝나 아무것도 쓰지 않고 200(제목 B)을 돌려준다.
      //   그래서 프로젝트 행을 FOR UPDATE로 읽어 가장 최근에 커밋된 값을 보고, 이 트랜잭션이 끝날 때까지 다른 수정·보관이
      //   끼어들지 못하게 한 뒤 그 값과 비교한다. 동시에 온 수정은 차례로 처리한 것과 같아지고(나중 요청의 값이 남는다),
      //   실제로 바뀐 필드는 모두 그 시점의 before와 함께 기록된다.
      //   보관 여부도 이 잠근 행으로 다시 확인한다. 보관이 먼저 커밋됐으면 409, 이쪽이 먼저면 보관이 이 트랜잭션을 기다린다.
      //   (lockWritableProject와 같은 방식이다. 수정에는 제목·광고주명·납기까지 필요해 같은 잠금 읽기를 여기서 직접 한다)
      const [row] = await tx.$queryRaw<
        {
          title: string;
          client_name: string;
          due_date: Date | null; // DATE 컬럼. 그 날짜의 UTC 자정(Date)으로 온다 (project.model.ts toDateString)
          archived_at: Date | null;
          deleted_at: Date | null;
          status: ProjectStatus;
        }[]
      >`SELECT title, client_name, due_date, archived_at, deleted_at, status FROM projects WHERE id = ${project.id} FOR UPDATE`;
      if (!row || row.deleted_at) throw projectNotFound();
      // 그 사이 보관(409 PROJECT_ARCHIVED)되거나 종료(409 PROJECT_CLOSED)됐는지도 잠근 행으로 본다
      assertNotArchived({ archivedAt: row.archived_at, status: row.status }, access);

      const before = {
        title: row.title,
        clientName: row.client_name,
        dueDate: toDateString(row.due_date),
      };
      const after = {
        title: dto.title ?? before.title,
        clientName: dto.clientName ?? before.clientName,
        dueDate: dto.dueDate === undefined ? before.dueDate : dto.dueDate,
      };
      const changed = (Object.keys(before) as (keyof typeof before)[]).filter(
        (k) => before[k] !== after[k],
      );
      if (changed.length === 0) return; // 지금 값과 같으면 쓰지도, 기록하지도 않는다

      // 바뀐 필드만 쓴다. 저장되는 값과 활동 기록의 필드가 항상 같은 목록(changed)에서 나오게 하기 위해서다
      await tx.project.update({
        where: { id: project.id },
        data: {
          ...(changed.includes('title') && { title: after.title }),
          ...(changed.includes('clientName') && { clientName: after.clientName }),
          ...(changed.includes('dueDate') && { dueDate: fromDateString(after.dueDate) }),
        },
      });
      await this.activity.record(tx, {
        workspaceId: project.workspaceId,
        projectId: project.id,
        actorId: userId,
        action: 'project.updated',
        targetType: 'project',
        targetId: project.id,
        payload: {
          before: Object.fromEntries(changed.map((k) => [k, before[k]])),
          after: Object.fromEntries(changed.map((k) => [k, after[k]])),
        },
      });
    });
    // detail()이 커밋 뒤 프로젝트를 DB에서 다시 읽어 응답을 만들므로, 트랜잭션 안에서 바뀐 행을 따로 읽어 넘기지 않는다
    return this.detail(access);
  }

  /**
   * 상태 변경 (C-4). 최소 권한 MANAGER·담당자 (APPROVED로는 워크스페이스 MANAGER 이상만)
   * 지금 상태와 같은 상태를 보내면 아무것도 바꾸지 않고 200 (활동 기록 없음, 버튼을 두 번 누른 경우)
   * 실패: 403 FORBIDDEN (MEMBER가 APPROVED로 변경), 409 INVALID_STATUS_TRANSITION (details: [{ from, allowed }]),
   *       409 PROJECT_ARCHIVED · PROJECT_CLOSED,
   *       409 INVALID_DELIVERY_STATE (진행 중인 납품 회차가 있는데 종료(CLOSED)하려 함,
   *                                  광고주가 수정을 요청한 회차를 다시 납품하기 전에 DELIVERED·CLOSED로 넘기려 함)
   */
  async changeStatus(userId: bigint, pid: string, to: ProjectStatus): Promise<ProjectDetail> {
    // 권한(404·403)만 먼저 본다. 보관·종료(409)는 아래 "같은 상태" 확인 뒤에 본다
    const access = await this.access.requireProject(userId, pid, 'EDIT');
    const { project } = access;
    const from = project.status;

    // [지금 상태와 같은 상태 요청 → 200, 아무것도 하지 않음]
    //   "다음 단계" 버튼을 두 번 누르면 두 번째 요청은 이미 바뀐 상태를 보낸다. 전에는 409 INVALID_STATUS_TRANSITION
    //   ("REVIEW에서 REVIEW로 변경할 수 없습니다")라 첫 요청이 성공했는데도 오류 안내가 떴다. 바랄 결과가 이미 이뤄졌으므로
    //   지금 상세를 그대로 돌려준다. 바꾸는 것이 없으니 활동 기록도 남기지 않고, 보관·종료된 프로젝트여도 쓰기가 아니라 200이다
    //   (종료 버튼을 두 번 눌러 두 번째가 PROJECT_CLOSED로 보이지 않게).
    if (from === to) return this.detail(access);
    // APPROVED로의 수동 변경은 MANAGER 이상만 (project-status.ts [표 위에 얹는 두 가지 제한] 1).
    // 403은 권한 문제라 보관·종료(409)나 전이 규칙(409)보다 먼저 알린다 (404 → 403 → 409 순서)
    if (MANAGER_ONLY_TARGETS.includes(to) && !access.canManage) {
      throw new AppException(
        'FORBIDDEN',
        `${to}(승인) 단계로는 작업실 관리자 이상만 바꿀 수 있어요. 보통은 광고주가 시안을 승인하면 저절로 바뀌어요.`,
      );
    }
    assertNotArchived(project, access);

    // details의 from·allowed는 프론트가 "다음 단계" 버튼을 다시 그리는 데 쓰므로, 항상 판단에 쓴 그 시점의 상태로 만든다.
    // 트랜잭션 안에서 동시 변경에 밀린 경우는 아래에서 다시 읽은 현재 상태(current)를 넘긴다.
    // allowed는 이 사람이 실제로 누를 수 있는 상태만 준다 (MEMBER에게 APPROVED를 주면 눌러도 403이라).
    // 납품 수정 요청에 따른 제한은 여기서 다시 읽지 않는다: 그 상태를 고르면 아래에서 이유와 함께 409로 알린다
    const invalid = (current: ProjectStatus = from) =>
      new AppException(
        'INVALID_STATUS_TRANSITION',
        canTransition(current, to)
          ? // 요청을 확인한 뒤 다른 요청이 먼저 상태를 바꿔 커밋한 경우. 지금 상태에서는 갈 수 있는 상태라도,
            // 사용자가 보고 고른 상태가 아니므로 바꾸지 않고 다시 선택하게 한다
            `그 사이 상태가 ${current}(으)로 바뀌었어요. 확인한 뒤 다시 시도해 주세요.`
          : `${current}에서 ${to}(으)로 변경할 수 없어요.`,
        [
          {
            from: current,
            allowed: allowedNextStatuses(current, {
              canManage: access.canManage,
              revisionPending: false,
            }),
          },
        ],
      );
    if (!canTransition(from, to)) throw invalid();

    await this.prisma.$transaction(async (tx) => {
      // 프로젝트 행을 바꾸기 전에 워크스페이스 행부터 잡고, 잠근 뒤 워크스페이스·프로젝트 삭제 여부를 다시 본다 (lockLiveProject).
      // 잠금 읽기라 아래 "첫 일반 읽기" 설명은 그대로 맞다
      await this.lockLiveProject(tx, project);
      // where에 status: from을 넣어서, 그 사이 다른 사람이 상태를 바꿨다면 아무것도 바꾸지 않는다.
      // archivedAt: null도 같이 넣어, 그 사이 보관됐다면 바꾸지 않는다 (update()와 같은 이유)
      const { count } = await tx.project.updateMany({
        where: { id: project.id, status: from, archivedAt: null },
        data: { status: to },
      });
      if (count === 0) {
        // 어느 조건 때문에 실패했는지 지금 값을 다시 읽어 오류를 고른다 (order.service.ts confirm과 같은 방식).
        // 이 트랜잭션의 첫 일반 읽기라 그 시점에 커밋된 최신 값을 본다.
        // 보관이 아니면 다른 요청이 상태를 먼저 바꾼 것이다. 이때 from(트랜잭션 밖에서 읽은 옛 상태)으로 응답하면
        // "REVIEW에서 APPROVED로 변경할 수 없습니다 / allowed: [APPROVED, …]"처럼 요청한 상태가 허용 목록에 들어 있는
        // 모순된 응답이 되므로, 지금 상태로 메시지와 details를 만든다
        const current = await tx.project.findUniqueOrThrow({
          where: { id: project.id },
          select: { archivedAt: true, status: true },
        });
        if (current.archivedAt) throw projectArchived(access);
        // 그 사이 다른 요청이 종료했으면 전이 규칙 위반이 아니라 "종료된 프로젝트"로 알린다
        if (current.status === 'CLOSED' && to !== 'CLOSED') throw projectClosed(access);
        // 그 사이 다른 요청(같은 버튼의 두 번째 클릭, 광고주 승인에 따른 자동 전이 등)이 이미 이 상태로 바꿨으면
        // 위의 "같은 상태" 경우와 같다: 바랄 결과가 이미 이뤄졌으므로 아무것도 쓰지 않고 200으로 끝낸다
        if (current.status === to) return;
        throw invalid(current.status);
      }

      // 종료(CLOSED)는 진행 중인 납품 회차(PREPARING·SENT)가 없을 때만 된다. CLOSED에서는 나가는 전이가 없어서,
      // 종료 뒤에 그 회차가 납품되거나 광고주가 수정을 요청하면 다음 회차를 만들 수 없는 상태로 멈춘다.
      // 준비 중 회차는 폐기하거나 납품을 마치고, 납품한 회차는 광고주의 수령 확인(또는 자동 확정)을 받은 뒤 종료한다.
      // 응답할 광고주가 남지 않은 회차는 MANAGER가 닫은 뒤 종료한다 (delivery.service.ts close).
      // 위의 조건부 update가 프로젝트 행을 잠근 뒤라, 이 프로젝트 행을 잠그고 회차를 만드는 경로(delivery.service.ts create)와는
      // 순서가 정해진다: 회차 생성이 먼저 커밋됐으면 여기서 그 회차를 보고, 종료가 먼저면 생성 쪽이 CLOSED를 보고 거절한다.
      // (회차를 잠그지 않는 읽기다. 이 트랜잭션의 첫 일반 읽기라 잠금을 얻은 시점에 커밋된 최신 값을 본다.
      //  회차 행을 잠그면 회차 행 → 프로젝트 행 순서로 잠그는 납품·수정 요청과 순서가 엇갈린다)
      if (to === 'CLOSED') {
        const open = await tx.delivery.findFirst({
          where: { projectId: project.id, status: { in: ['PREPARING', 'SENT'] } },
          orderBy: { round: 'desc' },
          select: { round: true, status: true },
        });
        if (open) {
          throw new AppException(
            'INVALID_DELIVERY_STATE',
            open.status === 'PREPARING'
              ? `준비 중인 납품 회차(${open.round}회차)가 있어 종료할 수 없어요. 납품하거나 폐기한 뒤 종료해 주세요.`
              : // 응답할 광고주가 남지 않은 회차는 MANAGER가 닫을 수 있다는 것도 알린다 (delivery.service.ts close)
                `광고주의 확인을 기다리는 납품 회차(${open.round}회차)가 있어 종료할 수 없어요. 수령 확인 뒤 종료해 주세요. (응답할 광고주가 남지 않았으면 MANAGER가 그 회차를 닫을 수 있어요)`,
          );
        }
      }

      // [광고주가 요청한 납품 수정을 건너뛰는 전이는 막는다]  (project-status.ts [표 위에 얹는 두 가지 제한] 2)
      //   광고주가 수정을 요청하면 프로젝트는 PRODUCTION으로 돌아온다. 이때 수동으로 DELIVERED → CLOSED를 누르면 수정 회차를
      //   한 번도 납품하지 않고 끝난 것이 되어, 광고주의 요청이 처리되지 않은 채 종료(되돌릴 수 없음)된다.
      //   그래서 마지막 회차(준비 중·폐기 제외)가 REVISION_REQUESTED인 동안은 DELIVERED·CLOSED로 넘기지 않는다.
      //   다음 회차를 납품하면 자동으로 DELIVERED가 되고(delivery.service.ts send) 마지막 회차가 바뀌어 이 제한이 풀린다.
      //   위의 종료 확인과 같은 읽기다: 프로젝트 행을 잠근 뒤의 일반 읽기라 회차 생성·수정 요청과 순서가 정해진 값을 본다
      if (BLOCKED_WHILE_REVISION_PENDING.includes(to)) {
        const latest = await tx.delivery.findFirst({
          where: latestRoundWhere(project.id),
          orderBy: { round: 'desc' },
          select: { round: true, status: true },
        });
        if (latest?.status === 'REVISION_REQUESTED') {
          throw new AppException(
            'INVALID_DELIVERY_STATE',
            `광고주가 고쳐 달라고 한 납품 회차(${latest.round}회차)가 있어서 ${to}(으)로 바꿀 수 없어요. 고친 회차를 만들어 납품해 주세요.`,
          );
        }
      }

      await this.activity.record(tx, {
        workspaceId: project.workspaceId,
        projectId: project.id,
        actorId: userId,
        action: 'project.status_changed',
        targetType: 'project',
        targetId: project.id,
        payload: { before: { status: from }, after: { status: to } },
      });
    });
    // update()와 같이, 응답은 detail()이 커밋 뒤 다시 읽은 값으로 만든다
    return this.detail(access);
  }

  /**
   * 보관 (C-3, 소프트 처리). 최소 권한 MANAGER
   * 보관된 프로젝트는 기본 목록에서 빠지고 ?archived=true 로 따로 조회한다. 이미 보관됐으면 그대로 둔다.
   */
  async archive(userId: bigint, pid: string): Promise<ProjectDetail> {
    const access = await this.access.requireProject(userId, pid, 'MANAGE');
    const { project } = access;
    if (project.archivedAt) return this.detail(access);

    await this.prisma.$transaction(async (tx) => {
      // 프로젝트 행을 바꾸기 전에 워크스페이스 행부터 잡고, 잠근 뒤 삭제 여부를 다시 본다 (lockLiveProject)
      await this.lockLiveProject(tx, project);
      // 위의 archivedAt 확인은 트랜잭션 밖에서 읽은 값이라, 같은 순간 들어온 다른 보관 요청도 null을 봤을 수 있다.
      // where에 archivedAt: null을 넣어 "아직 보관 안 된 경우에만" 바꾼다. (UPDATE가 행을 잠그므로 둘 중 하나만 바뀐다)
      // 이미 다른 요청이 보관했으면(count 0) 처음 보관한 시각을 덮어쓰지 않고, 보관 기록도 한 번만 남긴다.
      const { count } = await tx.project.updateMany({
        where: { id: project.id, archivedAt: null },
        data: { archivedAt: new Date() },
      });
      if (count === 0) return;
      await this.activity.record(tx, {
        workspaceId: project.workspaceId,
        projectId: project.id,
        actorId: userId,
        action: 'project.archived',
        targetType: 'project',
        targetId: project.id,
      });
    });
    // detail()이 DB에서 다시 읽으므로, 먼저 끝난 다른 요청이 보관했어도 실제 보관 시각이 응답에 담긴다
    return this.detail(access);
  }

  /**
   * 보관 해제. 최소 권한 MANAGER (보관과 같은 권한)
   * 보관된 프로젝트를 다시 기본 목록과 쓰기 가능한 상태로 돌린다. 보관 안 된 프로젝트면 그대로 둔다 (200).
   * 활동 기록 project.unarchived (payload.archivedAt: 해제 전 보관 시각)
   */
  async unarchive(userId: bigint, pid: string): Promise<ProjectDetail> {
    const access = await this.access.requireProject(userId, pid, 'MANAGE');
    const { project } = access;
    if (!project.archivedAt) return this.detail(access);

    await this.prisma.$transaction(async (tx) => {
      // 프로젝트 행을 바꾸기 전에 워크스페이스 행부터 잡고, 잠근 뒤 삭제 여부를 다시 본다 (lockLiveProject)
      await this.lockLiveProject(tx, project);
      // archive()와 같은 방식: "지금 보관 중일 때만" 바꾸는 조건부 update.
      // 같은 순간 들어온 해제 요청이 둘이면 하나만 바꾸고 기록도 한 번만 남는다.
      // 보관과 해제가 동시에 오면 프로젝트 행을 먼저 잡은 쪽이 먼저 반영되고, 나중 쪽은 바뀐 값을 보고 판단한다
      // (해제가 먼저면 보관은 archivedAt: null을 보고 다시 보관, 보관이 먼저면 해제는 그 보관을 풀어 준다).
      const { count } = await tx.project.updateMany({
        where: { id: project.id, archivedAt: { not: null } },
        data: { archivedAt: null },
      });
      if (count === 0) return;
      await this.activity.record(tx, {
        workspaceId: project.workspaceId,
        projectId: project.id,
        actorId: userId,
        action: 'project.unarchived',
        targetType: 'project',
        targetId: project.id,
        // 트랜잭션 전에 읽은 값이라 동시 요청에서는 실제 보관 시각과 조금 다를 수 있다 (화면 표시용)
        payload: { archivedAt: project.archivedAt?.toISOString() ?? null },
      });
    });
    return this.detail(access);
  }

  /**
   * 프로젝트 삭제 (소프트 삭제). 최소 권한 MANAGER (보관과 같은 권한). DELETE /projects/:pid → 204
   * deleted_at만 채우고 데이터는 남긴다 (결제·사용량·파일 기록은 보관 규칙대로 남아야 한다).
   * 삭제된 프로젝트는 requireProject·목록·공유 링크 열람(share-link.service ACTIVE_LINK)에서 모두 빠져 참여자·광고주에게 사라진 것처럼 보이고,
   * 무료 요금제 프로젝트 수(billing-account.ts)에서도 빠져 자리가 하나 비게 된다.
   * 진행 중인 시안 만들기는 따로 멈추지 않는다: 작업이 실행·재시도될 때 isProjectGone으로 보고 PROJECT_DELETED로 취소하며 예약을 돌려준다 (generation.service.ts).
   * 되살리기는 없다 (화면에서 "되돌릴 수 없어요"로 알린다). 활동 기록 project.deleted
   */
  async remove(userId: bigint, pid: string): Promise<void> {
    const { project } = await this.access.requireProject(userId, pid, 'MANAGE');
    await this.prisma.$transaction(async (tx) => {
      // 잠근 뒤 다시 보므로, 같은 순간 들어온 두 번째 삭제 요청은 404가 되고 기록도 한 번만 남는다
      await this.lockLiveProject(tx, project);
      await tx.project.update({ where: { id: project.id }, data: { deletedAt: new Date() } });
      await this.activity.record(tx, {
        workspaceId: project.workspaceId,
        projectId: project.id,
        actorId: userId,
        action: 'project.deleted',
        targetType: 'project',
        targetId: project.id,
        payload: { title: project.title },
      });
    });
  }

  /**
   * 워크스페이스 행(공유) → 프로젝트 행(FOR UPDATE) 순서로 잡고, 둘 다 삭제되지 않았는지 잠근 값으로 확인한다. 삭제됐으면 404.
   * 상태 변경·보관·보관 해제가 트랜잭션 맨 앞에서 부른다.
   * [왜 잠근 뒤 다시 보나] requireProject는 트랜잭션 밖에서 읽은 값이라, 그 뒤 워크스페이스·프로젝트 삭제가 먼저 커밋됐을 수 있다.
   *   그대로 진행하면 삭제된 프로젝트의 상태·보관 값을 바꾸고 활동 기록까지 남긴다. update()와 같은 확인이다.
   *   잠금 순서는 "워크스페이스 행 → 프로젝트 행" 그대로라 다른 쓰기와 교착이 생기지 않는다 (access.service.ts lockWorkspaceShared [잠금 순서]).
   *   잠금 읽기라 트랜잭션의 스냅샷 시점을 앞당기지 않는다 (이어지는 첫 일반 조회는 그대로 최신 값을 본다).
   */
  private async lockLiveProject(
    tx: Prisma.TransactionClient,
    project: { id: bigint; workspaceId: bigint },
  ): Promise<void> {
    await this.access.lockLiveWorkspaceShared(tx, project.workspaceId, projectNotFound);
    const [row] = await tx.$queryRaw<{ deleted_at: Date | null }[]>`
      SELECT deleted_at FROM projects WHERE id = ${project.id} FOR UPDATE`;
    if (!row || row.deleted_at) throw projectNotFound();
  }

  // ---------- 참여자 (담당자·광고주) ----------

  /**
   * 참여자 목록: 담당자 먼저, 그다음 광고주 (C-7). 최소 권한 참여자
   * 광고주가 보면 담당자의 이메일은 null이다 (이름·역할만, project.model.ts toProjectMemberView)
   */
  async listMembers(userId: bigint, pid: string): Promise<ProjectMemberView[]> {
    const { project, workspaceRole } = await this.access.requireProject(userId, pid, 'VIEW');
    const members = await this.prisma.projectMember.findMany({
      where: { projectId: project.id },
      // 팀원 목록은 프로필 사진을 보여 준다 (사진은 기본으로 빼 둔다, prisma.service.ts omit). 배너는 쓰지 않는다
      include: { user: { omit: { avatar: false } } },
      orderBy: [{ role: 'asc' }, { createdAt: 'asc' }], // enum 순서: ASSIGNEE, CLIENT
    });
    // 워크스페이스 역할이 없는 참여자 = 광고주 (워크스페이스 멤버는 광고주가 될 수 없다)
    const viewerIsClient = workspaceRole === null;
    const ws = await this.assigneeWorkspaceInfo(
      project.workspaceId,
      members.filter((m) => m.role === 'ASSIGNEE').map((m) => m.userId),
    );
    return members.map((m) => toProjectMemberView(m, viewerIsClient, ws.get(m.userId)));
  }

  /**
   * 담당자들의 작업실 별명·팀 역할을 한 번에 읽는다 (참여자 화면의 '별명 (이름)'과 역할 표시).
   * 참여자 행마다 따로 읽지 않고 한 쿼리로: 담당자가 많아도 요청 하나에 쿼리 하나
   */
  private async assigneeWorkspaceInfo(workspaceId: bigint, userIds: bigint[]) {
    if (!userIds.length) return new Map<bigint, AssigneeWorkspaceInfo>();
    const rows = await this.prisma.workspaceMember.findMany({
      where: { workspaceId, userId: { in: userIds } },
      select: {
        userId: true,
        nickname: true,
        teamRoles: {
          select: { teamRole: { select: { publicId: true, name: true, color: true } } },
          orderBy: { teamRole: { position: 'asc' } },
        },
      },
    });
    return new Map<bigint, AssigneeWorkspaceInfo>(rows.map((r) => [r.userId, r]));
  }

  /**
   * 담당자 배정 (C-7). 최소 권한 MANAGER
   * 실패: 404 NOT_FOUND (워크스페이스 멤버 아님), 409 ALREADY_MEMBER, 409 PROJECT_ARCHIVED
   * 보관 중에는 새로 배정하지 않는다 (진행이 멈춘 건에 일을 맡기지 않게). 해제는 접근을 줄이는 동작이라 보관 중에도 된다.
   */
  async addAssignee(userId: bigint, pid: string, targetUserId: string): Promise<ProjectMemberView> {
    const access = await this.access.requireProject(userId, pid, 'MANAGE', { write: true });
    const { project } = access;
    const wsMember = await this.prisma.workspaceMember.findFirst({
      where: { workspaceId: project.workspaceId, user: { publicId: targetUserId } },
    });
    // 트랜잭션 밖 확인과 트랜잭션 안 재확인(탈퇴·내보내기)이 같은 404를 쓰므로 한 곳에서 만든다
    const notMember = () => new AppException('NOT_FOUND', '작업실 팀원을 찾을 수 없어요.');
    if (!wsMember) throw notMember();

    const alreadyMember = () =>
      new AppException('ALREADY_MEMBER', '이미 이 프로젝트에 참여하고 있어요.');
    const exists = await this.prisma.projectMember.findUnique({
      where: { projectId_userId: { projectId: project.id, userId: wsMember.userId } },
    });
    if (exists) throw alreadyMember();

    try {
      const member = await this.prisma.$transaction(async (tx) => {
        // [워크스페이스 행을 잠근 뒤 멤버십을 다시 확인하는 이유]
        //   위의 멤버 확인은 트랜잭션 밖에서 읽은 값이다. 같은 순간 그 사람이 워크스페이스에서 내보내지거나 나가면,
        //   그 트랜잭션(workspace.service.ts removeMember)이 담당자 배정 정리까지 마친 뒤 여기서 배정을 새로 만들 수 있다.
        //   그러면 워크스페이스 멤버가 아닌 사람의 담당자 배정이 남고, 나중에 다시 들어오면 배정한 적 없는 프로젝트에 바로 접근한다.
        //   내보내기·나가기는 워크스페이스 행을 FOR UPDATE로 잡으므로, 여기서 공유 잠금을 잡으면 둘의 순서가 정해진다.
        //   잠금 읽기 뒤 첫 일반 조회라 앞서 커밋된 내보내기까지 반영된 값을 본다.
        //   잠금 순서는 "워크스페이스 행 → 프로젝트 행"이다 (access.service.ts lockWorkspaceShared).
        // [프로젝트 행까지 잠가 보관·종료·삭제를 다시 확인하는 이유]
        //   위 requireProject의 보관 확인도 트랜잭션 밖에서 읽은 값이라, 그 직후 보관·종료·삭제가 커밋되면
        //   보관 중에는 배정하지 않는다는 규칙(409)을 지나 배정이 생긴다. lockWritableProject는 워크스페이스 행 공유 잠금을
        //   먼저 잡은 뒤 프로젝트 행을 잠가 다시 보므로, 위 워크스페이스 잠금 설명은 그대로 맞다 (브리프 저장과 같은 방식)
        await this.access.lockWritableProject(tx, project, access);
        // [대상 사용자의 탈퇴와도 순서를 정한다]
        //   탈퇴는 그 사람이 OWNER가 아닌 워크스페이스의 행은 잠그지 않아서, 위 잠금만으로는 탈퇴와 순서가 정해지지 않는다.
        //   대상의 사용자 행을 공유 잠금으로 읽어, 탈퇴가 먼저 끝났으면 멤버가 아닌 것으로 보고 404로 끝낸다.
        //   이쪽이 먼저면 탈퇴가 기다렸다가 이 배정까지 지운다. (access.service.ts lockActiveUserIds, 잠금 순서: 워크스페이스 행 → 사용자 행)
        const active = await this.access.lockActiveUserIds(tx, [wsMember.userId]);
        if (!active.has(wsMember.userId)) throw notMember();
        const stillMember = await tx.workspaceMember.findUnique({
          where: {
            workspaceId_userId: { workspaceId: project.workspaceId, userId: wsMember.userId },
          },
          select: { id: true },
        });
        if (!stillMember) throw notMember();
        const m = await tx.projectMember.create({
          data: { projectId: project.id, userId: wsMember.userId, role: 'ASSIGNEE' },
          include: { user: { omit: { avatar: false } } }, // 응답(toProjectMemberView)에 사진이 들어간다
        });
        await this.activity.record(tx, {
          workspaceId: project.workspaceId,
          projectId: project.id,
          actorId: userId,
          action: 'project.assignee_added',
          targetType: 'member',
          targetId: wsMember.userId,
          payload: { userId: targetUserId, name: m.user.name },
        });
        return m;
      });
      const ws = await this.assigneeWorkspaceInfo(project.workspaceId, [member.userId]);
      return toProjectMemberView(member, false, ws.get(member.userId));
    } catch (e) {
      // 위의 "이미 참여자인지" 조회만으로는 같은 순간 들어온 요청(버튼 두 번 클릭, 같은 사람의 광고주 초대 수락)을
      // 막을 수 없다. 둘 다 조회 시점엔 "없음"을 보고 create까지 오기 때문이다.
      // 그 경우 DB unique 제약(project_members의 projectId+userId)이 두 번째 create를 막고 P2002를 던지는데,
      // 이것은 서버 오류가 아니라 "이미 참여자"인 상황이므로 409로 바꿔 응답한다. (트랜잭션은 이미 롤백됨)
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
        throw alreadyMember();
      }
      throw e;
    }
  }

  /**
   * 담당자 해제 (C-7). 최소 권한 MANAGER. 실패: 404 NOT_FOUND
   * 해제된 사람이 워크스페이스 MEMBER면, 그 사람이 이 프로젝트에 보낸 대기 중 광고주 초대도 함께 취소된다.
   */
  async removeAssignee(userId: bigint, pid: string, targetUserId: string): Promise<void> {
    const { project } = await this.access.requireProject(userId, pid, 'MANAGE');
    await this.removeProjectMember(userId, project, targetUserId, 'ASSIGNEE');
  }

  /** 광고주 제외. 최소 권한 MANAGER·담당자. 실패: 404 NOT_FOUND */
  async removeClient(userId: bigint, pid: string, targetUserId: string): Promise<void> {
    const { project } = await this.access.requireProject(userId, pid, 'EDIT');
    await this.removeProjectMember(userId, project, targetUserId, 'CLIENT');
  }

  /**
   * POST /projects/:pid/clients/me/leave — 광고주가 스스로 프로젝트에서 나간다.
   * 광고주 제외(removeClient)와 같은 길(removeProjectMember)을 타서 잠금 순서·지난 알림 정리가 같다.
   * 다른 점: 행동한 사람이 본인이고, 기록은 'project.client_left'로 남겨 팀(MANAGER 이상·담당자)에게
   * "광고주가 프로젝트에서 나갔어요" 알림이 간다 (client_removed는 팀이 뺀 것이라 문장이 맞지 않다).
   * 이 사람이 만든 공유 링크도 거둔다: 접근을 잃은 사람이 만든 링크가 계속 열려 있으면 안 된다.
   * 팀원(담당자·작업실 멤버)은 이 길로 나갈 수 없다(403) — 팀은 작업실 나가기·담당 해제를 쓴다.
   */
  async leaveAsClient(userId: bigint, pid: string): Promise<void> {
    const access = await this.access.requireProject(userId, pid, 'VIEW');
    if (access.projectRole !== 'CLIENT' || access.workspaceRole !== null) {
      throw new AppException('FORBIDDEN', '광고주로 참여한 프로젝트만 이렇게 나갈 수 있어요.');
    }
    const me = await this.prisma.user.findUniqueOrThrow({
      where: { id: userId },
      select: { publicId: true },
    });
    await this.removeProjectMember(
      userId,
      access.project,
      me.publicId,
      'CLIENT',
      'project.client_left',
    );
    await this.prisma.shareLink.updateMany({
      where: { projectId: access.project.id, createdById: userId, revokedAt: null },
      data: { revokedAt: new Date(), revokedReason: 'CREATOR_LEFT' },
    });
  }

  /** 내가 광고주로 참여한 프로젝트 (보관된 것 포함, 최근 참여 순) */
  /**
   * GET /me/home (#13): 홈 첫 화면에 필요한 프로젝트를 한 번에.
   *   teams: 내가 속한 작업실마다 보관 안 된 팀 프로젝트 (마감 가까운 순). 볼 수 있는 범위는 작업실 목록(list)과 같다
   *     (MANAGER 이상은 전부, MEMBER는 내가 담당자인 것만)
   *   clients: 광고주로 참여한 프로젝트 (GET /me/client-projects와 같은 내용)
   * [왜 합쳤나] 홈은 작업실마다 목록을 따로(최대 10쪽씩) 받고 광고주 목록을 또 받아, 작업실이 늘수록 요청이 늘었다.
   *   여기서는 한 요청 안에서 작업실마다 프로젝트 쿼리 한 번(작업실별 상한 보장) + 광고주 목록 한 번이다.
   * cut: 한 작업실이 HOME_CAP을 넘으면 true (홈은 요약이라 그 뒤는 프로젝트 목록 화면에서 본다)
   */
  async home(userId: bigint): Promise<{
    teams: { workspaceId: string; projects: ProjectSummary[]; cut: boolean }[];
    clients: ClientProjectView[];
  }> {
    const memberships = await this.prisma.workspaceMember.findMany({
      where: { userId, workspace: { deletedAt: null } },
      select: { workspaceId: true, role: true, workspace: { select: { publicId: true } } },
      orderBy: { createdAt: 'asc' },
    });
    // 작업실마다 따로 HOME_CAP + 1개씩 읽는다 (넘치는지 알려고 하나 더).
    // 예전에는 "작업실 수 × HOME_CAP + 1"개를 한 쿼리로 읽고 나눴는데, 마감 순으로 앞서는 프로젝트가 많은 작업실 하나가
    // 그 상한을 다 차지하면 다른 작업실은 프로젝트가 있어도 빈 목록·cut=false로 나왔다.
    // 작업실 수만큼 쿼리가 늘지만 각각 (workspace_id, …) 범위만 읽고 개수가 정해져 있어, 전체를 읽고 자르는 것보다 안전하다
    const [lists, clients] = await Promise.all([
      Promise.all(
        memberships.map((m) =>
          this.prisma.project.findMany({
            where: {
              workspaceId: m.workspaceId,
              deletedAt: null,
              archivedAt: null,
              ...(!hasRole(m.role, 'MANAGER') && {
                members: { some: { userId, role: 'ASSIGNEE' as const } },
              }),
            },
            include: WITH_ASSIGNEES,
            orderBy: toOrderBy('dueDate'),
            take: HOME_CAP + 1,
          }),
        ),
      ),
      this.listClientProjects(userId),
    ]);
    return {
      teams: memberships.map((m, i) => ({
        workspaceId: m.workspace.publicId,
        projects: lists[i].slice(0, HOME_CAP).map(toProjectSummary),
        cut: lists[i].length > HOME_CAP,
      })),
      clients,
    };
  }

  async listClientProjects(userId: bigint): Promise<ClientProjectView[]> {
    const memberships = await this.prisma.projectMember.findMany({
      where: {
        userId,
        role: 'CLIENT',
        project: { deletedAt: null, workspace: { deletedAt: null } },
      },
      // 워크스페이스는 이름만 응답에 담으므로 아이콘(BLOB) 등 나머지 열은 읽지 않는다
      include: { project: { include: { workspace: { select: { name: true } } } } },
      orderBy: { createdAt: 'desc' },
    });
    return memberships.map(({ project: p, createdAt }) => ({
      id: p.publicId,
      title: p.title,
      clientName: p.clientName,
      status: p.status,
      dueDate: toDateString(p.dueDate),
      // 광고주 목록이라 워크스페이스는 이름만 준다 (id를 주지 않는 이유: project.model.ts ProjectWorkspaceRef)
      workspace: { name: p.workspace.name },
      archivedAt: p.archivedAt?.toISOString() ?? null, // 목록 요약(ProjectSummary)과 같은 모양
      joinedAt: createdAt.toISOString(),
    }));
  }

  // ---------- 시스템 자동 전이 (2차) ----------

  /**
   * 시안·승인 진행에 맞춰 프로젝트 상태를 자동으로 바꾼다. (기능 명세 C-4: 자동 전이는 2차)
   *   첫 시안 생성 요청 → DRAFTING / 검토 요청 → REVIEW / 수정 요청 → DRAFTING / 승인 → APPROVED
   *
   * 지금 상태가 from 목록에 있을 때만 바꾸고, 아니면 아무것도 하지 않는다.
   * 예) 이미 촬영 중(PRODUCTION)인 프로젝트에서 시안을 더 만들어도 상태를 되돌리지 않는다.
   * 사람이 바꾸는 전이 규칙(project-status.ts)과 별개라서, DRAFT → DRAFTING 처럼 단계를 건너뛸 수 있다.
   * 트랜잭션(db) 안에서 호출해, 시안 쪽 변경과 함께 성공하거나 함께 실패하게 한다.
   */
  async systemTransition(
    db: Db,
    project: { id: bigint; workspaceId: bigint },
    from: ProjectStatus[],
    to: ProjectStatus,
    actorId: bigint,
    reason: string, // 활동 기록에 남길 이유 (예: 'draft.review_requested')
  ): Promise<void> {
    // 아래 조건부 update가 프로젝트 행을 잠그기 전에 워크스페이스 행부터 잡는다 (access.service.ts lockWorkspaceShared [잠금 순서]).
    // 이어지는 활동 기록이 어차피 워크스페이스 행에 공유 잠금을 걸므로, 그 잠금을 프로젝트 행보다 앞으로 옮기는 것이다.
    // 호출한 쪽이 이미 워크스페이스 행을 잡았으면(사용량 예약의 FOR UPDATE, lockWritableProject) 같은 트랜잭션이라 기다리지 않는다
    await this.access.lockWorkspaceShared(db, project.workspaceId);
    // [지금 상태를 잠금 읽기로 읽는 이유]
    //   이 함수를 부르는 쪽 중 검토 요청·수정 요청·승인(draft-review.service.ts)과 납품·납품 수정 요청(delivery.service.ts)은
    //   프로젝트 행을 미리 잠그지 않는다. 그래서 일반 조회로 상태를 읽으면 트랜잭션의 스냅샷 값(앞선 조회 시점의 값)을 보게 되고,
    //   그 뒤 다른 트랜잭션이 상태를 from 목록 안의 다른 값으로 바꿔 커밋하면 "읽은 값을 조건으로 한 UPDATE"가 0건으로 끝나
    //   자동 전이가 아무 기록 없이 빠진다.
    //   예) REVIEW인 프로젝트에서 묶음 A 수정 요청(REVIEW → DRAFTING)과 묶음 B 승인(DRAFTING·REVIEW → APPROVED)이 동시에 오면,
    //       승인이 REVIEW를 읽은 직후 수정 요청이 커밋되어 승인 쪽 전이가 빠지고, 묶음 B는 승인됐는데 프로젝트는 DRAFTING에 남는다.
    //   FOR UPDATE로 읽으면 앞선 변경이 끝날 때까지 기다린 뒤 가장 최근에 커밋된 값을 보고, 이 트랜잭션이 끝날 때까지
    //   다른 변경이 끼어들지 못한다. 그래서 두 요청을 차례로 처리한 것과 같은 결과가 된다 (위 예는 어느 순서든 APPROVED).
    //   잠금 순서는 "워크스페이스 행 → 프로젝트 행" 그대로다. 호출한 쪽이 이미 이 행을 잠갔으면(lockWritableProject)
    //   같은 트랜잭션이라 기다리지 않는다.
    const [current] = await db.$queryRaw<{ status: ProjectStatus }[]>`
      SELECT status FROM projects WHERE id = ${project.id} FOR UPDATE`;
    if (!current || !from.includes(current.status)) return;
    // 트랜잭션 안이면 위 잠금 덕분에 상태는 그대로다. 트랜잭션 밖(PrismaService)에서 부르면 잠금이 문장 끝에 바로 풀리므로,
    // where의 status는 그 경우를 위한 안전장치로 둔다
    const { count } = await db.project.updateMany({
      where: { id: project.id, status: current.status },
      data: { status: to },
    });
    if (count === 0) return;
    await this.activity.record(db, {
      workspaceId: project.workspaceId,
      projectId: project.id,
      actorId,
      action: 'project.status_changed',
      targetType: 'project',
      targetId: project.id,
      payload: { before: { status: current.status }, after: { status: to }, auto: true, reason },
    });
  }

  // ---------- 내부 함수 ----------

  /** 상세 응답을 만든다. 담당자·작성자 정보를 다시 읽어온다 */
  private async detail(access: ProjectAccess): Promise<ProjectDetail> {
    const p = await this.prisma.project.findUniqueOrThrow({
      where: { id: access.project.id },
      // 워크스페이스 아이콘·작성자 사진(BLOB)은 응답에 쓰지 않으므로 필요한 열만 읽는다
      include: {
        ...WITH_ASSIGNEES,
        workspace: { select: { publicId: true, name: true } },
        createdBy: { select: PERSON_SELECT },
      },
    });
    // nextStatuses에서 납품 수정 요청을 건너뛰는 상태(DELIVERED·CLOSED)를 빼야 하는지 (changeStatus의 같은 확인과 같은 기준).
    // 그 상태가 다음 상태로 나올 수 있는 단계(PRODUCTION·DELIVERED)이고 상태를 바꿀 수 있는 사람일 때만 회차를 읽는다
    const revisionPending =
      access.canEdit && (p.status === 'PRODUCTION' || p.status === 'DELIVERED')
        ? (
            await this.prisma.delivery.findFirst({
              where: latestRoundWhere(p.id),
              orderBy: { round: 'desc' },
              select: { status: true },
            })
          )?.status === 'REVISION_REQUESTED'
        : false;
    return toProjectDetail(
      p,
      {
        workspaceRole: access.workspaceRole,
        projectRole: access.projectRole,
        canEdit: access.canEdit,
        canManage: access.canManage,
      },
      revisionPending,
    );
  }

  private async removeProjectMember(
    actorId: bigint,
    project: ProjectAccess['project'],
    targetUserId: string,
    role: 'ASSIGNEE' | 'CLIENT',
    // 광고주 스스로 나가기(leaveAsClient)는 'project.client_left'로 남긴다. 그 밖에는 역할로 정해진 기록
    action?: 'project.client_left',
  ): Promise<void> {
    const member = await this.prisma.projectMember.findFirst({
      where: { projectId: project.id, role, user: { publicId: targetUserId } },
      include: { user: true },
    });
    const notFound = () =>
      new AppException(
        'NOT_FOUND',
        role === 'ASSIGNEE' ? '담당자를 찾을 수 없어요.' : '광고주를 찾을 수 없어요.',
      );
    if (!member) throw notFound();
    await this.prisma.$transaction(async (tx) => {
      // [멤버 행을 지우기 전에 워크스페이스 행부터 잡는 이유] 담당자 해제·광고주 제외 모두 (access.service.ts lockWorkspaceShared [잠금 순서])
      //   - 공통: 아래 활동 기록 INSERT의 외래 키 확인이 워크스페이스 행에 공유 잠금을 건다. 멤버 행을 먼저 지우고(배타 잠금)
      //     그다음 워크스페이스 행을 기다리면 "멤버 행 → 워크스페이스 행" 순서가 된다. 회원 탈퇴(user.service.ts withdrawInTx)는
      //     워크스페이스 행을 FOR UPDATE로 잡은 뒤 그 사람의 프로젝트 멤버 행을 지우므로("워크스페이스 행 → 멤버 행"),
      //     같은 사람을 광고주에서 제외하는 요청과 탈퇴가 동시에 오면 서로를 기다려 DB가 한쪽을 교착으로 취소한다(500).
      //     워크스페이스 행을 먼저 잡아 탈퇴와 순서를 맞춘다.
      //   - 담당자 해제: 아래에서 그 사람이 보낸 광고주 초대를 정리할 수 있다. 초대를 바꾸는 다른 경로와 같이
      //     "워크스페이스 행 → 초대 행" 순서를 지킨다 (invitation.service.ts 상단 [잠금 순서]).
      //     역할 변경(FOR UPDATE)과도 순서가 정해져 아래에서 읽는 워크스페이스 역할이 이 트랜잭션 동안 바뀌지 않는다.
      //   공유 잠금이라 다른 해제·제외·초대 수락과는 서로 기다리지 않는다.
      await this.access.lockWorkspaceShared(tx, project.workspaceId);
      // 위의 조회는 트랜잭션 밖에서 읽은 값이라, 같은 순간 들어온 다른 해제 요청(또는 워크스페이스 탈퇴)이
      // 이 행을 먼저 지웠을 수 있다. delete()는 대상이 없으면 예외(P2025 → 500)를 던지므로
      // deleteMany의 count로 확인해 404로 응답한다. 실제로 지운 요청만 활동을 기록한다.
      const { count } = await tx.projectMember.deleteMany({ where: { id: member.id } });
      if (count === 0) throw notFound();
      // 이 프로젝트에 더 접근할 수 없는 사람의 지난 알림을 지운다 (작업실 나가기 removeForWorkspace와 같은 이유: 접근 없는 프로젝트의 제목이 알림 목록에 계속 보이지 않게).
      // 아래 activity.record보다 먼저 지워야 담당 해제 시 본인에게 보내는 'project.assignee_removed' 알림이 남는다 (notification-audience.ts TARGET_NOTIFY_ACTIONS).
      // MANAGER 이상 담당자는 해제 뒤에도 프로젝트를 보므로 알림을 남긴다 (워크스페이스 행이 없으면 접근 없음, revokeClientInvitesOfUnassigned와 같은 판단).
      const ws =
        role === 'ASSIGNEE'
          ? await tx.workspaceMember.findUnique({
              where: {
                workspaceId_userId: { workspaceId: project.workspaceId, userId: member.userId },
              },
              select: { role: true },
            })
          : null;
      if (!(ws && hasRole(ws.role, 'MANAGER')))
        await tx.notification.deleteMany({
          where: { userId: member.userId, projectId: project.id },
        });
      await this.activity.record(tx, {
        workspaceId: project.workspaceId,
        projectId: project.id,
        actorId,
        action:
          action ?? (role === 'ASSIGNEE' ? 'project.assignee_removed' : 'project.client_removed'),
        targetType: 'member',
        targetId: member.userId,
        payload: { userId: targetUserId, name: member.user.name },
      });
      if (role === 'ASSIGNEE')
        await this.revokeClientInvitesOfUnassigned(tx, project, member.userId, actorId);
    });
  }

  /**
   * 담당자에서 해제된 사람이 이 프로젝트에 보낸 대기 중 광고주 초대를 정리한다.
   * 광고주 초대 권한은 "워크스페이스 MANAGER 이상 또는 담당자"(access.service.ts의 EDIT)라서,
   * 해제된 사람이 MANAGER 이상이면 계속 초대할 수 있으므로 그대로 두고 MEMBER(또는 이미 멤버가 아님)일 때만 정리한다.
   */
  private async revokeClientInvitesOfUnassigned(
    tx: Db,
    project: ProjectAccess['project'],
    inviterId: bigint,
    actorId: bigint,
  ): Promise<void> {
    const ws = await tx.workspaceMember.findUnique({
      where: { workspaceId_userId: { workspaceId: project.workspaceId, userId: inviterId } },
      select: { role: true },
    });
    if (ws && hasRole(ws.role, 'MANAGER')) return;
    await this.invitationCleanup.revokeSentBy(tx, {
      inviterId,
      actorId,
      reason: 'inviter_unassigned',
      scope: { projectId: project.id, type: 'PROJECT_CLIENT' },
    });
  }
}
