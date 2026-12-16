// 납품 회차 의견. 시안 의견(drafts/draft-review.service.ts 의견 부분)과 같은 규칙을 회차에 둔다.
//
// [공개]  공개 범위를 고르지 않는다: 의견은 그 회차를 볼 수 있는 프로젝트 참여자(팀·광고주) 모두에게 보인다 (시안 의견과 같음)
//
// [어느 회차에]  볼 수 있는 회차면 쓸 수 있다 (requireDelivery 'VIEW' + write).
//   광고주는 납품한 회차(PREPARING·DISCARDED가 아닌 회차)만 보이므로 그 회차에만 쓴다 (숨긴 회차는 404).
//   폐기한 회차(DISCARDED)는 쓰지 않기로 정리한 기록이라 의견을 남기거나 지울 수 없다 (409, 보관된 시안 묶음과 같은 규칙).
//   보관·종료된 프로젝트는 409 PROJECT_ARCHIVED·PROJECT_CLOSED, 조회는 된다.
//
// [알림]  의견 작성은 활동 기록(delivery_comment.created, 본문 없이)을 남기고 그 기록으로 앱 안 알림이 간다 (메일은 없다, 시안 의견과 같음).
//   광고주에게는 payload.shared가 true인 것(남길 때 광고주가 볼 수 있던 회차의 의견)만 보인다
//   (activities/activity-visibility.ts isClientVisible). 준비 중인 회차의 의견은 광고주에게 알리지 않는다.
import { Injectable } from '@nestjs/common';
import { DeliveryStatus } from '../../generated/prisma/client';
import { newPublicId } from '../../core/common/utils/crypto';
import { AppException } from '../../core/errors';
import { PrismaService } from '../../core/infra/prisma/prisma.service';
import { ActivityLogService } from '../activities/activity-log.service';
import { PERSON_REF_SELECT } from '../projects/project.model';
import { DeliveryCommentView, toDeliveryCommentView } from './delivery.model';
import { CreateDeliveryCommentDto } from './delivery.schema';
import { CLIENT_HIDDEN_STATUSES, DeliveryService } from './delivery.service';

// 응답에 쓰는 관계: 쓴 사람은 이름만 (의견 수만큼 프로필 사진 BLOB을 읽지 않게), 파일은 public id만
const COMMENT_INCLUDE = {
  author: { select: PERSON_REF_SELECT },
  file: { select: { publicId: true } },
} as const;

/** 폐기한 회차의 의견은 정리된 기록으로 둔다 (남기기·지우기 모두 409) */
function assertNotDiscarded(status: DeliveryStatus): void {
  if (status === 'DISCARDED') {
    throw new AppException(
      'INVALID_DELIVERY_STATE',
      '폐기한 회차에는 의견을 남기거나 지울 수 없어요.',
    );
  }
}

