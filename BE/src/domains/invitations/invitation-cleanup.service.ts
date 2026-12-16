// 초대 권한을 잃은 사람이 보낸 대기 중 초대를 정리(REVOKED)하는 서비스.
//
// [왜 정리하나?]
//   초대는 7일 동안 유효하다. 멤버가 내보내지거나 나가거나 MEMBER로 강등된 뒤에도, 그 사람이 직전에 보낸 초대
//   (MANAGER 역할 초대 포함)는 그대로 수락할 수 있었다. 지금은 초대할 수 없는 사람이 보낸 초대가 남지 않도록,
//   권한을 잃는 변경과 "같은 트랜잭션"에서 함께 취소한다. (변경은 됐는데 초대는 남는 중간 상태가 없게)
//
// [호출하는 곳]  (사유 값은 invitation-rules.ts의 InviterRevokeReason)
//   workspace.service.ts  removeMember        내보내기·나가기 → 이 워크스페이스의 모든 초대
//                         changeMemberRole    MEMBER로 강등 → 워크스페이스 초대 + 담당이 아닌 프로젝트의 광고주 초대
//                         transferOwnership   OWNER 넘기고 나가기·MEMBER로 내려가기 → 위와 같은 규칙
//   project.service.ts    removeAssignee      MEMBER인 담당자 해제 → 그 프로젝트의 광고주 초대
//   user.service.ts       withdraw            회원 탈퇴 → 모든 워크스페이스의 초대
//   (받는 사람 쪽 정리, revokeReceivedBy)       사유 값은 invitation-rules.ts의 InviteeRevokeReason
//   auth.service.ts       confirmEmailChange  이메일 변경 → 나에게 온 UID 초대 (옛 주소에 묶여 수락할 수 없게 됨)
//   user.service.ts       withdraw            회원 탈퇴 → 나에게 온 UID 초대 (그 계정만 수락할 수 있음)
//
// [만료된 초대는 건드리지 않는다]
//   만료 시각이 지난 초대는 이미 수락할 수 없고, 목록에서 EXPIRED로 보인다. REVOKED로 바꾸면 이력이 달라지므로 그대로 둔다.
import { Injectable } from '@nestjs/common';
import { Prisma } from '../../generated/prisma/client';
import { Db } from '../../core/infra/prisma/prisma.service';
import { ActivityLogService } from '../activities/activity-log.service';
import {
  InvitationRevokeReason,
  InviteeRevokeReason,
  InviterRevokeReason,
} from './invitation-rules';
import { inviteePayload } from './invitation.model';

export interface RevokeSentByInput {
  inviterId: bigint; // 초대를 보낸 사람 (invitations.invited_by)
  actorId: bigint; // 활동 기록에 남을 "누가" (내보낸 OWNER, 나간 본인, 탈퇴한 본인 등)
  reason: InviterRevokeReason;
  scope: Prisma.InvitationWhereInput; // 정리할 범위 (워크스페이스·프로젝트·종류). {}면 모든 워크스페이스
}

@Injectable()
export class InvitationCleanupService {
  constructor(private readonly activity: ActivityLogService) {}

  /**
   * inviterId가 보낸 대기 중(만료 전) 초대 중 scope에 맞는 것을 REVOKED로 바꾸고, 한 건마다 invitation.revoked를 기록한다.
   * 반드시 권한을 바꾸는 트랜잭션(tx) 안에서 호출한다. 정리한 건수를 돌려준다.
   *
   * [후보를 고른 뒤 FOR UPDATE로 다시 확인하는 이유]
   *   후보를 읽은 뒤 바꾸기 전에, 같은 초대의 수락·거절·취소가 먼저 커밋될 수 있다.
   *   그대로 바꾸면 이미 ACCEPTED가 된 초대를 REVOKED로 덮어쓰거나, 실제로는 바뀌지 않은 초대를 "취소됨"으로 기록하게 된다.
   *   잠금 읽기(FOR UPDATE)는 스냅샷이 아니라 지금 커밋된 값을 읽으므로, 잠근 뒤에도 PENDING인 것만 바꾸고 기록한다.
   *   잠근 행은 이 트랜잭션이 끝날 때까지 다른 수락·취소가 바꾸지 못한다.
   *
   * [잠금 순서]
   *   호출하는 쪽이 이미 워크스페이스 행을 잠근 상태(멤버 변경·탈퇴)이거나 공유 잠금을 잡은 상태(담당자 해제)다.
   *   초대를 바꾸는 다른 경로(발송·수락·거절·취소, invitation.service.ts)도 워크스페이스 행을 먼저 잡고 초대 행을
   *   잠그므로 "워크스페이스 행 → 초대 행" 순서가 같아 서로 엇갈려 기다리지 않는다.
   */
  async revokeSentBy(tx: Db, input: RevokeSentByInput): Promise<number> {
    return this.revokePending(
      tx,
      { AND: [input.scope, { invitedById: input.inviterId }] },
      input.actorId,
      input.reason,
    );
  }

