// 워크스페이스(제작자 팀)와 멤버 관리 로직. (기능 명세 B-1, B-2, B-5)
// 초대(B-3, B-4)는 domains/invitations/invitation.service.ts가 담당한다.
//
// [권한 요약] (Scenarie_Plan/02_feature_spec.md)
//   OWNER   : 워크스페이스 수정·삭제, 멤버 역할 변경, 모든 멤버 제거
//   MANAGER : 멤버 초대, MEMBER 제거
//   MEMBER  : 조회, 본인 탈퇴(나가기)
//   권한 확인은 모두 access.service.ts의 requireWorkspaceRole()로 한다.
//
// [OWNER는 항상 1명 이상]
//   마지막 OWNER를 강등·제거하면 워크스페이스를 관리할 사람이 없어진다. → 409 LAST_OWNER
//   이때 "OWNER"는 실제로 활동할 수 있는 계정(ACTIVE, 탈퇴하지 않음)만 센다. 정지된 계정은 로그인할 수 없어
//   OWNER 행이 남아 있어도 관리할 수 없기 때문이다 (assertNotLastOwner). 같은 이유로 정지·탈퇴한 멤버에게는
//   OWNER를 넘길 수 없다 (transferOwnership의 assertCanReceiveOwnership).
//
// [초대 권한을 잃으면 보낸 초대도 정리]
//   내보내기·나가기·MEMBER로 강등(OWNER 넘기기 포함)되면, 그 사람이 보낸 대기 중 초대를 같은 트랜잭션에서
//   REVOKED로 바꾼다. (domains/invitations/invitation-cleanup.service.ts)
//
// [워크스페이스를 떠나면 담당 배정도 풀고 프로젝트마다 기록]
//   내보내기·나가기·OWNER 넘기고 나가기는 이 워크스페이스 프로젝트의 담당자 배정을 함께 풀고, 풀린 프로젝트마다
//   project.assignee_removed(payload.reason: member_removed | member_left)를 남긴다. (unassignFromWorkspaceProjects)
//
// [멤버 활동 기록에는 대상의 이름도 남긴다]
//   member.role_changed·member.removed·member.left·workspace.ownership_transferred의 payload에 { userId, name }을 넣는다 (personOf).
//   공개 ID만 남기면 화면은 지금 멤버 목록에서 이름을 찾아야 하는데, 내보내지거나 나간 사람은 목록에 없어 "알 수 없는 사용자"로 보인다.
//   이름은 기록하는 시점의 이름이다 (나중에 이름을 바꾸거나 탈퇴해도 그때 누구였는지 남도록. project.assignee_removed와 같은 방식)
import { makeIcon } from './workspace-icon';
import { Injectable } from '@nestjs/common';
import { WorkspaceRole } from '../../generated/prisma/client';
import { AuthUser } from '../../core/common/types/auth-user';
import { newPublicId } from '../../core/common/utils/crypto';
import { AppException } from '../../core/errors';
import { Db, PrismaService } from '../../core/infra/prisma/prisma.service';
import {
  BanView,
  toBanView,
  MEMBER_INCLUDE,
  MemberView,
  toMemberView,
  toWorkspaceView,
  TransferOwnershipResult,
  WorkspaceView,
} from './workspace.model';
import { CreateWorkspaceDto, TransferOwnershipDto, UpdateWorkspaceDto } from './workspace.schema';
import { AccessService, hasRole, Membership } from './access.service';
import { ActivityLogService } from '../activities/activity-log.service';
import { InvitationCleanupService } from '../invitations/invitation-cleanup.service';
import { demotedToMemberScope } from '../invitations/invitation-rules';
import { NotificationService } from '../notifications/notification.service';
import { ConfigService } from '@nestjs/config';
import { Env } from '../../core/config/env.validation';
import { assertWorkspaceAllowed } from '../plans/billing-account';
import { toPersonRef } from '../projects/project.model';
import {
  readPreferences,
  WORKSPACE_NOTIFY_MAX,
  WorkspaceNotifyLevel,
  workspaceNotifyLevel,
} from '../users/preferences';
import { TrashInfo, trashCutoff, trashDaysLeft } from '../trash/trash';

/** 휴지통의 작업실 (GET /me/trash/workspaces) */
export type TrashedWorkspaceView = WorkspaceView & TrashInfo;

/**
 * 워크스페이스 행을 FOR UPDATE로 잠그고, 그 사이 삭제(소프트 삭제)되지 않았는지 확인한다. 삭제됐으면 404 NOT_FOUND.
 * 멤버·워크스페이스를 바꾸는 트랜잭션(lockMember·update·remove)과 팀 역할 쓰기(team-role.service.ts)가 맨 앞에서 부른다.
 *
 * [잠근 뒤 deleted_at을 다시 보는 이유]
 *   권한 확인(requireWorkspaceRole)은 트랜잭션 밖에서 읽은 값이라, 그 직후 다른 OWNER의 삭제가 커밋될 수 있다.
 *   삭제는 멤버 행을 지우지 않으므로 멤버 행만 다시 읽으면(assertMyRole) 삭제를 알아채지 못하고,
 *   이미 사라진 워크스페이스의 역할 변경·내보내기·OWNER 넘기기·이름 변경이 200/204로 성공하며 활동 기록까지 남는다.
 *   잠금 읽기는 가장 최근에 커밋된 값을 보므로, 삭제가 먼저 끝났으면 여기서 404로 멈춘다.
 *   잠금 읽기라 트랜잭션의 스냅샷 시점을 앞당기지 않는다 (이어지는 첫 일반 조회가 최신 값을 본다).
 */
export async function lockLiveWorkspace(tx: Db, workspaceId: bigint): Promise<void> {
  const [ws] = await tx.$queryRaw<{ deleted_at: Date | null }[]>`
    SELECT deleted_at FROM workspaces WHERE id = ${workspaceId} FOR UPDATE`;
  if (!ws || ws.deleted_at) throw new AppException('NOT_FOUND', '작업실을 찾을 수 없어요.');
}