@Injectable()
export class DeliveryCommentService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly deliveries: DeliveryService,
    private readonly activity: ActivityLogService,
  ) {}

  /** 의견 목록 (오래된 순). 최소 권한 참여자 (광고주는 납품한 회차에서만, 회차를 볼 수 있으면 의견도 다 본다) */
  async list(userId: bigint, did: string): Promise<DeliveryCommentView[]> {
    const { delivery } = await this.deliveries.requireDelivery(userId, did, 'VIEW');
    const comments = await this.prisma.deliveryComment.findMany({
      where: { deliveryId: delivery.id, deletedAt: null },
      include: COMMENT_INCLUDE,
      orderBy: { createdAt: 'asc' },
    });
    return comments.map(toDeliveryCommentView);
  }

  /**
   * 의견 남기기. 최소 권한 참여자. fileId는 이 회차에 지금 있는(지우지 않은) 파일이어야 한다.
   * 실패: 400 VALIDATION_FAILED (이 회차의 파일이 아님), 403 FORBIDDEN, 404,
   *       409 PROJECT_ARCHIVED · PROJECT_CLOSED · INVALID_DELIVERY_STATE (폐기한 회차)
   */
  async create(
    userId: bigint,
    did: string,
    dto: CreateDeliveryCommentDto,
  ): Promise<DeliveryCommentView> {
    const { delivery } = await this.deliveries.requireDelivery(userId, did, 'VIEW', {
      write: true,
    });
    // 권한(403) 뒤에 본다 (404 → 403 → 409)
    assertNotDiscarded(delivery.status);
    // 다른 회차·지운 파일을 가리키는 의견이 남으면 화면에서 어느 파일에 대한 의견인지 보여 줄 수 없다
    let fileId: bigint | null = null;
    if (dto.fileId) {
      const file = await this.prisma.file.findFirst({
        where: { publicId: dto.fileId, deliveryId: delivery.id, deletedAt: null },
        select: { id: true },
      });
      if (!file) {
        throw new AppException('VALIDATION_FAILED', '이 회차에 있는 파일만 고를 수 있어요.');
      }
      fileId = file.id;
    }
    const comment = await this.prisma.$transaction(async (tx) => {
      // 폐기·납품과 겹치면 바뀐 상태로 다시 확인한다 (delivery.service.ts의 회차 행 잠금과 같은 행).
      // 공유 잠금: 외래 키 확인이 어차피 이 행에 거는 잠금이라 새 교착 경로가 없고, 의견끼리는 서로 기다리지 않는다
      const [locked] = await tx.$queryRaw<{ status: DeliveryStatus }[]>`
        SELECT status FROM deliveries WHERE id = ${delivery.id} FOR SHARE`;
      assertNotDiscarded(locked.status);
      const created = await tx.deliveryComment.create({
        data: {
          publicId: newPublicId(),
          deliveryId: delivery.id,
          authorId: userId,
          body: dto.body,
          fileId,
        },
        include: COMMENT_INCLUDE,
      });
      await this.activity.record(tx, {
        workspaceId: delivery.project.workspaceId,
        projectId: delivery.projectId,
        actorId: userId,
        action: 'delivery_comment.created',
        targetType: 'delivery_comment',
        targetId: created.id,
        // 본문은 넣지 않는다: 의견은 지울 수 있는데 기록·알림에 본문이 남으면 지운 뒤에도 보인다 (시안 의견과 같음)
        payload: {
          deliveryId: delivery.publicId,
          title: delivery.title,
          round: delivery.round,
          commentId: created.publicId,
          fileId: dto.fileId ?? null,
          // 광고주에게 보이는 의견인지 (activity-visibility.ts isClientVisible). 광고주가 볼 수 없는 회차(준비 중)의
          // 의견은 광고주에게 알리지 않는다. 납품한 뒤에는 의견 목록에서 보인다
          shared: !CLIENT_HIDDEN_STATUSES.includes(locked.status),
        },
      });
      return created;
    });
    return toDeliveryCommentView(comment);
  }

  /** 의견 삭제 (소프트). 쓴 사람만. 실패: 404 (없음·남의 의견), 409 (보관·종료된 프로젝트, 폐기한 회차) */
  async remove(userId: bigint, cid: string): Promise<void> {
    const comment = await this.prisma.deliveryComment.findFirst({
      where: { publicId: cid, deletedAt: null },
      include: { delivery: { select: { publicId: true } } },
    });
    // 남의 의견도 "없음"으로 응답해 존재 여부를 알려주지 않는다
    if (!comment || comment.authorId !== userId) {
      throw new AppException('NOT_FOUND', '의견을 찾을 수 없어요.');
    }
    // 그 사이 프로젝트에서 빠졌거나 회차가 숨겨졌으면 지우지 못하게 권한을 다시 본다
    const { delivery } = await this.deliveries.requireDelivery(
      userId,
      comment.delivery.publicId,
      'VIEW',
      { write: true },
    );
    assertNotDiscarded(delivery.status);
    // 같은 순간 폐기된 회차의 의견을 지우지 않게 잠그고 다시 본다 (create와 같은 이유)
    await this.prisma.$transaction(async (tx) => {
      const [locked] = await tx.$queryRaw<{ status: DeliveryStatus }[]>`
        SELECT status FROM deliveries WHERE id = ${delivery.id} FOR SHARE`;
      assertNotDiscarded(locked.status);
      await tx.deliveryComment.update({
        where: { id: comment.id },
        data: { deletedAt: new Date() },
      });
    });
  }
}
