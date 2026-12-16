// 납품. 승인된 시안을 기준으로 촬영·편집한 결과물을 회차 단위로 광고주에게 전달한다. (3차)
//
// [회차 상태 흐름]  (deliveries.status)
//   PREPARING ──납품(제작자)──▶ SENT ──수령 확인(광고주)──▶ ACCEPTED
//       │                         ├──기한까지 응답 없음(시스템)──▶ ACCEPTED (auto_accepted, delivery-reminder.service.ts)
//       │                         ├──결정할 광고주가 남지 않음(MANAGER가 닫음)──▶ ACCEPTED (아래 [광고주가 남지 않은 회차 닫기])
//       │                         └──수정 요청(광고주)──▶ REVISION_REQUESTED → 제작자가 다음 회차를 만든다
//       └──폐기(제작자)──▶ DISCARDED (파일은 소프트 삭제, 광고주에게는 처음부터 없던 회차)
//   진행 중인 회차(PREPARING·SENT)가 있으면 새 회차를 만들 수 없다. 회차 번호는 1, 2, 3 ...
//   폐기한 회차도 번호를 차지한다 (행을 지우지 않고 남겨 두므로). 그래서 폐기 뒤 새 회차는 다음 번호가 된다.
//
// [프로젝트 상태 자동 전이] (project.service.ts의 systemTransition)
//   첫 회차 만들기 APPROVED → PRODUCTION / 납품 → DELIVERED / 수정 요청 DELIVERED → PRODUCTION
//
// [종료(CLOSED)된 프로젝트]
//   CLOSED에서는 나가는 전이가 없다 (project-status.ts). 그래서 종료된 프로젝트에서 회차를 열거나(생성·납품)
//   수정 요청을 받으면, 다음 회차를 만들 수도 없고 프로젝트를 되돌릴 수도 없는 상태로 멈춘다. 이를 두 규칙으로 막는다:
//     1) 진행 중인 회차(PREPARING·SENT)가 있으면 프로젝트를 종료할 수 없다 (project.service.ts changeStatus, 409)
//     2) 종료된 프로젝트에서는 새 회차를 만들지 않는다 (create, 409 INVALID_DELIVERY_STATE).
//        생성과 종료는 같은 프로젝트 행을 잠그므로 둘의 순서가 정확히 정해진다.
//   두 규칙이 함께 지켜지면 종료된 프로젝트에는 진행 중인 회차가 없다. 그래서 납품(send)·수정 요청(decide)은
//   프로젝트가 종료됐는지 따로 보지 않는다 (그 회차가 PREPARING·SENT인 동안에는 프로젝트를 종료할 수 없다).
//
// [공개 범위]
//   광고주에게는 납품한(PREPARING·DISCARDED가 아닌) 회차와 그 파일만 보인다. (file.service.ts의 다운로드 권한도 같은 규칙)
//
// [수령 확인 리마인더·자동 확정]  delivery-reminder.service.ts
//   납품할 때 자동 확정 기한(auto_accept_at = 납품 + DELIVERY_AUTO_ACCEPT_DAYS)을 정하고 납품 메일에 함께 알린다.
//
// [알림 메일]  납품 알림(광고주), 광고주의 수령 확인·수정 요청 알림(제작자 팀: 회차를 만든 사람·납품한 사람·담당자,
//   아무도 없으면 OWNER·MANAGER. delivery-reminder.service.ts teamRecipientIds)
//   요청 안에서 보내지 않는다. 상태를 바꾸는 트랜잭션 안에서 받는 사람마다 알림 대기열(notice_outbox)에 쓰고,
//   커밋된 뒤 납품 알림 큐(DELIVERY_NOTICE_QUEUE)에 넣는다 (delivery-reminder.service.ts record·relay).
//   API 응답은 상태가 저장되는 대로 나가고(메일 서버가 느려도 기다리지 않는다), 메일 서버가 잠깐 안 되면 워커가 다시 시도한다.
//   받는 사람 자격(정상 계정·탈퇴하지 않음·이메일 인증, 광고주이거나 지금도 이 프로젝트를 다룰 수 있는 제작자)과
//   메일 문구(회차·프로젝트 제목, 광고주가 쓴 내용)는 워커가 보내기 직전에 그때의 DB로 정한다 (리마인더와 같은 규칙).
//   큐에 넣지 못해도(Redis 장애) 납품·결정은 그대로 성공한다: 알림은 대기열 행으로 커밋돼 있어, Redis가 돌아오면 대기열 점검이 넣는다.
//   커밋에 실패한 시도는 대기열 행도 남기지 않으므로, 다시 시도한 요청의 알림과 섞이거나 그 알림을 가로채지 않는다.
//   자세한 이유는 delivery-reminder.service.ts 상단 [알림 대기열(outbox)을 거치는 이유]와 record 주석.
//
// [수정 요청과 공유 링크]  수정 요청하는 트랜잭션에서 그 회차의 공유 링크를 취소한다 (share-link-cleanup.service.ts)
//
// [파일 업로드]
//   영상이 있어 최대 DELIVERY_FILE_MAX_BYTES(기본 500MB)까지 받는다. 메모리 대신 임시 파일로 받고
//   (domains/deliveries/delivery-upload.ts), 이 서비스가 회차 행을 잠근 채 PREPARING인지 확인하고 기록한다.
//   그래서 "납품" 버튼과 업로드가 동시에 와도, 납품한 회차에 파일이 끼어드는 일이 없다.
//
// [준비 중 회차의 수정·폐기]  (update, discard)
//   광고주에게 보이기 전(PREPARING)의 실수를 바로잡는 동작이라 PREPARING일 때만 된다. 회차 행을 잠그고 상태를 확인하므로
//   같은 회차의 납품(send)·파일 추가와 동시에 와도 먼저 잠근 쪽이 끝난 뒤의 상태로 판단한다 (send가 먼저면 409).
//   폐기는 행을 지우지 않고 DISCARDED로 남긴다: 파일 행(외래 키)·활동 기록이 가리키는 회차가 그대로 남아,
//   소프트 삭제한 파일을 나중에 확인·복구할 수 있다. DISCARDED는 진행 중 상태가 아니라서 바로 새 회차를 만들 수 있다.
//   활동 기록(delivery.updated·delivery.discarded)은 팀 내부용이다 (광고주는 이 회차를 본 적이 없다).
//
// [광고주가 남지 않은 회차 닫기]  (close, POST /deliveries/:did/close)
//   납품(SENT)한 회차는 광고주가 응답하거나 자동 확정될 때까지 열려 있고, 그동안 새 회차도 프로젝트 종료도 막힌다.
//   그런데 프로젝트의 광고주가 모두 제외·탈퇴했고 자동 확정이 꺼져 있으면(기한 없음) 그 회차를 끝낼 사람이 없어 영영 멈춘다.
//   그래서 "응답할 수 있는 광고주가 한 명도 남지 않은" 회차에 한해 MANAGER가 닫을 수 있게 했다. 결과는 자동 확정과 같은
//   ACCEPTED라(광고주가 결정하지 않았으므로 decidedBy는 비움) 다음 회차·프로젝트 종료가 다른 확정과 똑같이 이어진다.
//   응답할 수 있는 광고주가 한 명이라도 있으면 409: 광고주의 결정을 팀이 대신하지 않는다 (그 광고주가 결정하거나 자동 확정을 기다린다).
//
// [보관된 프로젝트] (access.service.ts 상단 주석)
//   회차 생성·수정·폐기·파일 추가·납품·광고주의 수정 요청은 409 PROJECT_ARCHIVED. 조회와 광고주의 수령 확인은 된다.
//   광고주가 남지 않은 회차 닫기도 된다 (수령 확인·자동 확정을 대신하는 마무리 기록이라 같은 쪽으로 둔다, close 주석).
//
// [광고주에게 보이는 설명(note)과 팀 전용 메모(internalNote)]
//   note는 납품하면 광고주의 회차 화면과 공유 페이지에 보이는 설명이다. 준비 중에 팀끼리 적은 메모가 납품과 함께 광고주에게
//   나가지 않도록 팀 전용 메모(internalNote)를 따로 둔다. 광고주가 받는 응답에는 이 필드가 없다 (view의 audience, delivery.model.ts).
//   note·제목은 준비 중에만 바꿀 수 있고(광고주가 본 내용이 납품 뒤 바뀌지 않게), 팀 전용 메모는 납품 뒤에도 바꿀 수 있다 (update).
//
// [같은 요청을 다시 보내면]  (두 번 누름, 응답을 받기 전에 연결이 끊겨 다시 보냄)
//   원하는 결과가 이미 이뤄졌으면 오류 대신 지금 회차를 돌려준다:
//     수령 확인 : 같은 광고주가 같은 메모로 이미 수령 확인한 회차 → 200
//     수정 요청 : 같은 광고주가 같은 내용으로 이미 수정 요청한 회차 → 200
//     폐기      : 이미 폐기한 회차 → 204
//   다른 사람·다른 내용으로 이미 끝난 회차는 409로, 무엇이 먼저 일어났는지 알린다 ("이미 수령 확인된 회차입니다" 등).
//   다시 보낸 요청은 활동 기록·알림을 다시 남기지 않는다 (처음 요청이 이미 남겼다).
//
// 상태 변경은 "지금 상태가 X일 때만" 바꾸는 조건부 update로 처리해, 동시에 눌러도 한쪽만 성공한다.
import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DeliveryStatus, Prisma, ProjectStatus } from '../../generated/prisma/client';
import { newPublicId } from '../../core/common/utils/crypto';
import { Env } from '../../core/config/env.validation';
import { AppException } from '../../core/errors';
import { PrismaService } from '../../core/infra/prisma/prisma.service';
import { DeliveryView, toDeliveryView } from './delivery.model';
import { autoAcceptAtFor } from './delivery-reminder';
import { DeliveryReminderService, eligibleClientWhere } from './delivery-reminder.service';
import { FileView, toFileView } from '../files/file.model';
import {
  AcceptDeliveryDto,
  CreateDeliveryDto,
  RequestRevisionDto,
  SendDeliveryDto,
  UpdateDeliveryDto,
} from './delivery.schema';
import {
  AccessService,
  assertNotArchived,
  ProjectAccess,
  ProjectAccessOptions,
  projectNotFound,
} from '../workspaces/access.service';
import { ActivityLogService } from '../activities/activity-log.service';
import { asResourceNotFound, isClientOnly } from '../drafts/draft.service';
import { FileService } from '../files/file.service';
import { ProjectService } from '../projects/project.service';
import { PERSON_REF_SELECT } from '../projects/project.model';
import { ShareLinkCleanupService } from '../share-links/share-link-cleanup.service';
import { truncateCodePoints } from '../../core/common/utils/max-code-points';