@Injectable()
export class WorkspaceService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: AccessService,
    private readonly activity: ActivityLogService,
    private readonly invitationCleanup: InvitationCleanupService,
    private readonly notifications: NotificationService,
    private readonly config: ConfigService<Env, true>,
  ) {}

  /** 판별 만들기 한도를 검사할지 (.env PLAN_CREATE_LIMITS, e2e는 끈다). 한도 값은 관리자 '요금제'에서 판마다 정한다 */
  private planLimits(): boolean {
    return this.config.get('PLAN_CREATE_LIMITS', { infer: true }) === 'on';
  }

  // ---------- 워크스페이스 ----------

  /**
   * 워크스페이스 생성 (B-1). 만든 사람이 OWNER가 된다
   * 실패: 401 UNAUTHORIZED (그 사이 탈퇴한 계정)
   */
  async create(userId: bigint, dto: CreateWorkspaceDto): Promise<WorkspaceView> {
    // 워크스페이스와 OWNER 멤버십은 반드시 함께 생겨야 한다 (OWNER 없는 워크스페이스 방지)
    const workspace = await this.prisma.$transaction(async (tx) => {
      // [만드는 사람의 사용자 행을 배타 잠금(FOR UPDATE)으로 확인하는 이유]
      //   로그인 확인(JwtAuthGuard)은 이 트랜잭션 전에 끝난다. 같은 계정의 탈퇴가 그 사이 커밋되면, 확인 없이 만든
      //   워크스페이스는 탈퇴한 사용자 한 명만 OWNER로 남아 아무도 관리할 수 없게 된다.
      //   탈퇴는 사용자 행을 FOR UPDATE로 잡고 진행하므로(user.service.ts withdrawInTx), 이 행을 잠그고 읽으면 순서가 정해진다:
      //   탈퇴가 먼저면 끝난 뒤 deleted_at을 보고 아무것도 만들지 않고, 이쪽이 먼저면 탈퇴가 방금 만든 멤버십까지 보고 판단한다.
      //   공유 잠금이 아닌 이유: 아래 가입 크레딧이 같은 사용자 행을 UPDATE하므로, 같은 계정의 동시 생성 둘이 공유→배타로 올리다 교착된다(500, access.service.ts assertActiveUser 주석).
      //   이 잠금 덕에 같은 계정의 동시 생성은 차례로 무료 한도(작업실 1개)를 센다
      await this.access.assertActiveUser(tx, userId, { forUpdate: true });
      await assertWorkspaceAllowed(tx, userId, this.planLimits());
      const ws = await tx.workspace.create({
        data: {
          publicId: newPublicId(),
          name: dto.name,
          businessType: dto.businessType,
          createdById: userId,
          // 관계 테이블 행을 같이 만드는 Prisma 문법 (workspace_members INSERT)
          members: { create: { userId, role: 'OWNER' } },
        },
      });
      await this.activity.record(tx, {
        workspaceId: ws.id,
        actorId: userId,
        action: 'workspace.created',
        targetType: 'workspace',
        targetId: ws.id,
        payload: { name: ws.name, businessType: ws.businessType },
      });
      return ws;
    });
    // 방금 만든 작업실은 아이콘이 없다 (icon은 기본으로 읽지 않으므로 null을 직접 넣는다, workspace-icon.ts 사진 칸 검사)
    return toWorkspaceView({ ...workspace, icon: null }, 'OWNER', 1);
  }

  /** 내가 속한 워크스페이스 목록 (B-2). 먼저 가입한 순 */
  async listMine(userId: bigint): Promise<WorkspaceView[]> {
    const memberships = await this.prisma.workspaceMember.findMany({
      where: { userId, workspace: { deletedAt: null } },
      // _count: 멤버 행을 다 가져오지 않고 개수만 센다
      // 아이콘은 기본으로 빼 두었다(prisma.service.ts omit). 목록은 아이콘을 내보내므로 다시 읽는다
      include: {
        workspace: { omit: { icon: false }, include: { _count: { select: { members: true } } } },
      },
      orderBy: { createdAt: 'asc' },
    });
    return memberships.map((m) => toWorkspaceView(m.workspace, m.role, m.workspace._count.members));
  }

  /** 워크스페이스 상세 (B-2). 최소 권한 MEMBER */
  async get(userId: bigint, wid: string): Promise<WorkspaceView> {
    const me = await this.access.requireWorkspaceRole(userId, wid, 'MEMBER');
    return this.view(me);
  }

  /**
   * 작업실 아이콘 바꾸기(icon) 또는 지우기(null). 최소 권한 MANAGER
   * 화면에만 쓰는 꾸밈이라 활동 기록은 남기지 않고, 행 잠금 없이 삭제되지 않은 작업실에만 쓴다 (그 사이 삭제됐으면 404)
   */
  async setIcon(
    userId: bigint,
    wid: string,
    file: Express.Multer.File | undefined | null,
  ): Promise<WorkspaceView> {
    const me = await this.access.requireWorkspaceRole(userId, wid, 'MANAGER');
    // 권한을 확인한 뒤에야 그림을 푼다: 아무나 큰 그림을 보내 서버가 그림을 풀게 하지 못하게
    const icon = file === null ? null : await makeIcon(file);
    const { count } = await this.prisma.workspace.updateMany({
      where: { id: me.workspaceId, deletedAt: null },
      data: { icon },
    });
    if (count === 0) throw this.workspaceNotFound();
    // 방금 확인한 멤버십에 새 아이콘만 바꿔 끼운다 (권한·작업실을 다시 읽지 않는다)
    return this.view({ ...me, workspace: { ...me.workspace, icon } });
  }

  /**
   * 워크스페이스 수정 (B-2). 최소 권한 OWNER. 바뀐 필드만 활동 기록에 남긴다
   *
   * [바뀐 것이 없으면 기록하지 않는 이유]
   *   프론트는 폼 전체를 다시 보내는 경우가 많아, 빈 요청({})이나 지금과 같은 값을 보내는 요청이 흔하다.
   *   그때마다 workspace.updated가 쌓이면 워크스페이스 활동 기록(감사 기록)에 before와 after가 같은 "수정"이 남는다.
   *   그래서 지금 값과 비교해 실제로 바뀐 필드가 없으면 DB를 바꾸지 않고 현재 상태를 그대로 돌려주며,
   *   바뀐 필드가 있으면 그 필드만 before·after에 넣는다. 프로젝트 수정(project.service.ts update)과 같은 방식이다.
   *
   * 실패: 404 NOT_FOUND (그 사이 삭제됨·내가 멤버가 아니게 됨), 403 FORBIDDEN (그 사이 내가 OWNER가 아니게 됨)
   *
   * [워크스페이스 행을 잠근 뒤 삭제 여부·내 역할·지금 값을 다시 읽는 이유]  (remove와 같은 방식)
   *   위의 OWNER 확인과 이전 값은 트랜잭션 밖에서 읽은 값이다. 그 직후 다른 OWNER가 워크스페이스를 삭제했거나,
   *   나를 강등·내보냈거나, 먼저 이름을 바꿨을 수 있다. 확인 없이 바꾸면 삭제된 워크스페이스의 이름이 바뀌고(200),
   *   OWNER가 아닌 사람의 변경이 반영되며, 활동 기록의 before도 실제 직전 값과 달라진다.
   *   삭제·역할 변경·내보내기는 모두 같은 워크스페이스 행을 FOR UPDATE로 잡으므로, 잠근 뒤 읽으면 그 결과가 반영된 값을 본다.
   */
  async update(userId: bigint, wid: string, dto: UpdateWorkspaceDto): Promise<WorkspaceView> {
    const me = await this.access.requireWorkspaceRole(userId, wid, 'OWNER');
    /** 지금 값과 비교해 바뀌는 필드만 고른다 */
    const diff = (current: Pick<Membership['workspace'], 'name' | 'businessType'>) => {
      const before = { name: current.name, businessType: current.businessType };
      const after = {
        name: dto.name ?? before.name,
        businessType: dto.businessType ?? before.businessType,
      };
      const changed = (Object.keys(before) as (keyof typeof before)[]).filter(
        (k) => before[k] !== after[k],
      );
      return { before, after, changed };
    };
    // 잠그기 전에 한 번 비교해 두면, 바뀌는 것이 없는 흔한 요청(폼 전체 재전송)은 잠금 없이 바로 끝난다
    if (diff(me.workspace).changed.length === 0) return this.view(me);

    const updated = await this.prisma.$transaction(async (tx) => {
      await lockLiveWorkspace(tx, me.workspaceId);
      // 잠금 뒤 첫 일반 조회라, 앞서 커밋된 역할 변경·내보내기가 반영된 내 역할을 본다
      await this.assertMyRole(tx, me.id, 'OWNER');
      const current = await tx.workspace.findUniqueOrThrow({ where: { id: me.workspaceId } });
      const { before, after, changed } = diff(current);
      if (changed.length === 0) return current; // 그 사이 같은 값으로 바뀜 → 기록하지 않는다

      const ws = await tx.workspace.update({
        where: { id: me.workspaceId },
        data: { name: dto.name, businessType: dto.businessType },
      });
      await this.activity.record(tx, {
        workspaceId: ws.id,
        actorId: userId,
        action: 'workspace.updated',
        targetType: 'workspace',
        targetId: ws.id,
        payload: {
          before: Object.fromEntries(changed.map((k) => [k, before[k]])),
          after: Object.fromEntries(changed.map((k) => [k, after[k]])),
        },
      });
      return ws;
    });
    return this.view({ ...me, workspace: updated });
  }

  /**
   * 워크스페이스 삭제 (소프트 삭제). 최소 권한 OWNER
   * deleted_at만 채우고 데이터는 남긴다. 삭제된 워크스페이스는 모든 조회·권한 확인에서 제외되므로
   * 멤버들에게는 사라진 것처럼 보인다. 아직 수락 안 된 초대는 취소한다.
   * 실패: 404 NOT_FOUND (그 사이 삭제됨·내가 멤버가 아니게 됨), 403 FORBIDDEN (그 사이 내가 OWNER가 아니게 됨)
   *
   * [워크스페이스 행을 먼저 잠그고 다시 확인하는 이유]
   *   위의 OWNER 확인은 트랜잭션 밖에서 읽은 값이다. 그 사이 다른 OWNER가 나를 강등했거나 내보냈으면 더 이상 삭제할 수 없고,
   *   같은 삭제 요청이 두 번 들어왔으면 두 번째는 처음 삭제한 시각을 덮어쓰고 삭제 기록을 한 번 더 남기게 된다.
   *   역할 변경·내보내기도 같은 워크스페이스 행을 FOR UPDATE로 잡으므로, 잠근 뒤 다시 읽으면 앞선 변경이 반영된 값을 본다.
   */
  async remove(userId: bigint, wid: string): Promise<void> {
    const me = await this.access.requireWorkspaceRole(userId, wid, 'OWNER');
    await this.prisma.$transaction(async (tx) => {
      await lockLiveWorkspace(tx, me.workspaceId);
      // 잠금 뒤 첫 일반 조회라, 앞서 커밋된 역할 변경·내보내기가 반영된 내 역할을 본다
      await this.assertMyRole(tx, me.id, 'OWNER');
      // deletedById: 휴지통 목록에 "누가 지웠는지"를 보여 준다 (30일 안에는 OWNER가 되살릴 수 있다, restore)
      await tx.workspace.update({
        where: { id: me.workspaceId },
        data: { deletedAt: new Date(), deletedById: userId },
      });
      await tx.invitation.updateMany({
        where: { workspaceId: me.workspaceId, status: 'PENDING' },
        data: { status: 'REVOKED' },
      });
      await this.activity.record(tx, {
        workspaceId: me.workspaceId,
        actorId: userId,
        action: 'workspace.deleted',
        targetType: 'workspace',
        targetId: me.workspaceId,
      });
    });
  }

  // ---------- 휴지통 (domains/trash/trash.ts) ----------

  /**
   * 내가 OWNER인 작업실 중 30일 안에 지운 것 (최근에 지운 순). GET /me/trash/workspaces
   * 다른 역할(MANAGER·MEMBER)에게는 보이지 않는다. 되살릴 수 있는 사람이 OWNER뿐이기 때문이다.
   */
  async listTrash(userId: bigint): Promise<TrashedWorkspaceView[]> {
    const now = new Date();
    const mine = await this.prisma.workspaceMember.findMany({
      where: { userId, role: 'OWNER', workspace: { deletedAt: { gte: trashCutoff(now) } } },
      include: {
        workspace: {
          omit: { icon: false }, // 휴지통 목록도 아이콘을 보여 준다 (기본으로는 빼 둔다, prisma.service.ts omit)
          include: {
            // 이름에 필요한 칸만 (사용자 행 전체를 읽으면 프로필 사진 바이트까지 따라온다)
            deletedBy: { select: { publicId: true, name: true, nickname: true } },
            _count: { select: { members: true } },
          },
        },
      },
    });
    return mine
      .map(({ workspace: w }) => ({
        ...toWorkspaceView(w, 'OWNER', w._count.members),
        deletedAt: w.deletedAt!.toISOString(),
        deletedBy: w.deletedBy ? toPersonRef(w.deletedBy) : null,
        daysLeft: trashDaysLeft(w.deletedAt!, now),
      }))
      .sort((a, b) => b.deletedAt.localeCompare(a.deletedAt));
  }

  /**
   * 지운 작업실 되살리기. [권한] OWNER (지울 수 있는 사람과 같다), 지운 지 30일 안
   * 지울 때 함께 정리된 것은 돌아오지 않는다: 취소된 대기 중 초대(REVOKED), 결제 전이라 취소된 주문(CANCELLED).
   * 다시 초대·견적 요청하면 된다. 멤버·프로젝트·파일·기록은 지울 때 건드리지 않았으므로 그대로 돌아온다.
   * 실패: 404 NOT_FOUND (멤버 아님·지우지 않음·30일 지남·이미 되살림), 403 FORBIDDEN (OWNER 아님)
   *
   * [작업실 행을 잠그고 다시 확인하는 이유]  remove와 같다. 두 번 누르기·다른 OWNER의 강등과 겹쳐도 한 번만 되살리고,
   *   잠근 뒤 읽은 최신 역할로 판단한다.
   */
  async restore(userId: bigint, wid: string): Promise<WorkspaceView> {
    const notInTrash = () => new AppException('NOT_FOUND', '휴지통에서 작업실을 찾을 수 없어요.');
    // requireWorkspaceRole은 지운 작업실을 찾지 않으므로 멤버 행을 직접 찾는다
    const me = await this.prisma.workspaceMember.findFirst({
      where: { userId, workspace: { publicId: wid, deletedAt: { gte: trashCutoff() } } },
    });
    if (!me) throw notInTrash();
    if (!hasRole(me.role, 'OWNER')) {
      throw new AppException('FORBIDDEN', '작업실 대표만 되살릴 수 있어요.');
    }
    const workspace = await this.prisma.$transaction(async (tx) => {
      const [ws] = await tx.$queryRaw<{ deleted_at: Date | null }[]>`
        SELECT deleted_at FROM workspaces WHERE id = ${me.workspaceId} FOR UPDATE`;
      if (!ws?.deleted_at || ws.deleted_at < trashCutoff()) throw notInTrash();
      await this.assertMyRole(tx, me.id, 'OWNER');
      // 되살리면 대표인 작업실이 하나 늘어난다: 판별 '작업실 수' 한도를 만들기와 같이 본다.
      // 내 사용자 행을 배타 잠금으로 잡고 센다: 잠그지 않으면 되살리기 둘(또는 되살리기+만들기)이 동시에 '0개'로 세어 한도를 넘겼다.
      // 잠금 순서는 넘기기와 같은 '작업실 행 → 사용자 행'이고, 만들기는 사용자 행만 잡으므로 엇갈리지 않는다
      await this.access.assertActiveUser(tx, userId, { forUpdate: true });
      await assertWorkspaceAllowed(tx, userId, this.planLimits());
      const restored = await tx.workspace.update({
        where: { id: me.workspaceId },
        data: { deletedAt: null, deletedById: null },
      });
      await this.activity.record(tx, {
        workspaceId: me.workspaceId,
        actorId: userId,
        action: 'workspace.restored',
        targetType: 'workspace',
        targetId: me.workspaceId,
      });
      return restored;
    });
    return this.view({ ...me, role: 'OWNER', workspace });
  }

  // ---------- 멤버 ----------

  /** 멤버 목록. 최소 권한 MEMBER. 역할 높은 순 → 가입 순 */
  async listMembers(userId: bigint, wid: string): Promise<MemberView[]> {
    const me = await this.access.requireWorkspaceRole(userId, wid, 'MEMBER');
    const members = await this.prisma.workspaceMember.findMany({
      where: { workspaceId: me.workspaceId },
      include: MEMBER_INCLUDE,
      // enum 정렬은 schema.prisma에 적힌 순서(OWNER, MANAGER, MEMBER)를 따른다
      orderBy: [{ role: 'asc' }, { createdAt: 'asc' }],
    });
    return members.map(toMemberView);
  }

  /** 이 작업실에서 쓸 내 별명 바꾸기 (null = 지우기). 멤버면 누구나 자기 것만 */
  async updateMyNickname(
    userId: bigint,
    wid: string,
    nickname: string | null,
  ): Promise<MemberView> {
    const me = await this.access.requireWorkspaceRole(userId, wid, 'MEMBER');
    // 확인과 바꾸기 사이에 나갔으면 바꿀 행이 없다: 500(P2025) 대신 404
    const where = { workspaceId: me.workspaceId, userId };
    const { count } = await this.prisma.workspaceMember.updateMany({ where, data: { nickname } });
    const member = count
      ? await this.prisma.workspaceMember.findFirst({ where, include: MEMBER_INCLUDE })
      : null;
    if (!member) throw new AppException('NOT_FOUND', '이 작업실의 팀원이 아니에요.');
    return toMemberView(member);
  }

  /**
   * 멤버 역할 변경 (B-5). 최소 권한 OWNER
   * OWNER로 올리는 것은 이 API로 할 수 없다 (요청 형식에서 400, UpdateMemberRoleDto 주석).
   * OWNER는 transferOwnership(POST /workspaces/:wid/transfer-ownership)으로만 넘긴다. 다른 OWNER를 내리는 것은 된다.
   * MANAGER 이상에서 MEMBER로 내리면 그 사람이 보낸 대기 중 초대를 함께 정리한다. (revokeInvitationsOfDemoted)
   * 실패: 404 NOT_FOUND (멤버 아님), 409 LAST_OWNER,
   *       403 FORBIDDEN·404 NOT_FOUND (그 사이 내가 OWNER가 아니게 됐거나 워크스페이스에서 나가게 됨)
   */
  async changeMemberRole(
    userId: bigint,
    wid: string,
    targetUserId: string,
    role: WorkspaceRole,
  ): Promise<MemberView> {
    const me = await this.access.requireWorkspaceRole(userId, wid, 'OWNER');
    const target = await this.findMember(me.workspaceId, targetUserId);
    if (target.role === role) return toMemberView(target); // 바뀌는 게 없음

    const updated = await this.prisma.$transaction(async (tx) => {
      // 위에서 읽은 target은 트랜잭션 밖의 값이라 그 사이 나갔거나 역할이 바뀌었을 수 있다.
      // 잠근 뒤 다시 읽은 현재 역할로 판단한다. (lockMember 참고)
      const current = await this.lockMember(tx, me.workspaceId, target.id);
      // 내 역할도 같은 이유로 잠근 뒤 다시 읽는다. 그 사이 다른 OWNER가 나를 강등했거나 내보냈으면 진행하지 않는다
      // (transferOwnership과 같은 규칙. 404·403 기준은 access.service.ts requireWorkspaceRole과 같다)
      await this.assertMyRole(tx, me.id, 'OWNER');
      if (current.role === role) return { ...target, role }; // 그 사이 이미 같은 역할이 됨
      if (current.role === 'OWNER') await this.assertNotLastOwner(tx, me.workspaceId, target.id);

      // update()는 대상 행이 없으면 예외(P2025 → 500)를 던지므로, updateMany의 count로 확인해 404로 응답한다
      const { count } = await tx.workspaceMember.updateMany({
        where: { id: target.id },
        data: { role },
      });
      if (count === 0) throw this.memberNotFound();
      // MEMBER로 내려가면 더 열 수 없는 소식(금액·제목)을 지운다. 아래 기록이 보내는 member.role_changed 알림까지 지우지 않게 기록보다 먼저
      if (hasRole(current.role, 'MANAGER') && !hasRole(role, 'MANAGER')) {
        await this.removeNotificationsOfDemoted(tx, me.workspaceId, target.userId);
      }
      await this.activity.record(tx, {
        workspaceId: me.workspaceId,
        actorId: userId,
        action: 'member.role_changed',
        targetType: 'member',
        targetId: target.userId,
        payload: {
          ...(await this.personOf(tx, target.userId)),
          before: { role: current.role },
          after: { role },
        },
      });
      // 초대 권한(MANAGER 이상)을 잃으면 그 사람이 보낸 대기 중 초대를 같은 트랜잭션에서 정리한다
      if (hasRole(current.role, 'MANAGER') && !hasRole(role, 'MANAGER')) {
        await this.revokeInvitationsOfDemoted(tx, me.workspaceId, target.userId, userId);
      }
      return { ...target, role };
    });
    return toMemberView(updated);
  }

  /**
   * 멤버 제거 / 본인 나가기 (B-5)
   *   - 본인        : 역할과 관계없이 나갈 수 있다 (마지막 OWNER 제외)
   *   - MANAGER     : MEMBER만 내보낼 수 있다
   *   - OWNER       : 누구든 내보낼 수 있다 (마지막 OWNER 제외)
   * 내보내면 이 워크스페이스 프로젝트의 담당자(ASSIGNEE) 배정도 함께 해제되고, 풀린 프로젝트마다
   * project.assignee_removed(payload.reason: member_removed·member_left)가 남는다 (unassignFromWorkspaceProjects).
   * 실패: 403 FORBIDDEN, 404 NOT_FOUND, 409 LAST_OWNER
   *   권한은 잠근 뒤 내 역할을 다시 읽어 판단한다. 그 사이 내가 강등됐으면 지금 역할 기준으로 403, 내보내졌으면 404
   */
  async removeMember(
    userId: bigint,
    wid: string,
    targetUserId: string,
    ban?: { reason: string | null },
  ): Promise<void> {
    const me = await this.access.requireWorkspaceRole(userId, wid, 'MEMBER');
    const target = await this.findMember(me.workspaceId, targetUserId);
    const isSelf = target.userId === userId;
    // 나 자신은 차단할 수 없다 (나가기와 섞이면 다시 들어올 길이 막힌다)
    if (ban && isSelf) throw new AppException('VALIDATION_FAILED', '나를 차단할 수는 없어요.');
    // 잠그기 전에 한 번 확인해 두면, 권한이 없는 요청은 워크스페이스 잠금을 기다리지 않고 바로 403을 받는다
    this.assertCanRemove(me, target.role, isSelf);

    await this.prisma.$transaction(async (tx) => {
      // 위에서 읽은 target은 트랜잭션 밖의 값이다. 같은 순간 들어온 다른 "내보내기·나가기·역할 변경"이
      // 먼저 끝났을 수 있으므로, 잠근 뒤 다시 읽은 현재 역할로 권한과 마지막 OWNER 여부를 판단한다.
      const current = await this.lockMember(tx, me.workspaceId, target.id);
      // 내 역할도 잠근 뒤 다시 읽는다. 그 사이 내가 강등됐으면 지금 역할로 판단하고(403), 내보내졌으면 404.
      // 본인 나가기는 위에서 대상(=나)을 다시 읽었으므로 같은 결과다
      const meNow = await this.assertMyRole(tx, me.id, 'MEMBER');
      this.assertCanRemove(meNow, current.role, isSelf);
      if (current.role === 'OWNER') await this.assertNotLastOwner(tx, me.workspaceId, target.id);

      // 회원 탈퇴처럼 워크스페이스 잠금 없이 멤버 행을 지우는 경로도 있어, 다시 읽은 뒤에도 행이 사라질 수 있다.
      // delete()는 대상 행이 없으면 예외(P2025 → 500)를 던지므로, deleteMany의 count로 확인해 404로 응답한다
      const { count } = await tx.workspaceMember.deleteMany({ where: { id: target.id } });
      if (count === 0) throw this.memberNotFound();
      // 떠난 사람은 멤버 목록에서 빠지므로 이름을 함께 남긴다 (파일 상단 [멤버 활동 기록에는 대상의 이름도 남긴다])
      const person = await this.personOf(tx, target.userId);
      // 이 워크스페이스 프로젝트의 담당 배정도 풀고, 풀린 프로젝트마다 project.assignee_removed를 남긴다
      await this.unassignFromWorkspaceProjects(tx, {
        workspaceId: me.workspaceId,
        userId: target.userId,
        person,
        actorId: userId,
        reason: isSelf ? 'member_left' : 'member_removed',
      });
      await this.activity.record(tx, {
        workspaceId: me.workspaceId,
        actorId: userId,
        action: isSelf ? 'member.left' : ban ? 'member.banned' : 'member.removed',
        targetType: 'member',
        targetId: target.userId,
        payload: { ...person, role: current.role, ...(ban?.reason ? { reason: ban.reason } : {}) },
      });
      // 차단: 내보내기와 같은 트랜잭션에서 차단 행을 남긴다 (작업실 행을 잠근 뒤라 초대 수락·링크 가입과 순서가 정해진다)
      if (ban) {
        await tx.workspaceBan.create({
          data: {
            workspaceId: me.workspaceId,
            userId: target.userId,
            reason: ban.reason,
            bannedById: userId,
          },
        });
      }
      // 나간 사람이 보낸 대기 중 초대(워크스페이스 초대, 이 워크스페이스 프로젝트의 광고주 초대)도 함께 취소한다
      await this.invitationCleanup.revokeSentBy(tx, {
        inviterId: target.userId,
        actorId: userId,
        reason: isSelf ? 'inviter_left' : 'inviter_removed',
        scope: { workspaceId: me.workspaceId },
      });
      await this.revokeInviteLinksBy(tx, target.userId, me.workspaceId);
      // 더 볼 수 없는 작업실의 알림을 지운다. 위의 담당 해제 기록이 그 사람에게 만든 알림까지 지우도록 기록들 뒤에 둔다
      await this.notifications.removeForWorkspace(tx, target.userId, me.workspaceId);
    });
  }

  /**
   * OWNER 넘기기. 최소 권한 OWNER
   * 대상 멤버를 OWNER로 올리고, 내 역할을 myNextRole(MANAGER·MEMBER)로 바꾸거나 워크스페이스에서 나간다.
   * 실패: 400 VALIDATION_FAILED (나에게 넘김, 대상이 이용 정지된 계정), 403 FORBIDDEN (그 사이 내가 OWNER가 아니게 됨),
   *       404 NOT_FOUND (대상이 멤버가 아님·그 사이 나감·탈퇴함)
   *
   * [한 API·한 트랜잭션으로 하는 이유]
   *   역할 변경 API를 두 번(상대 승격 → 내 강등) 부르면, 중간에 실패하거나 화면을 떠났을 때 OWNER가 2명으로 남는다.
   *   여기서는 승격과 강등(또는 나가기)이 함께 성공하거나 함께 취소되고, 활동 기록도
   *   workspace.ownership_transferred 하나로 남는다. (내가 MEMBER로 내려가거나 나가서 정리된 초대는
   *   건마다 invitation.revoked로 따로 남는다)
   *
   * [잠금 순서: 워크스페이스 행 → 대상 사용자 행 → 멤버 행]  워크스페이스 행을 먼저 잡는 것은 역할 변경·멤버 제거와 같다 (lockMember 참고)
   *   잠근 뒤 내 역할과 대상 멤버를 다시 읽어, 그 사이 다른 OWNER가 나를 강등했거나 대상이 나갔으면 진행하지 않는다.
   *   대상 계정의 상태는 멤버 행을 바꾸기 전에 사용자 행을 공유 잠금으로 읽어 확인한다 (assertCanReceiveOwnership).
   *   (멤버 행을 바꾼 뒤의 활동 기록 작성자 FK 확인은 "내" 사용자 행이다. 내 탈퇴와는 워크스페이스 행에서 이미 순서가 정해진다 —
   *    탈퇴는 내가 OWNER인 이 워크스페이스 행을 먼저 잡으므로, 둘 중 먼저 잡은 쪽이 끝난 뒤에 다른 쪽이 진행한다)
   */
  async transferOwnership(
    user: AuthUser,
    wid: string,
    dto: TransferOwnershipDto,
  ): Promise<TransferOwnershipResult> {
    const me = await this.access.requireWorkspaceRole(user.id, wid, 'OWNER');
    if (dto.userId === user.publicId) {
      throw new AppException('VALIDATION_FAILED', '대표는 다른 팀원에게만 넘길 수 있어요.');
    }
    const target = await this.findMember(me.workspaceId, dto.userId);
    // 남을 역할. null이면 나가기(LEAVE). 'MANAGER' | 'MEMBER' | null로 좁혀지므로 형 변환이 필요 없다
    const myNextRole = dto.myNextRole === 'LEAVE' ? null : dto.myNextRole;

    await this.prisma.$transaction(async (tx) => {
      // 1) 워크스페이스 행 잠금 + 내 멤버 행 다시 읽기. 그 사이 다른 OWNER가 나를 강등했으면 더 이상 넘길 수 없다
      const mine = await this.lockMember(tx, me.workspaceId, me.id);
      if (mine.role !== 'OWNER') {
        throw new AppException('FORBIDDEN', '대표만 대표를 넘길 수 있어요.');
      }
      // 2) 대상 멤버 다시 읽기. 그 사이 나갔으면 404
      const current = await tx.workspaceMember.findUnique({ where: { id: target.id } });
      if (!current) throw this.memberNotFound();
      // 2-1) 대상 계정이 OWNER 일을 할 수 있는 상태인지 사용자 행을 잠그고 확인한다 (assertCanReceiveOwnership)
      await this.assertCanReceiveOwnership(tx, current.userId);

      // 2-2) 받는 사람의 판에 '작업실 수' 한도가 있으면 센다: 넘기기를 거치면 만들기 한도를 우회해
      //      무료 계정 하나가 작업실을 여럿 갖게 된다 (넘겨 두고 새로 만든 뒤 다시 돌려받기). 받는 사람 행은 2-1에서 잠갔다
      if (current.role !== 'OWNER') {
        await assertWorkspaceAllowed(tx, current.userId, this.planLimits(), true);
      }

      // 3) 대상 승격 (이미 OWNER면 그대로 두고 내 처리만 한다)
      if (current.role !== 'OWNER') {
        const { count } = await tx.workspaceMember.updateMany({
          where: { id: target.id },
          data: { role: 'OWNER' },
        });
        if (count === 0) throw this.memberNotFound();
      }

      // 4) 내 강등·나가기. 대상이 OWNER가 된 뒤라 통과하는 것이 정상이지만, "OWNER 최소 1명" 규칙은
      //    다른 경로와 같은 함수로 한 번 더 확인한다 (이 트랜잭션의 변경까지 반영해 센다. 나를 빼고 활동할 수 있는 OWNER 수)
      await this.assertNotLastOwner(tx, me.workspaceId, me.id);
      // 넘긴 나 { userId, name } (나가기를 골랐으면 목록에서 빠지므로 이름이 필요하다)
      const myPerson = await this.personOf(tx, user.id);
      if (myNextRole === null) {
        const { count } = await tx.workspaceMember.deleteMany({ where: { id: me.id } });
        if (count === 0) throw this.memberNotFound(); // 회원 탈퇴가 내 멤버 행을 먼저 지운 경우
        // 나가기와 같이 담당 배정을 풀고 프로젝트마다 기록한다 (actor = 나간 나, reason: member_left)
        await this.unassignFromWorkspaceProjects(tx, {
          workspaceId: me.workspaceId,
          userId: user.id,
          person: myPerson,
          actorId: user.id,
          reason: 'member_left',
        });
      } else {
        await tx.workspaceMember.updateMany({ where: { id: me.id }, data: { role: myNextRole } });
        // MEMBER로 남으면 역할 변경(changeMemberRole)과 같이 더 열 수 없는 알림을 지운다 (기록보다 먼저)
        if (!hasRole(myNextRole, 'MANAGER')) {
          await this.removeNotificationsOfDemoted(tx, me.workspaceId, user.id);
        }
      }

      await this.activity.record(tx, {
        workspaceId: me.workspaceId,
        actorId: user.id,
        action: 'workspace.ownership_transferred',
        targetType: 'member',
        targetId: target.userId,
        payload: {
          ...(await this.personOf(tx, current.userId)), // 새 OWNER { userId, name }
          before: { role: current.role }, // 새 OWNER의 이전 역할
          previousOwner: {
            ...myPerson,
            role: myNextRole,
            left: myNextRole === null,
          },
        },
      });

      // 5) 내가 초대 권한을 잃으면(나가기·MEMBER) 내가 보낸 대기 중 초대를 정리한다. MANAGER로 남으면 그대로 둔다
      if (myNextRole === null) {
        await this.invitationCleanup.revokeSentBy(tx, {
          inviterId: user.id,
          actorId: user.id,
          reason: 'inviter_left',
          scope: { workspaceId: me.workspaceId },
        });
        await this.revokeInviteLinksBy(tx, user.id, me.workspaceId);
      } else if (!hasRole(myNextRole, 'MANAGER')) {
        await this.revokeInvitationsOfDemoted(tx, me.workspaceId, user.id, user.id);
      }
      // 나가기를 골랐으면 그 작업실의 내 알림을 지운다 (멤버 나가기와 같다, removeMember)
      if (myNextRole === null) {
        await this.notifications.removeForWorkspace(tx, user.id, me.workspaceId);
      }
    });

    const myMember =
      myNextRole === null
        ? null
        : await this.prisma.workspaceMember.findUnique({
            where: { id: me.id },
            include: MEMBER_INCLUDE,
          });
    return {
      owner: toMemberView({ ...target, role: 'OWNER' }),
      me: myMember ? toMemberView(myMember) : null,
    };
  }

  // ---------- 차단 (디스코드의 서버 밴) ----------
  // 차단 = 내보내기 + workspace_bans 행. 내보내기 권한 규칙(MANAGER는 MEMBER만, OWNER는 누구든)을 그대로 따른다 (removeMember).
  // 차단된 사람은 이메일·UID 초대(발송·수락)와 초대 링크로 다시 들어올 수 없다 (ban.ts assertNotBanned).
  // 멤버가 아닌 사람을 미리 차단하는 기능은 두지 않는다: 아직 그런 요청이 없고, 아무 UID나 넣어 계정 존재를 떠볼 수 있게 된다

  async ban(
    userId: bigint,
    wid: string,
    targetUserId: string,
    reason: string | null,
  ): Promise<void> {
    await this.removeMember(userId, wid, targetUserId, { reason });
  }

  /** 차단 목록 (최근 순) [권한] MANAGER */
  async listBans(userId: bigint, wid: string): Promise<BanView[]> {
    const me = await this.access.requireWorkspaceRole(userId, wid, 'MANAGER');
    const rows = await this.prisma.workspaceBan.findMany({
      where: { workspaceId: me.workspaceId },
      orderBy: { createdAt: 'desc' },
      include: {
        user: { select: { publicId: true, name: true, nickname: true } },
        bannedBy: { select: { publicId: true, name: true, nickname: true } },
      },
    });
    return rows.map(toBanView);
  }

  /** 차단 풀기 [권한] MANAGER. 다시 들어오려면 새로 초대받아야 한다. 성공 204 / 실패: 404 (차단돼 있지 않음) */
  async unban(userId: bigint, wid: string, targetUserId: string): Promise<void> {
    const me = await this.access.requireWorkspaceRole(userId, wid, 'MANAGER');
    await this.prisma.$transaction(async (tx) => {
      await lockLiveWorkspace(tx, me.workspaceId);
      const ban = await tx.workspaceBan.findFirst({
        where: { workspaceId: me.workspaceId, user: { publicId: targetUserId } },
        select: { id: true, userId: true },
      });
      if (!ban) throw new AppException('NOT_FOUND', '차단된 사람을 찾을 수 없어요.');
      await tx.workspaceBan.delete({ where: { id: ban.id } });
      await this.activity.record(tx, {
        workspaceId: me.workspaceId,
        actorId: userId,
        action: 'member.unbanned',
        targetType: 'member',
        targetId: ban.userId,
        payload: await this.personOf(tx, ban.userId),
      });
    });
  }

  // ---------- 내 알림 단계 (ALL | MENTIONS | MUTE, users.preferences.workspaceNotify) ----------
  // 걸러내는 곳: notification.service.ts onActivity (프로젝트별 끄기 mutedProjects 바로 옆). 실시간 화면 갱신 신호는 그대로 간다

  /** 이 작업실의 내 알림 단계 [권한] MEMBER (광고주는 작업실 멤버가 아니라 프로젝트별 끄기를 쓴다) */
  async getNotifySetting(userId: bigint, wid: string): Promise<{ level: WorkspaceNotifyLevel }> {
    const me = await this.access.requireWorkspaceRole(userId, wid, 'MEMBER');
    const user = await this.prisma.user.findUniqueOrThrow({
      where: { id: userId },
      select: { preferences: true },
    });
    return { level: workspaceNotifyLevel(user.preferences, me.workspace.publicId) };
  }

  /**
   * 바꾸기 [권한] MEMBER. setProjectMute(user.service.ts)와 같이 사용자 행을 잠근 채 이 작업실 키 하나만 바꾼다.
   * ALL은 기본값이라 키를 지운다. 작업실을 나가도 값은 남지만 알림이 오지 않으니 해가 없고, 다시 들어오면 그대로 쓰인다
   */
  async setNotifySetting(
    userId: bigint,
    wid: string,
    level: WorkspaceNotifyLevel,
  ): Promise<{ level: WorkspaceNotifyLevel }> {
    const me = await this.access.requireWorkspaceRole(userId, wid, 'MEMBER');
    const key = me.workspace.publicId;
    await this.prisma.$transaction(async (tx) => {
      const [user] = await tx.$queryRaw<{ preferences: unknown }[]>`
        SELECT preferences FROM users WHERE id = ${userId} FOR UPDATE`;
      const cur = readPreferences(user?.preferences);
      const next = { ...cur.workspaceNotify };
      delete next[key];
      if (level !== 'ALL') {
        if (Object.keys(next).length >= WORKSPACE_NOTIFY_MAX)
          throw new AppException(
            'VALIDATION_FAILED',
            `알림 단계는 작업실 ${WORKSPACE_NOTIFY_MAX}개까지 따로 둘 수 있어요.`,
          );
        next[key] = level;
      }
      await tx.user.update({
        where: { id: userId },
        data: { preferences: { ...cur, workspaceNotify: next } },
      });
    });
    return { level };
  }

  // ---------- 내부 함수 ----------

  private async view(me: Membership): Promise<WorkspaceView> {
    // 권한 확인에서 받은 작업실 행에는 아이콘이 없다(prisma.service.ts omit). 응답에 쓰는 아이콘만 따로 읽는다
    const [memberCount, icon] = await Promise.all([
      this.prisma.workspaceMember.count({ where: { workspaceId: me.workspaceId } }),
      this.prisma.workspace.findUnique({ where: { id: me.workspaceId }, select: { icon: true } }),
    ]);
    return toWorkspaceView({ ...me.workspace, icon: icon?.icon ?? null }, me.role, memberCount);
  }

  /** :uid(users.public_id)로 이 워크스페이스의 멤버를 찾는다. 없으면 404 */
  private async findMember(workspaceId: bigint, userPublicId: string) {
    const member = await this.prisma.workspaceMember.findFirst({
      where: { workspaceId, user: { publicId: userPublicId } },
      include: MEMBER_INCLUDE,
    });
    if (!member) throw this.memberNotFound();
    return member;
  }

  /**
   * 활동 기록 payload에 넣을 사람 정보 { userId: 공개 ID, name: 지금 이름 }. 트랜잭션(tx) 안에서 기록 직전에 부른다.
   * (파일 상단 [멤버 활동 기록에는 대상의 이름도 남긴다])
   * [잠그지 않는 일반 조회인 이유]
   *   이름은 화면 표시용이고 권한 판단에 쓰지 않는다. 부르는 트랜잭션은 이미 워크스페이스 행·멤버 행을 잠근 뒤라
   *   읽는 값은 그 시점의 스냅샷이고, 사용자 행에 잠금을 더 걸지 않아 로그인·토큰 회전처럼 사용자 행을 잡는 요청을 막지 않는다.
   *   (같은 트랜잭션의 활동 기록 INSERT가 작성자 외래 키 확인으로 거는 공유 잠금과도 관계없다 — 이 조회는 잠금을 걸지 않는다)
   */
  private async personOf(tx: Db, userId: bigint): Promise<{ userId: string; name: string }> {
    const user = await tx.user.findUniqueOrThrow({
      where: { id: userId },
      select: { publicId: true, name: true },
    });
    return { userId: user.publicId, name: user.name };
  }

  private memberNotFound(): AppException {
    return new AppException('NOT_FOUND', '팀원을 찾을 수 없어요.');
  }

  private workspaceNotFound(): AppException {
    return new AppException('NOT_FOUND', '작업실을 찾을 수 없어요.');
  }

  /**
   * 요청한 사람(나)의 멤버 행을 트랜잭션(tx) 안에서 다시 읽어, 역할이 min 이상인지 확인한다. 반환값은 지금 내 멤버 행.
   * 워크스페이스 행을 FOR UPDATE로 잠근 뒤에 호출한다 (lockMember·remove).
   * 트랜잭션 밖의 권한 확인(requireWorkspaceRole) 뒤에 다른 OWNER가 나를 강등하거나 내보냈을 수 있어서,
   * 멤버를 바꾸기 직전에 최신 값으로 한 번 더 본다. 기준은 requireWorkspaceRole과 같다:
   * 멤버가 아니면 404 NOT_FOUND (워크스페이스를 찾을 수 없음), 역할이 부족하면 403 FORBIDDEN.
   */
  private async assertMyRole(tx: Db, myMemberId: bigint, min: WorkspaceRole) {
    const mine = await tx.workspaceMember.findUnique({ where: { id: myMemberId } });
    if (!mine) throw this.workspaceNotFound();
    if (!hasRole(mine.role, min)) {
      throw new AppException('FORBIDDEN', '이 일을 할 권한이 없어요.');
    }
    return mine;
  }

  /**
   * MEMBER로 내려간 사람의 알림 중 더 열 수 없는 것을 지운다. 트랜잭션(tx) 안, 강등 직후·활동 기록 전에 부른다.
   * 남기는 것: 지금도 담당(ASSIGNEE)인 프로젝트의 알림만. 작업실 단위 알림(초대받은 이메일 등)과 다른 프로젝트 알림(주문 금액 등)은
   * MEMBER가 볼 수 없는 내용이라 지운다 (project.service.ts removeProjectMember의 담당 해제와 같은 규칙)
   */
  private async removeNotificationsOfDemoted(
    tx: Db,
    workspaceId: bigint,
    userId: bigint,
  ): Promise<void> {
    const assigned = await tx.projectMember.findMany({
      where: { userId, role: 'ASSIGNEE', project: { workspaceId } },
      select: { projectId: true },
    });
    await tx.notification.deleteMany({
      where: {
        userId,
        workspaceId,
        OR: [{ projectId: null }, { projectId: { notIn: assigned.map((a) => a.projectId) } }],
      },
    });
  }

  /** 그 사람이 만든 살아 있는 초대 링크를 폐기한다 (코드를 갖고 있으면 누구나 들어올 수 있으므로) */
  private async revokeInviteLinksBy(tx: Db, createdById: bigint, workspaceId: bigint) {
    await tx.workspaceInviteLink.updateMany({
      where: { createdById, workspaceId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
  }

  /**
   * MEMBER로 내려간 사람이 보낸 대기 중 초대를 정리한다. 트랜잭션(tx) 안, 워크스페이스 행을 잠근 뒤에 호출한다.
   * 워크스페이스 초대는 모두, 광고주 초대는 지금 담당자가 아닌 프로젝트의 것만 정리한다
   * (MEMBER도 담당 프로젝트에는 광고주를 초대할 수 있으므로. invitation-rules.ts의 demotedToMemberScope)
   */
  private async revokeInvitationsOfDemoted(
    tx: Db,
    workspaceId: bigint,
    inviterId: bigint,
    actorId: bigint,
  ): Promise<void> {
    await this.revokeInviteLinksBy(tx, inviterId, workspaceId);
    const assigned = await tx.projectMember.findMany({
      where: { userId: inviterId, role: 'ASSIGNEE', project: { workspaceId } },
      select: { projectId: true },
    });
    await this.invitationCleanup.revokeSentBy(tx, {
      inviterId,
      actorId,
      reason: 'inviter_demoted',
      scope: demotedToMemberScope(
        workspaceId,
        assigned.map((a) => a.projectId),
      ),
    });
  }

  /**
   * 워크스페이스를 떠나는 사람(내보내짐·나감·OWNER 넘기고 나감)의 이 워크스페이스 프로젝트 담당(ASSIGNEE) 배정을 풀고,
   * 풀린 프로젝트마다 project.assignee_removed를 남긴다. 트랜잭션(tx) 안, 워크스페이스 행을 FOR UPDATE로 잡고
   * 떠나는 사람의 멤버 행을 지운 뒤에 부른다.
   *
   * [프로젝트마다 기록하는 이유]
   *   담당자를 직접 해제하면(project.service.ts removeProjectMember) 그 프로젝트 활동 기록에 project.assignee_removed가 남는다.
   *   워크스페이스를 떠나 자동으로 풀린 경우에 기록이 없으면, 프로젝트 화면에서는 담당자가 이유 없이 사라진 것처럼 보인다.
   *   워크스페이스 활동의 member.removed·member.left는 프로젝트 활동 기록(GET /projects/:pid/activities)에 나오지 않으므로
   *   프로젝트마다 따로 남긴다. action·targetType·payload의 userId·name은 직접 해제와 같게 두어 프론트가 같은 문구를 쓰고,
   *   reason으로 자동 해제임을 구분한다 (member_removed: 내보내짐, member_left: 스스로 나감).
   *   직접 해제와 같은 action이라 광고주에게 보이지 않는 것도 같다 (activities/activity-visibility.ts CLIENT_VISIBLE_ACTIONS에 없음).
   *   actor는 그 변경을 한 사람이다 (내보낸 사람, 나간 본인).
   *
   * [일반 조회로 고른 행이 정확한 이유]
   *   담당자를 새로 넣거나 빼는 요청(담당자 배정·해제, 프로젝트 생성의 담당자 지정)은 워크스페이스 행을 공유 잠금으로 먼저 잡으므로
   *   이 트랜잭션(FOR UPDATE)이 끝날 때까지 기다린다. 이 워크스페이스 행을 잡지 않는 회원 탈퇴는 그 사람의 멤버 행을 먼저 잠그는데,
   *   부르는 쪽이 이미 그 멤버 행을 지웠으므로(배타 잠금) 탈퇴도 이 트랜잭션이 끝날 때까지 기다린다(먼저 끝났으면 멤버 행이 없어
   *   부르는 쪽이 404로 멈춘다). 그래서 잠금 뒤 스냅샷으로 고른 배정이 지금 지울 배정과 같다.
   *   지울 때는 고른 id(기본 키)로만 지워 그 행만 잠근다 (사용자·프로젝트 조건으로 지우면 인덱스 범위까지 잠근다).
   * [잠금 순서]
   *   워크스페이스 행 → 멤버 행 → 프로젝트 멤버 행 → (활동 기록 외래 키 확인으로) 프로젝트 행·사용자 행 공유 잠금.
   *   프로젝트 행을 바꾸는 쓰기도 워크스페이스 행부터 잡으므로(access.service.ts lockWorkspaceShared) 엇갈리지 않는다.
   *   회원 탈퇴도 "멤버 행 → 프로젝트 멤버 행" 순서로 지운다 (user.service.ts withdrawInTx).
   */
  private async unassignFromWorkspaceProjects(
    tx: Db,
    input: {
      workspaceId: bigint;
      userId: bigint; // 떠나는 사람
      person: { userId: string; name: string }; // 떠나는 사람의 personOf (부르는 쪽이 활동 기록에도 쓰므로 한 번만 읽는다)
      actorId: bigint; // 내보낸 사람 또는 나간 본인
      reason: 'member_removed' | 'member_left';
    },
  ): Promise<void> {
    const assigned = await tx.projectMember.findMany({
      where: {
        userId: input.userId,
        role: 'ASSIGNEE',
        project: { workspaceId: input.workspaceId },
      },
      select: { id: true, projectId: true },
      orderBy: { projectId: 'asc' },
    });
    if (assigned.length === 0) return;
    await tx.projectMember.deleteMany({ where: { id: { in: assigned.map((a) => a.id) } } });
    // 활동 기록 payload에는 내부 PK 대신 공개 ID와 이름을 넣는다 (직접 해제와 같은 모양)
    await this.activity.recordMany(
      tx,
      assigned.map((a) => ({
        workspaceId: input.workspaceId,
        projectId: a.projectId,
        actorId: input.actorId,
        action: 'project.assignee_removed',
        targetType: 'member',
        targetId: input.userId,
        payload: { ...input.person, reason: input.reason },
      })),
    );
  }

  /**
   * 나(me)가 대상 멤버를 내보낼 수 있는지 확인한다. 아니면 403
   *   본인은 항상 가능(마지막 OWNER 여부는 따로 확인), OWNER는 누구든, MANAGER는 MEMBER만
   */
  private assertCanRemove(
    me: { role: WorkspaceRole },
    targetRole: WorkspaceRole,
    isSelf: boolean,
  ): void {
    if (isSelf) return;
    const canRemove = me.role === 'OWNER' || (me.role === 'MANAGER' && targetRole === 'MEMBER');
    if (!canRemove) throw new AppException('FORBIDDEN', '이 팀원을 내보낼 권한이 없어요.');
  }

  /**
   * 멤버 행을 바꾸기 전에 트랜잭션(tx) 안에서 호출한다. 워크스페이스 행을 잠근 뒤 대상 멤버를 다시 읽는다.
   * 그 사이 대상이 나갔거나 내보내졌으면 404.
   *
   * [잠그고 다시 읽는 이유]
   *   멤버 제거·역할 변경은 트랜잭션 밖에서 대상을 찾은 뒤 트랜잭션을 시작한다.
   *   같은 멤버에 대한 요청이 동시에 오면(내보내기 버튼 두 번, 본인 나가기와 내보내기가 겹침 등)
   *   먼저 끝난 요청이 행을 지운 뒤에도 나머지 요청은 예전 값을 믿고 진행하게 된다.
   *   멤버를 바꾸는 요청은 모두 이 워크스페이스 행 잠금을 먼저 잡으므로 한 번에 하나씩 처리되고,
   *   잠금을 잡은 뒤 처음 읽는 값은 앞선 요청이 커밋한 결과를 반영한다.
   *   (MySQL 기본 격리 수준(REPEATABLE READ)은 트랜잭션의 첫 일반 조회 시점에 스냅샷을 만든다.
   *    그래서 이 함수는 트랜잭션에서 다른 조회보다 먼저 호출해야 한다)
   *   잠금 순서는 assertNotLastOwner와 같은 "워크스페이스 행"이라 서로 엇갈려 기다리는(교착) 일이 없다.
   *   워크스페이스가 그 사이 삭제됐는지도 같은 잠금에서 확인한다 (lockLiveWorkspace).
   */
  private async lockMember(tx: Db, workspaceId: bigint, memberId: bigint) {
    await lockLiveWorkspace(tx, workspaceId);
    const member = await tx.workspaceMember.findUnique({ where: { id: memberId } });
    if (!member) throw this.memberNotFound();
    return member;
  }

  /**
   * leavingMemberId(강등·제거되거나 나가는 OWNER의 멤버 행)를 빼고, 활동할 수 있는 OWNER가 한 명도 남지 않으면 409 LAST_OWNER.
   * 대상이 OWNER인데 강등·제거하려 할 때, 그리고 OWNER 넘기기에서 내가 강등·나가기 직전에 트랜잭션(tx) 안에서 호출한다.
   *
   * [FOR UPDATE로 워크스페이스 행을 잠그는 이유]
   *   OWNER 두 명이 동시에 서로를 내보내면, 두 요청 모두 "OWNER 2명"을 보고 통과해서 OWNER가 0명이 될 수 있다.
   *   (MySQL 기본 격리 수준에서는 트랜잭션 안의 count도 각자의 스냅샷을 읽기 때문에 막지 못한다)
   *   워크스페이스 행을 잠그면 두 번째 요청은 첫 번째가 끝날 때까지 기다렸다가 "OWNER 1명"을 보게 된다.
   *
   * ["활동할 수 있는" OWNER만 센다 (계정이 ACTIVE이고 탈퇴하지 않음)]
   *   정지(SUSPENDED)된 계정은 로그인 확인(jwt-auth.guard.ts)에서 거절되어 역할 관리·결제 확정·워크스페이스 삭제를 할 수 없다.
   *   OWNER 행 개수만 세면, 남는 OWNER가 정지된 계정뿐이어도 통과해 워크스페이스를 관리할 사람이 없어지고,
   *   나간 사람은 일반 API로 되돌릴 수도 없다. 그래서 남는 OWNER 중 활동할 수 있는 계정이 있는지로 판단한다.
   *   (회원 탈퇴의 유일한 OWNER 판단 user.service.ts withdrawInTx와 같은 기준)
   *   정지된 OWNER 본인을 강등·제거하는 것은 막지 않는다. 그 행을 빼고 세므로, 요청한 OWNER(활동 중)가 남아 있으면 통과한다.
   * [나가는 사람을 빼고 세는 이유]
   *   "지금 OWNER 수 ≤ 1" 대신 "나가는 사람 말고 활동할 수 있는 OWNER ≥ 1"로 보면, 나가는 사람 자신이 정지된 경우와
   *   남는 사람이 정지된 경우를 같은 식으로 판단할 수 있다. 모두 활동 중이면 예전 기준과 결과가 같다.
   * [다른 OWNER의 사용자 행은 잠그지 않는 이유]
   *   OWNER의 회원 탈퇴는 그 사람이 OWNER인 워크스페이스 행을 FOR UPDATE로 먼저 잡고 진행한다(user.service.ts withdrawInTx).
   *   그래서 이 워크스페이스 행을 잡은 뒤 읽은 값에는 앞선 탈퇴가 이미 반영돼 있고, 이 트랜잭션이 끝날 때까지 새 탈퇴도 끝나지 않는다.
   *   계정 정지는 서비스 API가 아니라 운영자가 하는 일이라 여기서 순서를 맞출 대상이 없다. 사용자 행을 여러 개 더 잠그면
   *   로그인·토큰 회전처럼 사용자 행을 잡는 요청과 기다림만 늘어나므로 잠그지 않는다.
   *   (이 count는 워크스페이스 행을 잠근 뒤의 일반 조회라 앞서 커밋된 역할 변경·탈퇴를 본다. lockMember 주석)
   */
  private async assertNotLastOwner(
    tx: Db,
    workspaceId: bigint,
    leavingMemberId: bigint,
  ): Promise<void> {
    await tx.$queryRaw`SELECT id FROM workspaces WHERE id = ${workspaceId} FOR UPDATE`;
    const remaining = await tx.workspaceMember.count({
      where: {
        workspaceId,
        role: 'OWNER',
        id: { not: leavingMemberId },
        user: { status: 'ACTIVE', deletedAt: null },
      },
    });
    if (remaining === 0) {
      throw new AppException(
        'LAST_OWNER',
        '작업실에는 대표가 꼭 한 명 있어야 해요. 다른 팀원을 먼저 대표로 정해 주세요.',
      );
    }
  }

  /**
   * OWNER 넘기기의 대상 계정이 OWNER 일을 할 수 있는 상태인지, 사용자 행을 배타 잠금(FOR UPDATE)으로 읽어 확인한다.
   *   배타 잠금인 이유: 서로 다른 작업실 두 곳이 같은 사람에게 동시에 대표를 넘기면, 공유 잠금은 둘 다 통과시켜
   *   둘 다 '대표인 작업실 0개'로 세어 무료 한도(작업실 수)를 넘겼다. 배타 잠금이면 둘이 차례로 세고, 만들기(create)와도 같은 행으로 줄을 선다
   *   - 탈퇴한 계정(deleted_at 있음, WITHDRAWN) → 404 NOT_FOUND. 탈퇴는 멤버십을 모두 지우므로 "그 사이 나간 멤버"와 같은 응답이다.
   *   - 정지된 계정(SUSPENDED)                  → 400 VALIDATION_FAILED. 멤버 목록에는 보이는 사람이라 404는 맞지 않고,
   *                                               "나에게 넘김"처럼 고를 수 없는 대상을 고른 요청으로 본다 (같은 API의 400과 같은 코드).
   * 트랜잭션(tx) 안, 워크스페이스 행을 FOR UPDATE로 잡은 뒤(lockMember)·멤버 행을 바꾸기 전에 부른다.
   *
   * [왜 필요한가]
   *   정지된 계정은 로그인 확인(jwt-auth.guard.ts)에서 거절되어 OWNER가 돼도 아무것도 할 수 없다. 그런 계정에 넘기고
   *   나(기존 OWNER)는 나가거나 강등되면, OWNER 행은 1개 남아도 워크스페이스를 관리할 사람이 없어진다.
   *   그래서 대상이 활동할 수 있는 계정일 때만 넘긴다. (뒤의 assertNotLastOwner도 같은 기준으로 한 번 더 확인한다)
   * [사용자 행을 잠그는 이유] (access.service.ts lockActiveUserIds와 같은 이유)
   *   대상이 OWNER가 아니던 멤버면, 그 사람의 회원 탈퇴는 이 워크스페이스 행을 잠그지 않는다(user.service.ts withdrawInTx).
   *   워크스페이스 행 잠금만으로는 대상의 탈퇴와 순서가 정해지지 않아, 탈퇴가 커밋되기 직전에 넘기면 탈퇴한 계정이 OWNER로 남을 수 있다.
   *   탈퇴는 사용자 행을 FOR UPDATE로 잡으므로, 여기서 공유 잠금으로 읽으면 둘의 순서가 정해진다:
   *     탈퇴가 먼저 → 끝날 때까지 기다린 뒤 deleted_at을 보고 404 (아무것도 바꾸지 않는다)
   *     이쪽이 먼저 → 탈퇴가 기다렸다가 이 워크스페이스의 OWNER가 된 것을 보고 다시 판단한다 (유일한 OWNER면 탈퇴 409)
   *   잠금 읽기는 가장 최근에 커밋된 값을 보므로 스냅샷과 관계없이 지금 상태를 확인한다.
   * [잠금 순서: 워크스페이스 행 → 사용자 행 → 멤버 행]
   *   대상 멤버 행을 바꾸기(승격) 전에 사용자 행을 잡는다. 탈퇴는 "사용자 행 → 그 사용자의 멤버 행" 순서로 잡으므로,
   *   멤버 행을 먼저 바꾼 뒤 사용자 행을 기다리면 두 순서가 엇갈려 서로를 기다리게 된다 (lockActiveUserIds 주석과 같은 이유).
   *   한 명만 잠그므로 여러 사용자 행 사이의 순서는 따로 정할 필요가 없다.
   */
  private async assertCanReceiveOwnership(tx: Db, userId: bigint): Promise<void> {
    const [user] = await tx.$queryRaw<{ status: string; deleted_at: Date | null }[]>`
      SELECT status, deleted_at FROM users WHERE id = ${userId} FOR UPDATE`;
    if (!user || user.deleted_at || user.status === 'WITHDRAWN') throw this.memberNotFound();
    if (user.status !== 'ACTIVE') {
      throw new AppException(
        'VALIDATION_FAILED',
        '이용이 정지된 계정에는 대표를 넘길 수 없어요. 다른 팀원을 골라 주세요.',
      );
    }
  }
}
