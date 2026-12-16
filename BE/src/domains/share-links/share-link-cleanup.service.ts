// 공유 대상의 상태가 "공유하면 안 되는 상태"로 바뀔 때, 그 대상의 살아 있는 공유 링크를 같은 트랜잭션에서 취소한다.
// (보낸 초대를 정리하는 invitation-cleanup.service.ts와 같은 방식)
//
// [언제]
//   납품 회차가 수정 요청(REVISION_REQUESTED)됨 → delivery.service.ts decide()
//   공유 링크는 납품한 회차(SENT·ACCEPTED)만 만들 수 있다(share-link.service.ts). 수정 요청된 회차는 광고주가
//   "고쳐 달라"고 한 결과물이라, 이미 밖으로 보낸 링크도 그 결과물을 계속 보여주면 안 된다.
//   시안 버전의 승인이 취소됨(APPROVED → IN_REVIEW) → draft-review.service.ts unapprove()
//   시안 버전은 승인(APPROVED)된 버전만 공유할 수 있다. MANAGER가 승인을 취소하면 그 버전은 더 이상 합의된 결과물이 아니므로
//   이미 보낸 링크도 거둔다(revokedReason: DRAFT_APPROVAL_REVOKED). 취소하지 않으면 나중에 같은 버전이 다시 승인됐을 때
//   예전 링크가 되살아나 열린다.
//
// [왜 열람 시점 확인과 둘 다 하나?]
//   열람 시점 확인만 있으면 링크 목록의 active가 계속 true로 보여 제작자 팀이 "아직 열리는 링크"로 오해한다.
//   취소 처리만 있으면 수정 요청과 거의 같은 순간에 만들어진 링크나, 앞으로 취소 처리를 빠뜨린 상태 변경 경로가 생겼을 때 놓친다.
//   그래서 상태가 바뀔 때 취소(목록·활동 기록에 남음) + 열람할 때 다시 확인(빠진 경우까지 막음)을 같이 한다.
//
// [활동 기록]  share_link.revoked (팀 내부). payload.reason으로 사람이 직접 취소한 것과 구분한다.
//   actor는 상태를 바꾼 사람(수정 요청한 광고주, 승인을 취소한 MANAGER)이다.
import { Injectable } from '@nestjs/common';
import { Db } from '../../core/infra/prisma/prisma.service';
import { ActivityLogService } from '../activities/activity-log.service';
import { ShareLinkRevokeReason } from './share-link.model';

/** 취소를 기록할 곳과 이유 (활동 기록의 워크스페이스·프로젝트·행위자) */
type RevokeContext = {
  workspaceId: bigint;
  projectId: bigint;
  actorId: bigint;
  reason: ShareLinkRevokeReason;
};

@Injectable()
export class ShareLinkCleanupService {
  constructor(private readonly activity: ActivityLogService) {}

  /**
   * 납품 회차의 살아 있는(취소되지 않은) 공유 링크를 모두 취소한다. 반드시 상태를 바꾸는 트랜잭션 안에서 부른다.
   * @returns 취소한 링크 수
   */
  async revokeForDelivery(tx: Db, params: RevokeContext & { deliveryId: bigint }): Promise<number> {
    // 행을 잠그고 읽는다. 같은 순간 사람이 직접 취소한 링크(share-link.service.ts revoke)가 있으면
    // 그쪽이 끝난 뒤의 값을 보므로 이미 취소된 링크를 다시 취소하거나 활동 기록을 두 번 남기지 않는다
    const links = await tx.$queryRaw<{ id: bigint; public_id: string }[]>`
      SELECT id, public_id FROM share_links
      WHERE delivery_id = ${params.deliveryId} AND revoked_at IS NULL
      FOR UPDATE`;
    return this.revokeLocked(tx, links, params);
  }

  /**
   * 시안 버전의 살아 있는 공유 링크를 모두 취소한다 (승인 취소). 반드시 상태를 바꾸는 트랜잭션 안에서 부른다.
   * 잠금·기록 방식은 revokeForDelivery와 같다.
   * @returns 취소한 링크 수
   */
  async revokeForDraftVersion(
    tx: Db,
    params: RevokeContext & { draftVersionId: bigint },
  ): Promise<number> {
    const links = await tx.$queryRaw<{ id: bigint; public_id: string }[]>`
      SELECT id, public_id FROM share_links
      WHERE draft_version_id = ${params.draftVersionId} AND revoked_at IS NULL
      FOR UPDATE`;
    return this.revokeLocked(tx, links, params);
  }

  /** 잠가 둔 링크 행들을 취소하고 링크마다 share_link.revoked를 남긴다 (revokeForDelivery·revokeForDraftVersion 공통) */
  private async revokeLocked(
    tx: Db,
    links: { id: bigint; public_id: string }[],
    params: RevokeContext,
  ): Promise<number> {
    if (links.length === 0) return 0;
    await tx.shareLink.updateMany({
      where: { id: { in: links.map((l) => l.id) } },
      data: { revokedAt: new Date(), revokedReason: params.reason },
    });
    await this.activity.recordMany(
      tx,
      links.map((l) => ({
        workspaceId: params.workspaceId,
        projectId: params.projectId,
        actorId: params.actorId,
        action: 'share_link.revoked',
        targetType: 'share_link',
        targetId: l.id,
        payload: { shareLinkId: l.public_id, reason: params.reason },
      })),
    );
    return links.length;
  }
}