// 만든·납품한·응답한 사람, 파일을 올린 사람은 응답에 이름만 쓰므로 필요한 열만 읽는다 (project.model.ts PERSON_REF_SELECT)
const DELIVERY_INCLUDE = {
  createdBy: { select: PERSON_REF_SELECT },
  sentBy: { select: PERSON_REF_SELECT },
  decidedBy: { select: PERSON_REF_SELECT },
  files: {
    where: { deletedAt: null },
    include: { uploadedBy: { select: PERSON_REF_SELECT } },
    orderBy: { createdAt: 'asc' },
  },
} satisfies Prisma.DeliveryInclude;

// 납품을 시작할 수 있는 프로젝트 상태 (시안 승인 이후). 그 전이면 상태를 먼저 진행해야 한다
const DELIVERABLE_PROJECT_STATUSES: ProjectStatus[] = ['APPROVED', 'PRODUCTION', 'DELIVERED'];
// 진행 중인 회차 = 새 회차를 막는 상태 (폐기한 회차는 진행 중이 아니다)
const OPEN_STATUSES: DeliveryStatus[] = ['PREPARING', 'SENT'];
// 광고주에게 보이지 않는 상태: 준비 중, 납품하지 않고 폐기함
export const CLIENT_HIDDEN_STATUSES: DeliveryStatus[] = ['PREPARING', 'DISCARDED'];

/** 회차가 없거나 볼 수 없을 때의 404 (없는 ID, 참여자가 아닌 프로젝트, 광고주에게 숨긴 회차 모두 같은 응답) */
const deliveryNotFound = () => new AppException('NOT_FOUND', '납품을 찾을 수 없어요.');

/**
 * 새 회차를 만들 수 있는 프로젝트 상태인지. 아니면 409 INVALID_DELIVERY_STATE.
 * 문구는 상태에 맞게 고른다: 종료(CLOSED)된 프로젝트에 "승인된 뒤에 납품할 수 있다"고 안내하면, 이미 승인·납품을 거쳐
 * 끝난 프로젝트인데도 승인이 빠진 것처럼 읽힌다. 종료는 되돌릴 수 없는 상태라(project-status.ts) 따로 알린다.
 * 트랜잭션 밖의 빠른 확인과 잠근 뒤의 재확인(create)이 같은 함수를 써서 두 시점의 문구가 어긋나지 않게 한다.
 */
function assertDeliverableProject(status: ProjectStatus): void {
  if (DELIVERABLE_PROJECT_STATUSES.includes(status)) return;
  throw new AppException(
    'INVALID_DELIVERY_STATE',
    status === 'CLOSED'
      ? '종료된 프로젝트에는 새 회차를 만들 수 없어요.'
      : '시안이 승인된 뒤(APPROVED 이후)에 납품할 수 있어요.',
  );
}

/**
 * 준비 중(PREPARING)인 회차가 아니면 409. 메시지는 동작마다 다르게 (기본: 파일 추가)
 * 클래스 밖에 두는 이유: 파일 추가는 본문을 받기 전의 가드(delivery-upload.ts DeliveryUploadGuard)와
 * 본문을 받은 뒤의 서비스(addFile)가 같은 확인을 두 번 한다. 같은 함수를 써야 두 시점의 오류 코드·문구가 어긋나지 않는다.
 */
