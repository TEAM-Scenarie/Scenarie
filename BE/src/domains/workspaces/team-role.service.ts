// 팀 역할: 작업실이 이름·색을 정해 만드는 꾸밈용 역할(디스코드의 역할처럼. 예: 촬영 감독, 편집, 디자이너)과 팀원에게 붙이기.
//
// [권한 역할(OWNER·MANAGER·MEMBER)과의 관계]
//   전혀 관계없다. 무엇을 할 수 있는지는 workspace_members.role만 정하고, 팀 역할은 팀원 목록에서 누가 무슨 일을 하는지
//   구별해 보이는 표시일 뿐이다. 그래서 권한 확인(access.service.ts)은 팀 역할을 보지 않는다.
//
// [활동 기록을 남기지 않는 이유]
//   작업실 아이콘(workspace.service.ts setIcon)처럼 화면에만 쓰는 꾸밈이라, 감사 기록(활동 기록)에 남길 일이 아니다.
//   남기면 역할 순서를 끌어 옮기는 것만으로 활동 기록이 쌓여 정작 봐야 할 기록(멤버 내보내기·역할 변경 등)이 묻힌다.
//
// [정리]
//   팀원이 나가거나 내보내지거나 탈퇴하면 멤버 행이 지워지고, 그 사람에게 붙은 역할(team_role_members)도 함께 지워진다
//   (외래 키 ON DELETE CASCADE). 역할을 지우면 그 역할을 받은 팀원 행도 함께 지워진다.
//   작업실 삭제는 소프트 삭제라 행은 남지만, 삭제된 작업실은 권한 확인에서 404라 아무도 볼 수 없다 (멤버 행과 같다).
//
// [잠금 순서: 작업실 행(FOR UPDATE) → 멤버 행(FOR UPDATE) → 팀 역할·팀 역할 받은 팀원 행]
//   역할 만들기·고치기·지우기·붙이기는 모두 작업실 행을 FOR UPDATE로 먼저 잡아 한 번에 하나씩 처리한다.
//   그래야 "30개 상한"·"같은 이름"·"순서 다시 매기기"를 동시에 두 요청이 같은 값을 보고 어기는 일이 없다.
//   붙이기는 대상 멤버 행도 잠근다: 회원 탈퇴는 작업실 행 없이 "멤버 행 → (CASCADE로) 팀 역할 받은 팀원 행" 순서로 지우는데,
//   붙이기가 팀 역할 받은 팀원 행을 먼저 바꾼 뒤 멤버 행(외래 키 확인)을 기다리면 두 순서가 엇갈려 교착이 된다.
//   그래도 외래 키 확인 잠금까지 모든 경로에서 맞는다고 장담할 수는 없어, 교착은 몇 번 다시 실행한다 (runTx)
import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '../../generated/prisma/client';
import { newPublicId } from '../../core/common/utils/crypto';
import { isRetryableTxError } from '../../core/common/utils/retryable-tx';
import { AppException } from '../../core/errors';
import { Db, PrismaService } from '../../core/infra/prisma/prisma.service';
import { AccessService } from './access.service';
import { lockLiveWorkspace } from './workspace.service';
import {
  MEMBER_INCLUDE,
  MemberView,
  TeamRoleView,
  toMemberView,
  toTeamRoleView,
} from './workspace.model';
import { CreateTeamRoleDto, TEAM_ROLE_MAX, UpdateTeamRoleDto } from './workspace.schema';

// 교착으로 취소된 트랜잭션을 다시 실행할 최대 횟수 (invitation.service.ts와 같은 값)
const TX_CONFLICT_MAX_ATTEMPTS = 3;

@Injectable()
export class TeamRoleService {
  private readonly logger = new Logger(TeamRoleService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly access: AccessService,
  ) {}

  /** 팀 역할 목록 (순서대로). 최소 권한 MEMBER */
  async list(userId: bigint, wid: string): Promise<TeamRoleView[]> {
    const me = await this.access.requireWorkspaceRole(userId, wid, 'MEMBER');
    const roles = await this.prisma.teamRole.findMany({
      where: { workspaceId: me.workspaceId },
      include: { _count: { select: { members: true } } },
      orderBy: [{ position: 'asc' }, { id: 'asc' }],
    });
    return roles.map((r) => toTeamRoleView(r, r._count.members));
  }

