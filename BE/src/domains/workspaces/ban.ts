// 작업실 차단(workspace_bans)과 초대 링크(workspace_invite_links)의 규칙. 차단 확인은 이메일·UID 초대 수락
// (invitations/invitation.service.ts acceptInTx)과 초대 링크로 들어오기(invite-link.service.ts join)가 함께 쓴다.
// 링크를 쓸 수 있는지는 DB를 보지 않는 순수 함수(inviteLinkGoneReason)로 두어 단위 테스트한다 (ban.spec.ts)
import { AppException } from '../../core/errors';
import { Db } from '../../core/infra/prisma/prisma.service';

/** 이 작업실에서 차단된 사람이면 403 BANNED_FROM_WORKSPACE. 부르는 쪽이 작업실 행을 잠근 뒤 불러야 차단과 순서가 정해진다 */
export async function assertNotBanned(tx: Db, workspaceId: bigint, userId: bigint): Promise<void> {
  const ban = await tx.workspaceBan.findUnique({
    where: { workspaceId_userId: { workspaceId, userId } },
    select: { id: true },
  });
  if (ban) throw new AppException('BANNED_FROM_WORKSPACE', '이 작업실에 들어갈 수 없어요.');
}

export type InviteLinkGoneReason = 'revoked' | 'expired' | 'used_up';

/**
 * 초대 링크를 지금 쓸 수 없는 이유 (쓸 수 있으면 null). 취소 → 기한 → 횟수 순으로 본다
 * (취소한 링크는 기한·횟수와 상관없이 취소로 보이는 편이 덜 헷갈린다)
 */
export function inviteLinkGoneReason(
  link: { revokedAt: Date | null; expiresAt: Date | null; maxUses: number | null; uses: number },
  now: Date,
): InviteLinkGoneReason | null {
  if (link.revokedAt) return 'revoked';
  if (link.expiresAt && link.expiresAt <= now) return 'expired';
  if (link.maxUses !== null && link.uses >= link.maxUses) return 'used_up';
  return null;
}