export function assertPreparing(
  status: DeliveryStatus | undefined,
  message = '준비 중인 회차에만 파일을 추가할 수 있어요. (이미 납품했거나 폐기한 회차)',
): asserts status is 'PREPARING' {
  if (status !== 'PREPARING') throw new AppException('INVALID_DELIVERY_STATE', message);
}

/**
 * 준비 중에만 되는 동작(제목·설명 수정, 폐기)을 준비 중이 아닌 회차에 요청했을 때의 안내.
 * 잠그고 읽은 지금 상태로 무엇이 먼저 일어났는지 알린다 (같은 회차의 납품과 겹쳐 진 쪽이 이유를 알 수 있게).
 * @param action "제목·설명을 수정", "폐기"처럼 "~할 수 없습니다" 앞에 오는 말
 */
export function notPreparingMessage(status: DeliveryStatus | undefined, action: string): string {
  if (status === 'DISCARDED') return `이미 폐기한 회차라 ${action}할 수 없어요.`;
  if (status === undefined || status === 'PREPARING') {
    return `준비 중인 회차만 ${action}할 수 있어요.`;
  }
  return `이미 납품한 회차라 ${action}할 수 없어요. (준비 중인 회차만 ${action}할 수 있어요)`;
}

/** 광고주의 결정·팀의 닫기가 진 회차의 지금 상태 (잠그고 읽은 값) */
interface DecidedRow {
  status: DeliveryStatus;
  decided_by: bigint | null;
  decision_note: string | null;
  auto_accepted: number | boolean; // MySQL TINYINT(1) → 0·1로 올 수 있다
}

/**
 * 확인을 기다리는(SENT) 회차가 아니라서 결정(수령 확인·수정 요청)·닫기를 할 수 없을 때의 안내.
 * 같은 회차의 다른 결정(다른 광고주의 응답, 자동 확정, 팀의 닫기)이 먼저 끝난 경우 무엇이 일어났는지 그대로 알린다.
 */
function alreadyDecidedMessage(row: DecidedRow | undefined): string {
  if (row?.status === 'REVISION_REQUESTED') return '이미 수정을 요청한 회차예요.';
  if (row?.status === 'ACCEPTED') {
    if (row.auto_accepted) return '기한이 지나 자동으로 수령 확인된 회차예요.';
    if (row.decided_by === null) return '응답할 광고주가 없어 제작팀이 닫은 회차예요.';
    return '이미 수령 확인된 회차예요.';
  }
  return '광고주의 수령 확인을 기다리는 회차가 아니에요.';
}

/** 권한 확인을 통과한 회차와 요청한 사람의 입장 */
export interface DeliveryAccess {
  delivery: Prisma.DeliveryGetPayload<{ include: { project: true } }>;
  access: ProjectAccess;
}