  /**
   * 팀 역할 만들기 (맨 뒤에 붙는다). 최소 권한 MANAGER
   * 실패: 409 TEAM_ROLE_NAME_TAKEN (같은 이름), 409 TEAM_ROLE_LIMIT_EXCEEDED (30개), 403·404
   */
  async create(userId: bigint, wid: string, dto: CreateTeamRoleDto): Promise<TeamRoleView> {
    const me = await this.access.requireWorkspaceRole(userId, wid, 'MANAGER');
    const role = await this.runTx(async (tx) => {
      await lockLiveWorkspace(tx, me.workspaceId);
      // 잠근 뒤 읽으므로 동시에 만든 역할까지 센다 (파일 상단 [잠금 순서])
      const roles = await tx.teamRole.findMany({
        where: { workspaceId: me.workspaceId },
        select: { position: true },
      });
      if (roles.length >= TEAM_ROLE_MAX) {
        throw new AppException(
          'TEAM_ROLE_LIMIT_EXCEEDED',
          `팀 역할은 작업실마다 ${TEAM_ROLE_MAX}개까지 만들 수 있어요.`,
        );
      }
      const position = roles.reduce((max, r) => Math.max(max, r.position + 1), 0);
      return this.saving(() =>
        tx.teamRole.create({
          data: {
            publicId: newPublicId(),
            workspaceId: me.workspaceId,
            name: dto.name,
            color: dto.color,
            position,
          },
        }),
      );
    });
    return toTeamRoleView(role, 0);
  }

  /**
   * 팀 역할 이름·색·순서 바꾸기. 보낸 필드만 바뀐다. 최소 권한 MANAGER
   * position을 보내면 그 자리로 옮기고 나머지를 0부터 다시 매긴다 (목록 길이보다 크면 맨 뒤)
   * 실패: 404 NOT_FOUND (이 작업실의 역할이 아님), 409 TEAM_ROLE_NAME_TAKEN, 403
   */
  async update(
    userId: bigint,
    wid: string,
    rid: string,
    dto: UpdateTeamRoleDto,
  ): Promise<TeamRoleView> {
    const me = await this.access.requireWorkspaceRole(userId, wid, 'MANAGER');
    await this.runTx(async (tx) => {
      await lockLiveWorkspace(tx, me.workspaceId);
      const roles = await tx.teamRole.findMany({
        where: { workspaceId: me.workspaceId },
        orderBy: [{ position: 'asc' }, { id: 'asc' }],
      });
      const role = roles.find((r) => r.publicId === rid);
      if (!role) throw this.roleNotFound();

      if (dto.name !== undefined || dto.color !== undefined) {
        await this.saving(() =>
          tx.teamRole.update({
            where: { id: role.id },
            data: { name: dto.name, color: dto.color },
          }),
        );
      }
      if (dto.position !== undefined) {
        // 빼낸 뒤 원하는 자리에 끼우고, 자리가 바뀐 역할만 고친다 (30개까지라 건마다 UPDATE해도 가볍다)
        const order = roles.filter((r) => r.id !== role.id);
        order.splice(Math.min(dto.position, order.length), 0, role);
        for (const [i, r] of order.entries()) {
          if (r.position !== i) {
            await tx.teamRole.update({ where: { id: r.id }, data: { position: i } });
          }
        }
      }
    });
    return this.findView(me.workspaceId, rid);
  }

  /** 팀 역할 지우기. 받은 팀원들에게서도 빠진다 (CASCADE). 최소 권한 MANAGER. 실패: 404 NOT_FOUND, 403 */
  async remove(userId: bigint, wid: string, rid: string): Promise<void> {
    const me = await this.access.requireWorkspaceRole(userId, wid, 'MANAGER');
    await this.runTx(async (tx) => {
      await lockLiveWorkspace(tx, me.workspaceId);
      // 남은 역할의 position은 다시 매기지 않는다: 빈 번호가 있어도 순서(작은 것이 앞)는 그대로라서
      const { count } = await tx.teamRole.deleteMany({
        where: { workspaceId: me.workspaceId, publicId: rid },
      });
      if (count === 0) throw this.roleNotFound();
    });
  }