  /**
   * userId에게 온 대기 중(만료 전) UID 초대를 REVOKED로 바꾸고, 한 건마다 invitation.revoked를 기록한다 (actor는 받는 사람 본인).
   * 이메일 변경·탈퇴 트랜잭션 안에서, 사용자 행을 잠근 뒤 호출한다. 정리한 건수를 돌려준다.
   *
   * [만료된 초대를 빼고, 활동 기록을 남기는 이유]
   *   만료된 초대도 DB 상태는 PENDING이라, 조건 없이 바꾸면 초대한 쪽 목록에서 EXPIRED였던 옛 초대가 "취소됨"으로 바뀐다.
   *   또 기록 없이 바꾸면 누가 왜 취소했는지 남지 않는다. 직접 취소와 같은 action으로 남겨 프론트가 같은 문구("초대를 취소했어요")를
   *   쓰게 하고, 이메일 변경·탈퇴 여부는 reason에만 남긴다 (화면 문구로 초대한 쪽에 드러내지 않는다).
   *
   * [잠금 순서: 사용자 행 → 초대 행]
   *   수락·거절은 워크스페이스 행 → 받는 사람의 사용자 행 → 초대 행 순서로, 직접 취소는 워크스페이스 행 → 초대 행으로 잡는다.
   *   여기서는 사용자 행을 쥔 채 초대 행만 잠그므로 어느 쪽과도 순서가 엇갈리지 않는다.
   */
  async revokeReceivedBy(
    tx: Db,
    input: { inviteeId: bigint; reason: InviteeRevokeReason },
  ): Promise<number> {
    return this.revokePending(
      tx,
      { inviteeUserId: input.inviteeId },
      input.inviteeId,
      input.reason,
    );
  }

  /** where에 맞는 대기 중(만료 전) 초대를 잠근 뒤 REVOKED로 바꾸고 기록한다 (revokeSentBy의 [후보를 고른 뒤...] 참고) */
  private async revokePending(
    tx: Db,
    where: Prisma.InvitationWhereInput,
    actorId: bigint,
    reason: InvitationRevokeReason,
  ): Promise<number> {
    const now = new Date();
    const candidates = await tx.invitation.findMany({
      where: { AND: [where, { status: 'PENDING', expiresAt: { gt: now } }] },
      // invitee: 활동 기록의 받는 사람 칸 (UID 초대는 이메일 대신 uid, invitation.model.ts inviteePayload)
      select: {
        id: true,
        workspaceId: true,
        projectId: true,
        email: true,
        invitee: { select: { uid: true } },
      },
    });
    if (candidates.length === 0) return 0;

    // Prisma.join: 배열을 "?, ?, ?" 자리 표시자로 펼친다 (값은 SQL에 직접 들어가지 않는다)
    const locked = await tx.$queryRaw<{ id: bigint }[]>`
      SELECT id FROM invitations
      WHERE id IN (${Prisma.join(candidates.map((c) => c.id))}) AND status = 'PENDING'
      ORDER BY id
      FOR UPDATE`;
    const lockedIds = new Set(locked.map((r) => BigInt(r.id)));
    const targets = candidates.filter((c) => lockedIds.has(c.id));
    if (targets.length === 0) return 0;

    await tx.invitation.updateMany({
      where: { id: { in: targets.map((t) => t.id) }, status: 'PENDING' },
      data: { status: 'REVOKED' },
    });
    // 직접 취소(invitation.revoked)와 같은 action으로 남겨 프론트가 같은 문구를 쓰고, reason으로 자동 정리임을 구분한다.
    // 광고주 초대는 projectId를 같이 넣어 프로젝트 활동 기록에도 보이게 한다 (광고주에게는 보이지 않는 팀 내부 활동)
    await this.activity.recordMany(
      tx,
      targets.map((t) => ({
        workspaceId: t.workspaceId,
        projectId: t.projectId ?? undefined,
        actorId,
        action: 'invitation.revoked',
        targetType: 'invitation',
        targetId: t.id,
        payload: { ...inviteePayload(t), reason },
      })),
    );
    return targets.length;
  }
}