@Injectable()
export class DeliveryService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: AccessService,
    private readonly activity: ActivityLogService,
    private readonly projects: ProjectService,
    private readonly files: FileService,
    private readonly shareCleanup: ShareLinkCleanupService,
    private readonly notices: DeliveryReminderService, // 납품·결정 알림 메일 작업 (파일 상단 [알림 메일])
    private readonly config: ConfigService<Env, true>,
  ) {}

  // ---------- 제작자 팀 ----------

  /**
   * 새 납품 회차. 최소 권한 MANAGER·담당자
   * 실패: 409 INVALID_DELIVERY_STATE (승인 전·종료된 프로젝트, 진행 중인 회차가 있음), 409 PROJECT_ARCHIVED
   */
  async create(userId: bigint, pid: string, dto: CreateDeliveryDto): Promise<DeliveryView> {
    const { project } = await this.access.requireProject(userId, pid, 'EDIT', { write: true });
    assertDeliverableProject(project.status);
    const deliveryId = await this.prisma.$transaction(async (tx) => {
      // 동시에 두 번 눌러도 회차 번호가 겹치거나 진행 중 회차가 둘 생기지 않도록 프로젝트 행을 잠근다.
      // 같은 잠금 안에서 보관 여부도 다시 본다 (그 사이 보관됐으면 409, access.service.ts lockWritableProject)
      const locked = await this.access.lockWritableProject(tx, project);
      // 위의 상태 확인은 트랜잭션 밖에서 읽은 값이다. 그 사이 프로젝트가 종료(CLOSED)됐으면 잠근 값으로 다시 거절한다.
      // 프로젝트 종료(changeStatus)도 이 행을 먼저 잠그고 진행 중인 회차를 확인하므로, 둘의 순서가 정확히 정해진다
      assertDeliverableProject(locked.status);
      const last = await tx.delivery.findFirst({
        where: { projectId: project.id },
        orderBy: { round: 'desc' },
      });
      if (last && OPEN_STATUSES.includes(last.status)) {
        throw new AppException(
          'INVALID_DELIVERY_STATE',
          `진행 중인 납품 회차(${last.round}회차)가 있어요. 광고주가 확인한 뒤에 새 회차를 만들 수 있어요.`,
        );
      }
      const delivery = await tx.delivery.create({
        data: {
          publicId: newPublicId(),
          projectId: project.id,
          round: (last?.round ?? 0) + 1,
          title: dto.title,
          note: dto.note ?? null,
          internalNote: dto.internalNote ?? null,
          createdById: userId,
        },
      });
      await this.projects.systemTransition(
        tx,
        project,
        ['APPROVED'],
        'PRODUCTION',
        userId,
        'delivery.created',
      );
      await this.activity.record(tx, {
        workspaceId: project.workspaceId,
        projectId: project.id,
        actorId: userId,
        action: 'delivery.created',
        targetType: 'delivery',
        targetId: delivery.id,
        payload: { deliveryId: delivery.publicId, round: delivery.round, title: delivery.title },
      });
      return delivery.id;
    });
    return this.view(deliveryId, 'TEAM');
  }

  /**
   * 납품 파일 추가 (PREPARING 회차만). 최소 권한 MANAGER·담당자
   * file은 컨트롤러 앞단에서 임시 파일로 받은 것 (domains/deliveries/delivery-upload.ts)
   * 실패: 400 (file 없음), 409 INVALID_DELIVERY_STATE (이미 납품함), 409 PROJECT_ARCHIVED, 413, 415
   */
  async addFile(
    userId: bigint,
    did: string,
    file: { path: string; originalname: string; sha256?: string; crc32?: number } | undefined,
  ): Promise<FileView> {
    const { delivery } = await this.requireDelivery(userId, did, 'EDIT', { write: true });
    if (!file) throw new AppException('VALIDATION_FAILED', '올릴 파일을 골라 주세요.');
    assertPreparing(delivery.status);

    const stored = await this.files.storeDeliverable({
      project: delivery.project,
      path: file.path,
      originalName: file.originalname,
      sha256: file.sha256,
      crc32: file.crc32,
      uploadedById: userId,
    });
    try {
      const saved = await this.prisma.$transaction(async (tx) => {
        // 회차 행을 잠그고 다시 확인한다. 업로드 중에 납품됐다면 여기서 거절된다
        const [row] = await tx.$queryRaw<{ status: DeliveryStatus }[]>`
          SELECT status FROM deliveries WHERE id = ${delivery.id} FOR UPDATE`;
        assertPreparing(row?.status);
        // [잠금 순서: 회차 행 → 워크스페이스 행 → 프로젝트 행]  (납품·수정 요청과 같은 순서, access.service.ts lockWorkspaceShared)
        // 아래 files INSERT는 외래 키 확인으로 프로젝트 행에, 이어지는 활동 기록 INSERT는 워크스페이스 행에 공유 잠금을 건다.
        // 그대로 두면 "프로젝트 → 워크스페이스" 순서가 되어, 워크스페이스 행을 먼저 잡고 프로젝트 행을 잠그는 요청
        // (시안 생성, 브리프 저장, 납품 등)과 같은 프로젝트에서 겹치면 서로를 기다려 DB가 한쪽을 교착으로 취소한다(500).
        // 워크스페이스 행을 먼저 공유 잠금으로 잡는다. 잠금 읽기라 아래 일반 조회의 스냅샷 시점은 그대로 최신이다
        // 삭제 여부도 잠근 뒤 확인한다(lockLiveWorkspaceShared). 앞의 requireProject 확인 뒤 워크스페이스 삭제가 먼저 커밋됐다면
        // 여기서 404로 끝나, 삭제된 워크스페이스에 아무도 정리하지 않는 행·파일이 새로 생기지 않는다
        await this.access.lockLiveWorkspaceShared(
          tx,
          delivery.project.workspaceId,
          projectNotFound,
        );
        // 보관 여부도 다시 본다. 위의 requireDelivery 확인은 파일을 다 받기 전이라, 큰 파일을 올리는 동안 프로젝트가
        // 보관됐을 수 있다. 잠그지 않는 일반 조회로 읽는다: 납품(send)·수정 요청이 "회차 행 → 워크스페이스·프로젝트 행" 순서로
        // 잠그므로, 여기서 프로젝트 행을 잠그면 순서가 엇갈릴 수 있다. 이 트랜잭션의 첫 일반 조회라 지금까지 커밋된 보관이 보인다
        const current = await tx.project.findUniqueOrThrow({
          where: { id: delivery.projectId },
          select: { archivedAt: true },
        });
        assertNotArchived(current);
        const f = await tx.file.create({
          data: { ...stored.data, deliveryId: delivery.id },
          include: { uploadedBy: { select: PERSON_REF_SELECT } },
        });
        await this.activity.record(tx, {
          workspaceId: delivery.project.workspaceId,
          projectId: delivery.projectId,
          actorId: userId,
          action: 'delivery.file_added',
          targetType: 'file',
          targetId: f.id,
          payload: { deliveryId: delivery.publicId, fileId: f.publicId, name: f.originalName },
        });
        return f;
      });
      return toFileView(saved);
    } catch (e) {
      await stored.discard(); // DB에 기록하지 못한 파일은 저장소에서도 지운다
      throw e;
    }
  }

  /**
   * 납품 (PREPARING → SENT). 최소 권한 MANAGER·담당자. 파일이 1개 이상 있어야 한다.
   * 광고주에게 메일로 알리고(알림 대기열 → 큐, 파일 상단 [알림 메일]), 프로젝트는 DELIVERED로 넘어간다.
   * dto.note를 보내면 회차 설명(note)을 그 값으로 바꾼 뒤 납품한다 (null·""이면 설명 없이). 생략하면 준비 중에 적은 설명 그대로.
   *   [설명을 따로 두지 않고 바꾸는 이유] 광고주가 보는 설명은 하나다: 회차 응답과 공유 페이지가 모두 회차의 note를 보여 준다.
   *   납품 메모를 별도 값으로 남기면 화면마다 어느 쪽을 보여 줄지 갈리므로, "납품하면서 설명을 고치는" 동작으로 둔다 (API 문서 납품).
   * 실패: 409 INVALID_DELIVERY_STATE, 409 PROJECT_ARCHIVED
   */
  async send(userId: bigint, did: string, dto: SendDeliveryDto): Promise<DeliveryView> {
    const { delivery, access } = await this.requireDelivery(userId, did, 'EDIT', { write: true });
    const project = delivery.project;
    const sentAt = new Date();
    // 자동 수령 확정 기한은 납품하는 순간 정해 광고주에게 함께 알린다 (정책이 꺼져 있으면 NULL = 자동 확정 안 함)
    const autoAcceptAt = autoAcceptAtFor(
      sentAt,
      this.config.get('DELIVERY_AUTO_ACCEPT_DAYS', { infer: true }),
    );
    // 알림 받을 광고주는 트랜잭션 전에 고른다 (잠금을 쥔 동안 하는 일을 줄이기 위해. 워커가 보내기 직전에 자격을 다시 확인한다)
    const notices = await this.notices.sentNoticeJobs(delivery);
    const queued = await this.prisma.$transaction(async (tx) => {
      // 조건부 update가 회차 행을 잠그므로, 진행 중이던 파일 추가·수정·폐기는 이 트랜잭션이 끝난 뒤 거절된다
      const { count } = await tx.delivery.updateMany({
        where: { id: delivery.id, status: 'PREPARING' },
        data: {
          status: 'SENT',
          sentAt,
          // 납품한 사람: 광고주의 결정 알림을 받을 제작자에 들어간다 (delivery-reminder.service.ts teamRecipientIds)
          sentById: userId,
          autoAcceptAt,
          ...(dto.note !== undefined && { note: dto.note }),
        },
      });
      if (count === 0) {
        // 그 사이 폐기됐을 수도 있어 지금 상태로 안내 문구를 고른다
        const current = await tx.delivery.findUnique({ where: { id: delivery.id } });
        throw new AppException(
          'INVALID_DELIVERY_STATE',
          current?.status === 'DISCARDED'
            ? '폐기한 회차는 납품할 수 없어요.'
            : '이미 납품한 회차예요.',
        );
      }
      // [보관·종료 여부를 잠근 프로젝트 행으로 다시 보는 이유]
      //   위 requireDelivery의 확인은 트랜잭션 밖에서 읽은 값이라, 그 뒤 보관·종료가 먼저 커밋됐을 수 있다.
      //   그대로 진행하면 보관된 프로젝트에서 납품이 끝나고 프로젝트가 DELIVERED로 바뀐다. 같은 409(assertNotArchived)로 거절한다.
      //   잠금 순서는 "회차 행(위 조건부 update) → 워크스페이스 행 → 프로젝트 행"으로 addFile·수정 요청과 같다.
      //   아래 systemTransition이 같은 행을 다시 잠그지만 같은 트랜잭션이라 기다리지 않는다
      await this.access.lockWritableProject(tx, project, access);
      const fileCount = await tx.file.count({
        where: { deliveryId: delivery.id, deletedAt: null },
      });
      if (fileCount === 0) {
        throw new AppException('INVALID_DELIVERY_STATE', '납품할 파일을 먼저 올려 주세요.');
      }
      await this.projects.systemTransition(
        tx,
        project,
        ['APPROVED', 'PRODUCTION'],
        'DELIVERED',
        userId,
        'delivery.sent',
      );
      await this.activity.record(tx, {
        workspaceId: project.workspaceId,
        projectId: project.id,
        actorId: userId,
        action: 'delivery.sent',
        targetType: 'delivery',
        targetId: delivery.id,
        payload: { deliveryId: delivery.publicId, round: delivery.round, files: fileCount },
      });
      // 모든 확인을 통과한 뒤, 납품과 같은 커밋으로 알림 대기열에 쓴다. 메일 문구는 워커가 그때의 회차 행으로 만든다
      // (이 요청이 트랜잭션 전에 읽은 제목을 쓰지 않으므로, 그 사이 커밋된 제목 수정도 메일에 그대로 반영된다)
      return this.notices.record(tx, notices);
    });
    // 커밋된 뒤에만 큐에 넣는다. 실패해도 납품은 이미 커밋됐고 대기열 점검이 넣으므로 오류를 돌려주지 않는다
    await this.notices.relay(queued);
    return this.view(delivery.id, 'TEAM');
  }

  /**
   * 회차의 제목·설명·팀 전용 메모 수정. 최소 권한 MANAGER·담당자 (회차 생성과 같다)
   * note·internalNote에 null이나 ""(공백뿐인 값 포함, DTO에서 null로 바뀜)를 보내면 지운다. 바뀌는 값이 없으면 기록 없이 지금 회차를 돌려준다.
   *
   * [바꿀 수 있는 때가 필드마다 다른 이유]  (파일 상단 [광고주에게 보이는 설명과 팀 전용 메모])
   *   title·note : 광고주에게 보이는 값이라 준비 중(PREPARING)일 때만. 납품한 뒤 바꾸면 광고주가 확인한 내용과 달라진다.
   *   internalNote : 팀만 보는 값이라 상태와 관계없이 (납품 뒤 통화 내용·후속 작업 메모, 폐기한 이유 등)
   *   title·note가 실제로 바뀌는 요청만 준비 중인지 본다: 지금 값과 같은 title·note를 함께 보내도(화면의 폼 전체를 보냄) 거절하지 않는다.
   *
   * 실패: 404 (광고주에게는 준비 중 회차가 없는 것처럼), 403, 409 INVALID_DELIVERY_STATE (준비 중이 아닌데 제목·설명을 바꿈),
   *       409 PROJECT_ARCHIVED
   */
  async update(userId: bigint, did: string, dto: UpdateDeliveryDto): Promise<DeliveryView> {
    const { delivery } = await this.requireDelivery(userId, did, 'EDIT', { write: true });
    await this.prisma.$transaction(async (tx) => {
      // 회차 행을 잠그고 지금 값을 읽는다. 같은 순간 납품(send)이 먼저 잠갔으면 그 결과(SENT)를 보고 판단한다
      const [row] = await tx.$queryRaw<
        {
          status: DeliveryStatus;
          title: string;
          note: string | null;
          internal_note: string | null;
        }[]
      >`SELECT status, title, note, internal_note FROM deliveries WHERE id = ${delivery.id} FOR UPDATE`;
      if (!row) throw deliveryNotFound();
      const data: { title?: string; note?: string | null; internalNote?: string | null } = {};
      if (dto.title !== undefined && dto.title !== row.title) data.title = dto.title;
      if (dto.note !== undefined && dto.note !== row.note) data.note = dto.note;
      if (data.title !== undefined || data.note !== undefined) {
        assertPreparing(row.status, notPreparingMessage(row.status, '제목·설명을 수정'));
      }
      if (dto.internalNote !== undefined && dto.internalNote !== row.internal_note) {
        data.internalNote = dto.internalNote;
      }
      if (Object.keys(data).length === 0) return;
      await tx.delivery.update({ where: { id: delivery.id }, data });
      await this.activity.record(tx, {
        workspaceId: delivery.project.workspaceId,
        projectId: delivery.projectId,
        actorId: userId,
        action: 'delivery.updated',
        targetType: 'delivery',
        targetId: delivery.id,
        // 설명은 길 수 있어 바뀌었는지만 남긴다 (회차 응답에서 지금 값을 볼 수 있다)
        payload: {
          deliveryId: delivery.publicId,
          round: delivery.round,
          ...(data.title !== undefined && {
            before: { title: row.title },
            after: { title: data.title },
          }),
          ...(data.note !== undefined && { noteChanged: true }),
          // 팀 전용 메모도 내용은 남기지 않는다 (활동 기록에 메모 원문이 복사되지 않게)
          ...(data.internalNote !== undefined && { internalNoteChanged: true }),
        },
      });
    });
    return this.view(delivery.id, 'TEAM');
  }

  /**
   * 준비 중인 회차 폐기 (PREPARING → DISCARDED). 최소 권한 MANAGER·담당자.
   * 올려 둔 파일은 모두 소프트 삭제한다 (DB에는 deleted_at만, 저장소의 실제 파일은 남김: file.service.ts remove와 같은 규칙).
   * 폐기한 회차는 진행 중이 아니므로 바로 새 회차를 만들 수 있다 (번호는 다음 번호).
   * 이미 폐기한 회차면 아무것도 하지 않고 성공(204)으로 끝난다: 두 번 누름·재전송의 결과가 이미 이뤄졌다 (파일 상단 [같은 요청을 다시 보내면])
   * 실패: 404, 403, 409 INVALID_DELIVERY_STATE (이미 납품한 회차), 409 PROJECT_ARCHIVED
   */
  async discard(userId: bigint, did: string): Promise<void> {
    const { delivery } = await this.requireDelivery(userId, did, 'EDIT', { write: true });
    await this.prisma.$transaction(async (tx) => {
      // 회차 행 잠금 → 상태 확인. 납품(send)·파일 추가·파일 삭제도 이 행을 먼저 잠그므로 순서대로 처리된다:
      //   send가 먼저면 여기서 SENT를 보고 409, 폐기가 먼저면 send는 PREPARING 조건에 걸려 409
      const [row] = await tx.$queryRaw<{ status: DeliveryStatus; title: string }[]>`
        SELECT status, title FROM deliveries WHERE id = ${delivery.id} FOR UPDATE`;
      if (row?.status === 'DISCARDED') return; // 이미 폐기함 → 다시 기록하지 않는다
      assertPreparing(row?.status, notPreparingMessage(row?.status, '폐기'));
      const now = new Date();
      await tx.delivery.update({
        where: { id: delivery.id },
        data: { status: 'DISCARDED', discardedAt: now },
      });
      const { count: files } = await tx.file.updateMany({
        where: { deliveryId: delivery.id, deletedAt: null },
        data: { deletedAt: now },
      });
      await this.activity.record(tx, {
        workspaceId: delivery.project.workspaceId,
        projectId: delivery.projectId,
        actorId: userId,
        action: 'delivery.discarded',
        targetType: 'delivery',
        targetId: delivery.id,
        payload: {
          deliveryId: delivery.publicId,
          round: delivery.round,
          title: row.title,
          files,
        },
      });
    });
  }

  /**
   * 결정할 광고주가 남지 않은 납품 회차 닫기 (SENT → ACCEPTED). 최소 권한 MANAGER (파일 상단 [광고주가 남지 않은 회차 닫기])
   * 이미 팀이 닫은 회차면 200으로 그대로 돌려준다 (두 번 누름·재전송, 파일 상단 [같은 요청을 다시 보내면])
   * 실패: 404, 403 (MANAGER 미만: 담당자·광고주), 409 INVALID_DELIVERY_STATE (납품되어 확인을 기다리는 회차가 아님 — 광고주가
   *       먼저 응답했거나 자동 확정됐으면 그 사실을 알린다, 응답할 수 있는 광고주가 남아 있음)
   *
   * [권한을 납품(MANAGER·담당자)보다 좁게 MANAGER로 둔 이유]
   *   광고주의 수령 확인 없이 회차를 끝내는, 광고주를 대신하는 결정이다. 담당자는 광고주를 제외할 수도 있어서(project.service.ts
   *   removeClient), 같은 권한으로 닫기까지 허용하면 담당자 한 사람이 "광고주 제외 → 닫기"로 광고주의 확인 단계를 통째로 건너뛸 수 있다.
   *   워크스페이스 단위 책임자(MANAGER 이상)가 판단하게 한다. 새 광고주를 초대해 결정을 받는 길도 그대로 열려 있다.
   *
   * [결과를 자동 확정과 같게 두는 이유]  (delivery-reminder.service.ts autoAccept)
   *   status = ACCEPTED, decidedBy·decisionNote = NULL, decidedAt = 닫은 시각. 다음 회차 만들기(OPEN_STATUSES)·프로젝트 종료
   *   (project.service.ts changeStatus)는 회차 상태만 보므로 다른 확정과 똑같이 이어진다. 프로젝트 상태는 바꾸지 않는다
   *   (광고주의 수령 확인·자동 확정도 바꾸지 않는다). autoAccepted는 false로 둔다: 기한이 지나 시스템이 확정한 것이 아니고,
   *   true로 두면 자동 확정 안내 메일 작업과 응답의 "기한이 지나 확정됨" 표시가 이 회차에도 맞는 것처럼 된다.
   *   광고주의 결정은 늘 decidedBy를 남기므로 "ACCEPTED + decidedBy 없음 + autoAccepted 아님"이 이 경우뿐이다 (응답의 closedByTeam).
   *   누가 왜 닫았는지는 활동 기록 delivery.closed에 남긴다.
   *
   * [알림 메일을 보내지 않는 이유]
   *   받을 광고주가 없다(그것이 이 동작의 조건). 자동 확정은 제작자 팀에게도 안내하지만, 그것은 팀의 누구도 하지 않은 일이
   *   일어났기 때문이다. 여기서는 팀의 MANAGER가 직접 닫았고, 팀은 활동 기록으로 확인할 수 있다.
   *
   * [보관된 프로젝트에서도 되는 이유]
   *   광고주의 수령 확인·자동 확정과 같이 회차를 끝내는 마무리 기록이고, 다음 작업을 만들지 않는다. 막으면 보관한 프로젝트의
   *   멈춘 회차를 정리하려고 보관을 해제해야 한다. (회차 생성·납품처럼 진행을 바꾸는 쓰기는 여전히 409)
   *   종료(CLOSED)된 프로젝트는 따로 보지 않는다: SENT 회차가 있으면 종료할 수 없으므로 닫을 회차가 없다 (파일 상단 [종료된 프로젝트]).
   *
   * [잠금 순서와 다시 확인]  회차 행(FOR UPDATE) → 워크스페이스 행(공유) → 프로젝트 행(FOR UPDATE)
   *   광고주의 결정(decide)·납품(send)과 같은 순서다 (회차 행을 먼저 바꾸고, 이어서 워크스페이스·프로젝트 행을 잡는다).
   *   - 회차 행: 같은 회차의 광고주 결정·자동 확정과 차례로 처리된다. 상태는 잠근 행에서 읽어, 먼저 끝난 쪽의 결과로 판단한다.
   *   - 워크스페이스 행: 잠근 뒤 삭제 여부를 본다(lockLiveWorkspaceShared). 앞의 권한 확인은 트랜잭션 밖에서 읽은 값이다.
   *   - 프로젝트 행: 광고주가 새로 참여하는 경로(광고주 초대 수락, invitation.service.ts acceptInTx)는 project_members에 행을 넣고,
   *     그 INSERT의 외래 키 확인이 프로젝트 행에 공유 잠금을 건다. 여기서 프로젝트 행을 배타 잠금으로 잡으면 둘의 순서가 정해진다:
   *       수락이 먼저 → 수락이 커밋될 때까지 기다린 뒤, 아래 광고주 확인이 새 광고주를 보고 409 (광고주의 결정을 건너뛰지 않는다)
   *       닫기가 먼저 → 수락은 이 트랜잭션이 끝날 때까지 기다린다. 새 광고주는 이미 확정된 회차를 보게 된다.
   *     공유 잠금으로는 수락의 공유 잠금과 서로 막지 않아 이 순서가 정해지지 않으므로 배타 잠금이어야 한다. 삭제 여부도 함께 본다.
   *   - 응답할 수 있는 광고주 확인은 세 잠금을 모두 잡은 뒤의 첫 일반 조회다. 앞의 잠금 읽기는 트랜잭션의 스냅샷 시점을
   *     정하지 않으므로, 이 조회가 잠금을 얻은 시점까지 커밋된 최신 값을 본다 (잠금 전에 확인하면 그 사이의 수락을 놓친다).
   *   광고주가 줄어드는 쪽(광고주 제외·탈퇴)은 겹쳐도 문제가 없다: 이 확인이 그 사람을 보고 409를 주면 다시 시도하면 된다.
   */
  async close(userId: bigint, did: string): Promise<DeliveryView> {
    const { delivery } = await this.requireDelivery(userId, did, 'MANAGE');
    const project = delivery.project;
    await this.prisma.$transaction(async (tx) => {
      const [row] = await tx.$queryRaw<DecidedRow[]>`
        SELECT status, decided_by, decision_note, auto_accepted FROM deliveries
        WHERE id = ${delivery.id} FOR UPDATE`;
      // 팀이 이미 닫은 회차면(두 번 누름·재전송) 그대로 돌려준다. 활동 기록은 처음 닫을 때 남겼다
      if (row?.status === 'ACCEPTED' && !row.auto_accepted && row.decided_by === null) return;
      if (row?.status !== 'SENT') {
        // 광고주의 결정·자동 확정이 먼저 끝났으면 무엇이 일어났는지 알린다 (decide와 같은 문구)
        throw new AppException(
          'INVALID_DELIVERY_STATE',
          row?.status === 'PREPARING' || row?.status === 'DISCARDED' || !row
            ? '광고주의 수령 확인을 기다리는 회차만 마감할 수 있어요.'
            : alreadyDecidedMessage(row),
        );
      }
      await this.access.lockLiveWorkspaceShared(tx, project.workspaceId, projectNotFound);
      const [locked] = await tx.$queryRaw<{ deleted_at: Date | null }[]>`
        SELECT deleted_at FROM projects WHERE id = ${project.id} FOR UPDATE`;
      if (!locked || locked.deleted_at) throw projectNotFound();

      // 알림·리마인더를 받는 광고주와 같은 기준 (delivery-reminder.service.ts eligibleClientWhere)
      const remaining = await tx.user.count({ where: eligibleClientWhere(project.id) });
      if (remaining > 0) {
        throw new AppException(
          'INVALID_DELIVERY_STATE',
          '이 회차에 답할 광고주가 있어서 제작팀이 닫을 수 없어요. 광고주가 받았어요나 고쳐 주세요를 누를 때까지 기다려 주세요.',
        );
      }

      // 회차 행을 잠근 채 SENT를 확인했으므로 조건 없이 바꿔도 된다 (자동 확정과 같은 값, 메서드 주석 [결과를 자동 확정과 같게 두는 이유])
      await tx.delivery.update({
        where: { id: delivery.id },
        data: {
          status: 'ACCEPTED',
          autoAccepted: false,
          decidedAt: new Date(),
          decidedById: null,
          decisionNote: null,
        },
      });
      await this.activity.record(tx, {
        workspaceId: project.workspaceId,
        projectId: project.id,
        actorId: userId, // 닫은 MANAGER (자동 확정과 달리 실제로 동작한 사람이 있다)
        action: 'delivery.closed',
        targetType: 'delivery',
        targetId: delivery.id,
        // reason: 프론트가 "응답할 광고주가 없어 제작자 팀이 닫음"을 고를 수 있게 이유를 값으로 남긴다
        payload: {
          deliveryId: delivery.publicId,
          round: delivery.round,
          reason: 'no_eligible_client',
        },
      });
    });
    return this.view(delivery.id, 'TEAM');
  }

  // ---------- 광고주 ----------

  /**
   * 수령 확인 (SENT → ACCEPTED). 광고주만. 실패: 403, 409 INVALID_DELIVERY_STATE
   * 같은 광고주가 같은 메모로 이미 수령 확인한 회차면 200 (재전송, decide 주석). 다른 결정이 먼저 끝났으면 409로 그 사실을 알린다
   * 보관된 프로젝트에서도 된다: 제작자 팀이 납품을 마치고 보관한 뒤에 광고주가 수령을 확인하는 것은 자연스러운 순서이고,
   * 막으면 그 회차가 "확인 대기"로 남는다. 프로젝트 상태를 바꾸지 않고 새 작업도 만들지 않는 마무리 기록이다.
   */
  async accept(userId: bigint, did: string, dto: AcceptDeliveryDto): Promise<DeliveryView> {
    const { delivery } = await this.requireClient(userId, did);
    await this.decide(userId, delivery, 'ACCEPTED', dto.note ?? null);
    return this.view(delivery.id, 'CLIENT');
  }

  /**
   * 수정 요청 (SENT → REVISION_REQUESTED). 광고주만. 프로젝트는 PRODUCTION으로 돌아가고,
   * 제작자 팀은 다음 회차를 만들어 다시 납품한다.
   * 보관된 프로젝트에서는 409 PROJECT_ARCHIVED: 프로젝트를 다시 진행(PRODUCTION)시키고 새 회차를 요구하는 결정이라,
   * 제작자 팀이 보관을 해제한 뒤에 받는다. (수령 확인과 다른 이유)
   * 같은 광고주가 같은 내용으로 이미 수정 요청한 회차면 200 (재전송, decide 주석). 그 밖에 이미 끝난 회차는 409
   *   ("이미 수정을 요청한 회차입니다", "이미 수령 확인된 회차입니다" 등)
   * 실패: 403, 409 INVALID_DELIVERY_STATE, 409 PROJECT_ARCHIVED
   */
  async requestRevision(
    userId: bigint,
    did: string,
    dto: RequestRevisionDto,
  ): Promise<DeliveryView> {
    const { delivery, access } = await this.requireClient(userId, did);
    assertNotArchived(access.project, access);
    await this.decide(userId, delivery, 'REVISION_REQUESTED', dto.note, access);
    return this.view(delivery.id, 'CLIENT');
  }

  // ---------- 조회 ----------

  /**
   * 프로젝트의 납품 회차 (최신 회차부터). 최소 권한 참여자, 광고주에게는 납품한 회차만
   * 제작자 팀에게는 폐기한 회차(DISCARDED)도 보인다: 회차 번호가 건너뛴 이유와 폐기 기록을 확인할 수 있게
   */
  async list(userId: bigint, pid: string): Promise<DeliveryView[]> {
    const access = await this.access.requireProject(userId, pid, 'VIEW');
    const deliveries = await this.prisma.delivery.findMany({
      where: {
        projectId: access.project.id,
        ...(isClientOnly(access) && { status: { notIn: CLIENT_HIDDEN_STATUSES } }),
      },
      include: DELIVERY_INCLUDE,
      orderBy: { round: 'desc' },
    });
    // 자동 수령 확정이 꺼져 있으면 응답의 autoAcceptAt을 비운다 (delivery.model.ts)
    const autoAccept = this.notices.autoAcceptEnabled;
    // 광고주에게는 팀 전용 메모(internalNote)를 넣지 않는다 (delivery.model.ts)
    const audience = isClientOnly(access) ? 'CLIENT' : 'TEAM';
    return deliveries.map((d) => toDeliveryView(d, autoAccept, audience));
  }

  /** 납품 회차 하나. 최소 권한 참여자 */
  async get(userId: bigint, did: string): Promise<DeliveryView> {
    const { delivery, access } = await this.requireDelivery(userId, did, 'VIEW');
    return this.view(delivery.id, isClientOnly(access) ? 'CLIENT' : 'TEAM');
  }

  /**
   * 회차를 찾고 프로젝트 권한을 확인한다. 광고주에게 PREPARING·DISCARDED 회차는 없는 것처럼 404.
   * (업로드 가드·공유 링크 서비스도 이 함수로 확인한다)
   */
  async requireDelivery(
    userId: bigint,
    did: string,
    level: 'VIEW' | 'EDIT' | 'MANAGE',
    opts: ProjectAccessOptions = {},
  ): Promise<DeliveryAccess> {
    const delivery = await this.prisma.delivery.findUnique({
      where: { publicId: did },
      include: { project: true },
    });
    if (!delivery) throw deliveryNotFound();
    // 먼저 "볼 수 있는지"로 확인하고 공개 범위를 적용한 뒤에 수정 권한을 본다.
    // 순서가 반대면 광고주가 준비 중 회차에 쓰기 요청을 보냈을 때 403이 나가, 회차가 있다는 사실이 드러난다.
    // 참여자가 아닌 프로젝트의 회차도 없는 회차와 같은 404 문구로 응답한다 (asResourceNotFound: 문구 차이로 ID가 드러나지 않게)
    const access = await this.access
      .requireProject(userId, delivery.project.publicId, 'VIEW')
      .catch(asResourceNotFound(deliveryNotFound));
    if (isClientOnly(access) && CLIENT_HIDDEN_STATUSES.includes(delivery.status)) {
      throw deliveryNotFound();
    }
    if ((level === 'EDIT' && !access.canEdit) || (level === 'MANAGE' && !access.canManage)) {
      throw new AppException('FORBIDDEN', '이 일을 할 권한이 없어요.');
    }
    // 보관 여부는 공개 범위·권한을 모두 확인한 뒤에 본다 (404 → 403 → 409, access.service.ts)
    // 종료(CLOSED)된 프로젝트도 같은 확인에서 409 PROJECT_CLOSED, 문구는 요청한 사람의 입장에 맞춘다 (access.service.ts)
    if (opts.write) assertNotArchived(access.project, access);
    return { delivery, access };
  }

  // ---------- 내부 함수 ----------

  /** 광고주만 할 수 있는 동작(수령 확인·수정 요청)의 권한 확인 */
  private async requireClient(userId: bigint, did: string): Promise<DeliveryAccess> {
    const target = await this.requireDelivery(userId, did, 'VIEW');
    if (target.access.projectRole !== 'CLIENT') {
      throw new AppException('FORBIDDEN', '받았어요·고쳐 주세요는 광고주만 누를 수 있어요.');
    }
    return target;
  }

  /**
   * 광고주의 결정 (수령 확인·수정 요청) 기록 + 프로젝트 상태 + 활동 기록 + 제작자에게 메일 (알림 대기열 → 큐, 파일 상단 [알림 메일])
   */
  private async decide(
    userId: bigint,
    delivery: DeliveryAccess['delivery'],
    to: 'ACCEPTED' | 'REVISION_REQUESTED',
    note: string | null,
    access?: DeliveryAccess['access'],
  ): Promise<void> {
    const project = delivery.project;
    // 이 회차를 책임지는 제작자들에게 알린다: 회차를 만든 사람·납품한 사람·지금 담당자 (아무도 없으면 OWNER·MANAGER,
    // delivery-reminder.service.ts teamRecipientIds). 받을 수 있는지(지금도 이 프로젝트를 다룰 수 있는 사람인지 = MANAGER 이상
    // 또는 담당자, 정상 계정이고 이메일 인증을 마쳤는지)는 워커가 보내기 직전에 다시 확인한다. 메일에는 프로젝트·회차 제목과
    // 광고주가 쓴 내용 전문이 들어가므로, 그 사이 워크스페이스에서 나갔거나 담당자에서 해제된 사람, 소유를 확인하지 않은 주소에는 보내지 않는다
    const notices = await this.notices.decisionNoticeJobs(delivery);
    const queued = await this.prisma.$transaction(async (tx) => {
      const { count } = await tx.delivery.updateMany({
        where: { id: delivery.id, status: 'SENT' },
        data: { status: to, decidedById: userId, decidedAt: new Date(), decisionNote: note },
      });
      if (count === 0) {
        // [이미 끝난 회차]  지금 값을 잠금 읽기로 다시 읽는다. 일반 조회는 이 트랜잭션의 읽기 시점 값을 보여 줄 수 있어,
        // 방금 커밋된 다른 결정을 놓치고 엉뚱한 안내를 줄 수 있다 (order.service.ts confirm과 같은 이유)
        const [row] = await tx.$queryRaw<DecidedRow[]>`
          SELECT status, decided_by, decision_note, auto_accepted FROM deliveries
          WHERE id = ${delivery.id} FOR UPDATE`;
        // 같은 광고주가 같은 결정·같은 내용을 이미 남겼으면 재전송이다 → 아무것도 다시 기록하지 않고 성공으로 끝낸다.
        // 내용까지 같아야 하는 이유: 다른 메모·수정 요청을 보냈는데 200을 주면 그 내용이 반영된 것처럼 보인다 (실제로는 처음 내용만 남는다)
        if (
          row?.status === to &&
          !row.auto_accepted &&
          row.decided_by === userId &&
          row.decision_note === note
        ) {
          return [];
        }
        throw new AppException('INVALID_DELIVERY_STATE', alreadyDecidedMessage(row));
      }
      if (to === 'REVISION_REQUESTED') {
        // 보관·종료 여부를 잠근 프로젝트 행으로 다시 본다 (send와 같은 이유·같은 잠금 순서). 수령 확인은 보관된 프로젝트에서도 되므로 보지 않는다
        await this.access.lockWritableProject(tx, project, access);
        // SENT 회차가 있는 동안에는 프로젝트를 종료할 수 없으므로 여기서 프로젝트는 DELIVERED다 (파일 상단 [종료된 프로젝트])
        await this.projects.systemTransition(
          tx,
          project,
          ['DELIVERED'],
          'PRODUCTION',
          userId,
          'delivery.revision_requested',
        );
        // 고쳐 달라고 한 결과물이 이미 보낸 공유 링크로 계속 보이지 않게, 이 회차의 링크를 함께 취소한다
        await this.shareCleanup.revokeForDelivery(tx, {
          deliveryId: delivery.id,
          workspaceId: project.workspaceId,
          projectId: project.id,
          actorId: userId,
          reason: 'DELIVERY_REVISION_REQUESTED',
        });
      }
      await this.activity.record(tx, {
        workspaceId: project.workspaceId,
        projectId: project.id,
        actorId: userId,
        action: to === 'ACCEPTED' ? 'delivery.accepted' : 'delivery.revision_requested',
        targetType: 'delivery',
        targetId: delivery.id,
        payload: {
          deliveryId: delivery.publicId,
          round: delivery.round,
          // 코드 포인트 기준으로 자른다: 이모지(서로게이트 쌍) 중간에서 잘리면 짝 없는 반쪽이 남아 DB 저장이 실패한다 (max-code-points.ts)
          ...(note && { note: truncateCodePoints(note, 200) }),
        },
      });
      // 모든 확인을 통과한 뒤, 결정과 같은 커밋으로 알림 대기열에 쓴다 (send와 같은 이유)
      return this.notices.record(tx, notices);
    });
    await this.notices.relay(queued); // 커밋된 뒤에만 큐에 넣는다 (send와 같다)
  }

  /**
   * 회차 응답. audience는 응답을 받는 사람: 광고주('CLIENT')에게는 팀 전용 메모(internalNote)를 넣지 않는다.
   * 필수 인자로 둔다: 빠뜨리면 컴파일 오류가 나서, 광고주 응답에 팀 메모가 섞이는 실수를 막는다 (delivery.model.ts)
   */
  private async view(deliveryId: bigint, audience: 'TEAM' | 'CLIENT'): Promise<DeliveryView> {
    return toDeliveryView(
      await this.prisma.delivery.findUniqueOrThrow({
        where: { id: deliveryId },
        include: DELIVERY_INCLUDE,
      }),
      this.notices.autoAcceptEnabled,
      audience,
    );
  }
}