  /**
   * 팀원의 팀 역할을 roleIds로 통째로 바꾼다 ([]면 모두 뺀다). 최소 권한 MANAGER
   * 통째로 바꾸는 이유: 화면은 체크 목록 하나로 고르므로, 하나씩 붙이고 빼는 API를 여러 번 부르다 중간에 멈추는 일이 없게
   * 실패: 404 NOT_FOUND (멤버 아님, 이 작업실의 역할이 아닌 id가 섞임), 403
   */
  async setMemberRoles(
    userId: bigint,
    wid: string,
    targetUserId: string,
    roleIds: string[],
  ): Promise<MemberView> {
    const me = await this.access.requireWorkspaceRole(userId, wid, 'MANAGER');
    const target = await this.prisma.workspaceMember.findFirst({
      where: { workspaceId: me.workspaceId, user: { publicId: targetUserId } },
      select: { id: true },
    });
    if (!target) throw this.memberNotFound();
    const wanted = [...new Set(roleIds)];

    await this.runTx(async (tx) => {
      await lockLiveWorkspace(tx, me.workspaceId);
      // 대상 멤버 행을 잠근다 (파일 상단 [잠금 순서]). 그 사이 나갔으면 404
      const [member] = await tx.$queryRaw<{ id: bigint }[]>`
        SELECT id FROM workspace_members WHERE id = ${target.id} FOR UPDATE`;
      if (!member) throw this.memberNotFound();
      // 다른 작업실의 역할 id나 없는 id가 하나라도 섞이면 아무것도 바꾸지 않고 404
      const roles = await tx.teamRole.findMany({
        where: { workspaceId: me.workspaceId, publicId: { in: wanted } },
        select: { id: true },
      });
      if (roles.length !== wanted.length) throw this.roleNotFound();
      await tx.teamRoleMember.deleteMany({ where: { workspaceMemberId: target.id } });
      await tx.teamRoleMember.createMany({
        data: roles.map((r) => ({ teamRoleId: r.id, workspaceMemberId: target.id })),
      });
    });
    const updated = await this.prisma.workspaceMember.findUnique({
      where: { id: target.id },
      include: MEMBER_INCLUDE,
    });
    if (!updated) throw this.memberNotFound(); // 바꾼 직후 나간 경우
    return toMemberView(updated);
  }

  // ---------- 내부 함수 ----------

  private async findView(workspaceId: bigint, rid: string): Promise<TeamRoleView> {
    const role = await this.prisma.teamRole.findFirst({
      where: { workspaceId, publicId: rid },
      include: { _count: { select: { members: true } } },
    });
    if (!role) throw this.roleNotFound(); // 바꾼 직후 다른 사람이 지운 경우
    return toTeamRoleView(role, role._count.members);
  }

  /**
   * 이름이 겹치면(유니크 키 team_roles(workspace_id, name)) 500 대신 409 TEAM_ROLE_NAME_TAKEN으로 바꾼다.
   * 미리 조회해 확인하지 않고 DB 유니크 키에 맡기는 이유: 대소문자·전각 같은 비교 규칙을 DB 정렬 규칙(collation)과
   * 똑같이 맞추기 어려워서, DB가 같다고 보는 이름이면 그대로 409로 돌려준다
   */
  private async saving<T>(write: () => Promise<T>): Promise<T> {
    try {
      return await write();
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
        throw new AppException('TEAM_ROLE_NAME_TAKEN', '같은 이름의 팀 역할이 이미 있어요.');
      }
      throw e;
    }
  }

  /** 교착으로 취소된 트랜잭션만 몇 번 다시 실행한다 (invitation.service.ts runInvitationTx와 같은 방식) */
  private async runTx<T>(fn: (tx: Db) => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.prisma.$transaction(fn);
      } catch (e) {
        if (!isRetryableTxError(e) || attempt >= TX_CONFLICT_MAX_ATTEMPTS) throw e;
        this.logger.warn(`팀 역할 트랜잭션이 교착으로 취소되어 다시 실행합니다 (${attempt}번째)`);
      }
    }
  }

  private roleNotFound(): AppException {
    return new AppException('NOT_FOUND', '팀 역할을 찾을 수 없어요.');
  }

  private memberNotFound(): AppException {
    return new AppException('NOT_FOUND', '팀원을 찾을 수 없어요.');
  }
}
