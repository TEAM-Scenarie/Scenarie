// AI 시안 묶음·버전 관리와 생성 요청. (2차)
// 검토 요청·수정 요청·승인·의견은 domains/drafts/draft-review.service.ts,
// 실제 이미지 생성(작업 큐 처리)은 domains/drafts/generation.service.ts가 담당한다.
//
// [시안 한 장이 만들어지는 흐름]
//   1) 생성 요청 (이 파일)  : 브리프 + 지시로 프롬프트를 만들어 버전(QUEUED)과 생성 작업을 DB에 저장
//                            같은 트랜잭션에서 사용량을 예약한다 (usage.service.ts, 무료 계정의 크레딧이 모자라면 409)
//   2) 큐에 넣기 (이 파일)  : 트랜잭션이 커밋된 "뒤에" 넣는다 — 먼저 넣으면 워커가 아직 없는 행을 찾을 수 있다
//   3) 워커 처리            : domains/drafts/generation.worker.ts → generation.service.ts가 AI를 호출하고 이미지 저장
//   4) 프론트               : 버전 상세를 다시 조회해 QUEUED → GENERATING → READY/FAILED 를 확인
//
// [권한]
//   조회   : 참여자. 단 광고주는 검토 요청된(INTERNAL이 아닌) 버전만 보인다
//   생성·수정 시안·재시도·보관 : MANAGER·담당자
//   생성 취소 : 요청한 사람 또는 MANAGER·담당자
//   보관된 프로젝트에서는 생성·수정 시안·재시도·묶음 보관이 409 PROJECT_ARCHIVED (조회는 됨).
//   종료(CLOSED)된 프로젝트도 같은 동작이 409 PROJECT_CLOSED다 (access.service.ts [보관·종료된 프로젝트의 쓰기 잠금]).
//   예상 사용량(estimate)은 오류 대신 allowed: false와 reason으로 알려 준다 (생성 버튼을 미리 막을 수 있게).
//   이미 큐에 들어간 생성 작업은 보관과 관계없이 끝까지 처리·정산한다 (generation.service.ts는 확인하지 않음).
//   생성 취소는 보관 중에도 된다: 진행 중인 사용량을 멈추는 동작이라 보관의 목적(끝난 건에서 사용량이 계속
//   쓰이지 않게)과 같은 방향이다. 막으면 보관을 해제해야만 비용을 멈출 수 있다 (access.service.ts 상단, API 문서 표).
import { InjectQueue } from '@nestjs/bullmq';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { Brief, DraftVersionStatus, Prisma } from '../../generated/prisma/client';
import { Queue } from 'bullmq';
import { newPublicId } from '../../core/common/utils/crypto';
import { AppException } from '../../core/errors';
import { IMAGE_GENERATOR, ImageGenerator } from '../../core/infra/ai/image-generator';
import { PrismaService } from '../../core/infra/prisma/prisma.service';
import {
  GENERATION_JOB_OPTIONS,
  GENERATION_QUEUE,
  GenerationJobData,
} from '../../core/infra/queue/queues';
import {
  decodeDraftCursor,
  DraftPage,
  DraftUsageEstimate,
  DraftView,
  encodeDraftCursor,
  toDraftView,
  toVersionDetail,
  VersionDetail,
} from './draft.model';
import {
  CreateDraftDto,
  CreateVersionDto,
  DEFAULT_IMAGE_COUNT,
  DRAFT_PAGE_DEFAULT,
  DraftListQuery,
} from './draft.schema';
import {
  AccessService,
  assertNotArchived,
  ProjectAccess,
  ProjectAccessOptions,
  projectWriteBlock,
} from '../workspaces/access.service';
import { ActivityLogService } from '../activities/activity-log.service';
import { buildDraftPrompt } from './draft-prompt';
import { AiModelService } from '../ai-models/ai-model.service';
import { ModelChoice } from '../ai-models/ai-model.rules';
import { ProjectService } from '../projects/project.service';
import { PERSON_REF_SELECT } from '../projects/project.model';
import { ReserveLock, RESERVE_TX_OPTIONS, UsageService } from '../usage/usage.service';
import { GenerationService } from './generation.service';
import { documentNotes } from './document-notes';
import { StorageService } from '../../core/infra/storage/storage.service';

// 참조로 넘길 사진 최대 수 (종류마다, 최근 업로드 순). 너무 많으면 공급사 요청이 커진다.
//   제품 사진 = 똑같이 맞출 제품, 참고 사진·문서의 그림(로고·안내서 이미지) = 느낌만 참고. 생성기에는 이 순서로 넘긴다
const MAX_REFERENCE_IMAGES = { PRODUCT_PHOTO: 4, REFERENCE: 2, ETC: 1 } as const;

/**
 * 버전 상세에 필요한 관계들.
 * 의견 수는 보는 사람과 관계없이 같다 (의견에 공개 범위가 없다. drafts/draft-review.service.ts [의견 공개])
 */
// 요청한 사람·승인한 사람은 응답에 이름만 쓰므로 필요한 열만 읽는다 (project.model.ts PERSON_REF_SELECT: 프로필 사진·배너 BLOB 제외)
const versionDetailInclude = {
  requestedBy: { select: PERSON_REF_SELECT },
  draft: { include: { project: { select: { publicId: true, title: true } } } },
  // 공개 범위도 함께 읽는다: 광고주에게는 내부(INTERNAL) 원본 버전의 ID를 내보내지 않는다 (draft.model.ts toVersionDetail)
  sourceVersion: { select: { publicId: true, reviewStatus: true } },
  images: { where: { deletedAt: null }, orderBy: { sortOrder: 'asc' } },
  // 가장 최근 생성 작업. 같은 시각에 만든 작업이 있어도 순서가 정해지도록 id로 정렬한다
  jobs: { orderBy: { id: 'desc' }, take: 1 },
  approval: { include: { approvedBy: { select: PERSON_REF_SELECT } } },
  _count: {
    select: {
      comments: { where: { deletedAt: null } },
    },
  },
} satisfies Prisma.DraftVersionInclude;

// 생성 취소를 받는 버전 상태 (이미지 생성이 아직 끝나지 않음)
const CANCELLABLE_VERSION_STATUSES: readonly string[] = ['QUEUED', 'GENERATING'];
// 결과 없이 끝난 버전 상태. 원본을 지정하지 않은 수정 시안은 이 버전의 지시를 이전 방향으로 넘기지 않는다 (createVersion).
// 원본보다 더 앞선 버전(원본의 원본 …)도 이 상태면 지시를 넘기지 않는다 (earlierInstructions)
const ABANDONED_VERSION_STATUSES: readonly string[] = ['FAILED', 'CANCELLED'];
// 수정 시안이 이어받는 이전 지시를 찾을 때 원본에서 거슬러 올라가는 최대 버전 수 (원본 포함).
// 지시는 하나에 최대 1000자라 프롬프트 상한(draft-prompt.ts MAX_PROMPT_LENGTH) 안에 몇 개만 온전히 들어간다.
// 그보다 훨씬 앞선 지시는 어차피 프롬프트에서 가장 먼저 줄어드므로, 조회 횟수에 상한을 둔다
const MAX_INSTRUCTION_HISTORY = 10;

/**
 * 큐에 넣지 못한 작업을 정리하는 트랜잭션(failIfNotStarted)의 옵션. READ COMMITTED.
 * 작업을 바깥에서 끝내는 generation.service.ts의 cancel·failUnfinished(END_JOB_TX_OPTIONS)와 같은 이유다:
 *   - 작업·버전 행 잠금을 받은 뒤의 일반 조회(더 나중 작업이 있는지, 이미 정산됐는지)가 잠금을 기다린 사이 커밋된 값까지 본다
 *     (REPEATABLE READ면 스냅샷이 먼저 고정돼 그 사이 커밋된 정산·새 작업을 보지 못할 수 있다)
 *   - 범위(gap) 잠금을 걸지 않아, 이 트랜잭션의 조회가 다른 생성 요청의 작업 행 INSERT를 막지 않는다
 */
const QUEUE_RECOVERY_TX_OPTIONS = {
  isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
} as const;

/**
 * 묶음의 버전 행을 모두 잠그는 트랜잭션(승인·승인 취소·묶음 보관)의 옵션. READ COMMITTED.
 * lockDraftVersions의 범위 잠금 읽기(WHERE draft_id = ? FOR UPDATE)가 REPEATABLE READ에서는 그 범위의 빈틈(gap)까지 잠근다.
 * 그러면 묶음 행을 잡은 채 새 버전 행을 넣는 수정 시안 요청(createVersion: … → 묶음 행 → … → 버전 INSERT)이 그 빈틈을 기다리고,
 * 이쪽은 묶음 행을 기다려 서로를 기다리게 된다. READ COMMITTED는 빈틈을 잠그지 않아 이미 있는 버전 행만 잠근다.
 * 그 사이 새로 생긴 버전은 INTERNAL(검토 요청 전)이라 승인·보관이 바꿀 대상이 아니고, 묶음 상태는 묶음 행 잠금으로 순서가 정해진다.
 */
export const DRAFT_VERSIONS_TX_OPTIONS = {
  isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
} as const;

/**
 * 예약 트랜잭션에서 방금 만든 생성 작업 행. 커밋 뒤 큐에 넣을 때 쓴다 (enqueue).
 *   id       : generation_jobs.id. 큐에 넣지 못했을 때 작업 FAILED·예약 반환을 이 값으로 한다
 *   publicId : 큐 작업 ID이자 작업 데이터(jobId). 만든 쪽이 이미 가지고 있어 큐에 넣기 전에 행을 다시 읽지 않는다
 */
interface NewJobRef {
  id: bigint;
  publicId: string;
}

/**
 * 큐에 넣지 못했을 때 오류 응답(details)에 담을 묶음·버전 공개 ID (enqueue).
 * 이미 커밋된 묶음·버전(FAILED)을 클라이언트가 찾아 재시도할 수 있게 한다
 */
interface EnqueueTarget {
  draftId: string;
  versionId: string;
}

/** 권한 확인을 통과한 버전과, 요청한 사람의 입장 */
export interface VersionAccess {
  version: Prisma.DraftVersionGetPayload<{
    include: { draft: { include: { project: true } } };
  }>;
  access: ProjectAccess;
  clientOnly: boolean; // 워크스페이스 멤버가 아닌 광고주
}

/** 광고주(워크스페이스 멤버가 아닌 CLIENT)인지 */
export const isClientOnly = (a: ProjectAccess) =>
  a.projectRole === 'CLIENT' && a.workspaceRole === null;

/** 시안 묶음·버전이 없거나 볼 수 없을 때의 404 (없는 ID, 참여자가 아닌 프로젝트, 광고주에게 공개 전인 묶음·버전 모두 같은 응답) */
const draftNotFound = () => new AppException('NOT_FOUND', '시안을 찾을 수 없어요.');

/**
 * 하위 리소스(시안 묶음·버전, 납품 회차)의 ID로 프로젝트 권한을 확인할 때, 프로젝트 쪽 404를 그 리소스의 404로 바꾸는 catch 처리기.
 * 사용: await this.access.requireProject(...).catch(asResourceNotFound(draftNotFound))
 *
 * [왜 바꾸나?]
 *   없는 ID에는 "시안을 찾을 수 없습니다"가, 실제로 있지만 참여자가 아닌 프로젝트의 ID에는 requireProject의
 *   "프로젝트를 찾을 수 없습니다"가 나가면, 상태 코드는 같아도 문구 차이로 "이 ID는 어딘가에 실제로 있다"는 사실이 드러난다.
 *   권한 없는 리소스는 없는 것과 똑같이 보여야 하므로(API 문서 공통: 권한 없는 리소스도 404) 같은 404로 맞춘다.
 *   404가 아닌 오류(403·409 등)는 그대로 다시 던진다.
 */
export function asResourceNotFound(notFound: () => AppException) {
  return (e: unknown): never => {
    if (e instanceof AppException && (e.getResponse() as { code?: string }).code === 'NOT_FOUND') {
      throw notFound();
    }
    throw e;
  };
}

@Injectable()
export class DraftService {
  private readonly logger = new Logger(DraftService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly access: AccessService,
    private readonly activity: ActivityLogService,
    private readonly projects: ProjectService,
    private readonly usage: UsageService,
    private readonly generation: GenerationService,
    @InjectQueue(GENERATION_QUEUE) private readonly queue: Queue<GenerationJobData>,
    @Inject(IMAGE_GENERATOR) private readonly generator: ImageGenerator,
    private readonly aiModels: AiModelService,
    private readonly storage: StorageService,
  ) {}

  // ---------- 생성 요청 ----------

  /**
   * 새 시안 묶음 + 첫 버전 생성 요청. 최소 권한 MANAGER·담당자
   * 실패: 409 BRIEF_REQUIRED (브리프가 아직 없음), 409 CREDIT_INSUFFICIENT (무료 계정의 크레딧 부족)
   */
  async createDraft(userId: bigint, pid: string, dto: CreateDraftDto): Promise<VersionDetail> {
    const { project } = await this.access.requireProject(userId, pid, 'EDIT', { write: true });
    // 긴급 설정으로 AI를 멈춘 동안에는 "브리프를 먼저 저장"보다 멈춤 안내가 먼저다 (예약 단계의 같은 검사보다 앞에서)
    await this.usage.assertAiOpen();
    const brief = await this.latestBrief(project.id);
    const references = await this.referenceFileIds(project.id);
    // 문서(PDF) 글: 글 모델이 브리프와 함께 읽게 프롬프트에 붙인다 (document-notes.ts)
    const documents = await documentNotes(this.prisma, this.storage, project.id);
    // 고른 AI 모델 (생략 = 기본 모델). 꺼졌거나 없는 모델이면 여기서 400 (ai-model.service.ts pick)
    const model = await this.aiModels.pick(dto.modelId);

    const { versionId, job, target } = await this.prisma.$transaction(async (tx) => {
      // 묶음 행을 넣기 전에 워크스페이스 → 프로젝트 행 순서로 잠근다 (lockForGeneration).
      // 묶음 INSERT의 외래 키 확인이 프로젝트 행에 공유 잠금을 걸기 때문에, 그보다 뒤에 잠그면 순서가 뒤집힌다
      const lock = await this.lockForGeneration(tx, project);
      const draft = await tx.draft.create({
        data: {
          publicId: newPublicId(),
          projectId: project.id,
          title: dto.title,
          createdById: userId,
        },
      });
      const created = await this.createVersionRow(tx, lock, {
        project,
        draftId: draft.id,
        version: 1,
        brief,
        references,
        documents,
        instructions: dto.instructions ?? null,
        previousInstructions: [],
        sourceVersionId: null,
        // 생략·null 모두 기본 장수로 (draft.schema.ts의 imageCount 주석)
        imageCount: dto.imageCount ?? DEFAULT_IMAGE_COUNT,
        model,
        userId,
      });
      // 첫 시안을 요청하면 프로젝트는 "시안" 단계로 (이미 그 뒤 단계면 그대로)
      await this.projects.systemTransition(
        tx,
        project,
        ['DRAFT', 'BRIEFING'],
        'DRAFTING',
        userId,
        'draft.created',
      );
      await this.activity.record(tx, {
        workspaceId: project.workspaceId,
        projectId: project.id,
        actorId: userId,
        action: 'draft.created',
        targetType: 'draft',
        targetId: draft.id,
        payload: { draftId: draft.publicId, title: draft.title },
      });
      return {
        ...created,
        target: { draftId: draft.publicId, versionId: created.versionPublicId },
      };
    }, RESERVE_TX_OPTIONS); // 사용량을 예약하는 트랜잭션 (usage.service.ts RESERVE_TX_OPTIONS)

    await this.enqueue(job, versionId, target);
    return this.detailById(versionId, true);
  }

  /**
   * 수정 시안(새 버전) 요청. 최소 권한 MANAGER·담당자
   * 원본 버전과 그 앞의 버전들(원본의 원본 …)이 받은 지시를 맥락으로 함께 넘긴다 (earlierInstructions).
   * 생성 시점의 최신 브리프를 다시 읽는다.
   * 실패: 404 (묶음·원본 버전 없음, 광고주에게 공개 전인 묶음), 403, 409 INVALID_DRAFT_STATE (승인·보관된 묶음)
   */
  async createVersion(userId: bigint, did: string, dto: CreateVersionDto): Promise<VersionDetail> {
    const { draft, project } = await this.requireDraftForEdit(userId, did);
    const closedMessage = '승인되었거나 보관된 시안 묶음에는 새 버전을 만들 수 없어요.';
    // 먼저 한 번 확인해 흔한 경우(이미 끝난 묶음)는 브리프·사진을 읽기 전에 바로 거절한다.
    // 이 확인만으로는 부족하다: 지금부터 트랜잭션 사이에 승인·보관이 커밋될 수 있어서 트랜잭션 안에서 다시 확인한다
    if (draft.status !== 'OPEN') throw new AppException('INVALID_DRAFT_STATE', closedMessage);
    // 원본 버전은 트랜잭션 전에 정한다 (findSource). 아래 트랜잭션이 이 행을 가장 먼저 잠근다
    const source = await this.findSource(draft.id, dto.sourceVersionId);
    if (!source) throw new AppException('NOT_FOUND', '원래 버전을 찾을 수 없어요.');
    // 지정하지 않았는데 이미지가 만들어진 버전이 하나도 없어 실패·취소된 버전이 원본이 된 경우에는
    // 그 버전의 지시를 "이전 방향"으로 넘기지 않는다. 취소는 보통 방향을 바꾸려고 하는 것이고,
    // 공급사가 거절한 지시를 다시 넣으면 새 버전도 같은 이유로 거절된다 (findSource 주석).
    // 직접 지정한 원본은 고른 사람의 뜻이므로 상태와 관계없이 그 지시를 넘긴다
    const carriesInstructions =
      !!dto.sourceVersionId || !ABANDONED_VERSION_STATUSES.includes(source.status);
    const previousInstructions = await this.earlierInstructions(source, carriesInstructions);
    await this.usage.assertAiOpen(); // createDraft와 같은 이유: 멈춤 안내가 브리프 안내보다 먼저
    const brief = await this.latestBrief(project.id);
    const references = await this.referenceFileIds(project.id);
    // 문서(PDF) 글: 글 모델이 브리프와 함께 읽게 프롬프트에 붙인다 (document-notes.ts)
    const documents = await documentNotes(this.prisma, this.storage, project.id);

    const { versionId, job, target } = await this.prisma.$transaction(async (tx) => {
      // [잠금 순서: 원본 버전 행 → 묶음 행 → 워크스페이스 행 → 프로젝트 행]
      // 새 버전 행은 source_version_id로 원본 버전을 가리켜서, INSERT의 외래 키 확인이 원본 버전 행에 공유 잠금을 건다.
      // 묶음·워크스페이스·프로젝트 행을 잡은 "뒤에" 이 잠금을 기다리면, 버전 행을 먼저 배타 잠금으로 잡는 경로와 순서가 엇갈린다.
      //   - 승인·검토 요청·수정 요청·재시도: 버전 행 → 묶음 행
      //   - 생성 결과 반영·실패·취소 (generation.service.ts): 작업 행 → 버전 행 → (사용량·활동 기록으로) 프로젝트 행
      // 예를 들어 광고주가 v2를 승인하는 순간 v2를 원본으로 v3를 요청하면 서로가 쥔 행을 기다리게 되고,
      // DB가 한쪽을 교착으로 취소해 요청이 500으로 끝난다. 그래서 원본 버전 행을 맨 앞에서 공유 잠금으로 잡는다.
      // 공유 잠금이라 같은 원본으로 동시에 수정 시안을 요청해도 여기서는 서로 기다리지 않는다 (순서는 아래 묶음 행 잠금이 정한다).
      const locked = await tx.$queryRaw<{ draft_id: bigint }[]>`
        SELECT draft_id FROM draft_versions WHERE id = ${source.id} FOR SHARE`;
      // 버전 행은 지우지 않고 묶음도 바뀌지 않지만, 잠금 안에서 같은 묶음의 버전인지 한 번 더 확인한다
      if (locked[0]?.draft_id !== draft.id) {
        throw new AppException('NOT_FOUND', '원래 버전을 찾을 수 없어요.');
      }
      // 묶음 행을 잠그고 지금 상태를 다시 확인한다.
      //   - 같은 묶음에 동시에 수정 시안을 요청해도 버전 번호가 겹치지 않는다 (한 번에 하나씩)
      //   - 승인·보관(drafts.status 변경)과도 순서가 정해져, 이미 승인·보관된 묶음에는 버전이 생기지 않는다
      await this.lockOpenDraft(tx, draft.id, closedMessage);
      // 이어서 워크스페이스 → 프로젝트 행을 잠근다 (lockForGeneration)
      const lock = await this.lockForGeneration(tx, project);
      // 새 버전 번호는 묶음 행을 잠근 뒤 다시 읽는다. READ COMMITTED(RESERVE_TX_OPTIONS)라
      // 묶음 행을 기다리는 사이 다른 요청이 커밋한 버전까지 보인다.
      // 원본을 지정하지 않은 요청이 그 사이 생긴 버전을 원본으로 삼지는 않는다: 원본은 요청을 받은 시점에 고른 버전이다 (findSource)
      // (그 사이 생긴 버전의 행을 묶음 행 뒤에 잠그면 위의 잠금 순서가 다시 엇갈린다)
      const latest = await tx.draftVersion.findFirstOrThrow({
        where: { draftId: draft.id },
        orderBy: { version: 'desc' },
        select: { version: true },
      });
      const nextVersion = latest.version + 1;

      const created = await this.createVersionRow(tx, lock, {
        project,
        draftId: draft.id,
        version: nextVersion,
        brief,
        references,
        documents,
        instructions: dto.instructions,
        previousInstructions,
        sourceVersionId: source.id,
        imageCount: dto.imageCount ?? source.imageCount,
        // 고쳐서 새로 만들기는 원본 버전의 모델을 이어 가고, 단가·배수는 지금 모델 목록 값 (ai-model.service.ts current)
        model: await this.aiModels.current(modelOfVersion(source), tx),
        userId,
      });
      await this.activity.record(tx, {
        workspaceId: project.workspaceId,
        projectId: project.id,
        actorId: userId,
        action: 'draft_version.requested',
        targetType: 'draft_version',
        targetId: created.versionId,
        payload: { draftId: draft.publicId, version: nextVersion },
      });
      return {
        ...created,
        target: { draftId: draft.publicId, versionId: created.versionPublicId },
      };
    }, RESERVE_TX_OPTIONS); // 사용량을 예약하는 트랜잭션 (usage.service.ts RESERVE_TX_OPTIONS)

    await this.enqueue(job, versionId, target);
    return this.detailById(versionId, true);
  }

  /**
   * 실패·취소된 버전 다시 생성. 최소 권한 MANAGER·담당자
   * 생성 작업 행을 새로 만든다 (실패·취소 기록은 그대로 남겨 원인을 추적할 수 있게). 사용량도 새로 예약한다.
   * 취소(CANCELLED)한 버전도 받는다: 잘못 눌러 취소한 경우 같은 지시로 바로 다시 만들 수 있게.
   * 승인·보관된 묶음의 버전은 다시 만들어도 검토 요청할 수 없으므로(requestReview) 생성·차감하지 않는다.
   * 실패: 409 INVALID_DRAFT_STATE (FAILED·CANCELLED가 아님, 승인·보관된 묶음), 409 CREDIT_INSUFFICIENT
   */
  async retry(userId: bigint, vid: string): Promise<VersionDetail> {
    const { version, access } = await this.requireVersion(userId, vid, 'EDIT', { write: true });
    const job = await this.prisma.$transaction(async (tx) => {
      const { count } = await tx.draftVersion.updateMany({
        where: { id: version.id, status: { in: ['FAILED', 'CANCELLED'] } },
        data: { status: 'QUEUED' },
      });
      if (count === 0) {
        throw new AppException(
          'INVALID_DRAFT_STATE',
          '만들기에 실패했거나 멈춘 버전만 다시 만들 수 있어요.',
        );
      }
      // 묶음이 작업 중(OPEN)인지 묶음 행을 잠그고 확인한다. 승인·보관과 동시에 와도 둘 중 하나만 반영된다.
      // (버전 행 → 묶음 행 순서로 잠근다. 승인 approve도 같은 순서라서 서로 기다리다 막히지 않는다)
      await this.lockOpenDraft(
        tx,
        version.draftId,
        '승인되었거나 보관된 시안 묶음의 버전은 다시 시도할 수 없어요.',
      );
      // 이어서 워크스페이스 → 프로젝트 행 (버전 행 → 묶음 행 → 워크스페이스 행 → 프로젝트 행, lockForGeneration)
      const lock = await this.lockForGeneration(tx, access.project);
      const job = await tx.generationJob.create({
        data: {
          publicId: newPublicId(),
          draftVersionId: version.id,
          provider: this.generator.provider,
          requestedById: userId,
        },
      });
      await this.usage.reserve(tx, lock, {
        workspaceId: access.project.workspaceId,
        projectId: access.project.id,
        generationJobId: job.id,
        quantity: version.imageCount,
        model: modelOfVersion(version), // 다시 만들기도 처음 고른 모델의 단가 그대로
      });
      return { id: job.id, publicId: job.publicId };
    }, RESERVE_TX_OPTIONS); // 사용량을 예약하는 트랜잭션 (usage.service.ts RESERVE_TX_OPTIONS)
    await this.enqueue(job, version.id, {
      draftId: version.draft.publicId,
      versionId: version.publicId,
    });
    return this.detailById(version.id, true);
  }

  /**
   * 대기 중인 생성 취소. 요청한 사람 또는 MANAGER·담당자. 보관된 프로젝트에서도 된다 (파일 상단 주석)
   * 워커가 한 번이라도 시작한 작업(재시도 대기 포함)은 409 INVALID_DRAFT_STATE: 끝까지 만들고 청구한다.
   *
   * [순서]
   *   1) DB: 작업 CANCELLED + 버전 CANCELLED + 사용량 예약 반환 + 활동 기록 (generation.service.ts cancel)
   *      작업 상태를 "아직 진행 중(QUEUED·RUNNING)일 때만" 바꾸는 조건부 update라,
   *      워커가 결과를 반영하는 트랜잭션(SUCCEEDED로 바꾸기)과 동시에 와도 둘 중 하나만 반영된다.
   *        - 취소가 먼저: 워커는 결과를 반영하지 않고, 이번 시도에서 저장한 이미지도 지운다 (청구 없음)
   *        - 워커가 먼저: 버전이 READY가 되어 취소는 409 (이미 만든 이미지는 정상 청구)
   *   2) 큐: 아직 대기·재시도 대기 중인 작업은 큐에서 지운다 (공급사 호출 자체를 하지 않게)
   *      이미 실행 중인 작업은 지울 수 없지만, 워커가 DB 상태를 보고 결과를 저장하지 않는다.
   *      DB를 먼저 바꾸므로 큐 정리에 실패해도(Redis 장애) 워커가 실행할 때 취소된 작업으로 보고 아무것도 하지 않는다.
   *
   * [비용 처리 원칙]  시작 전에 취소하면 예약을 전부 돌려준다. 묶음 보관도 시작 전 작업만 멈춘다.
   * [이미 취소된 버전에 다시 취소 → 200]
   *   취소 버튼을 두 번 누르거나 응답을 받기 전에 다시 보내면, 두 번째 요청은 이미 CANCELLED인 버전을 본다.
   *   바랄 결과(생성이 멈추고 사용량이 반환됨)가 이미 이뤄졌으므로 오류 대신 지금 버전 상세를 돌려준다.
   *   아무것도 바꾸지 않으므로 활동 기록·사용량 반환이 두 번 남지 않는다. 동시에 들어온 두 요청도 같다:
   *   작업을 끝내는 조건부 update(generation.service.ts cancel)는 하나만 성공하고, 진 쪽은 버전이 CANCELLED인 것을 보고 200이다.
   *   READY·FAILED처럼 취소가 아닌 이유로 끝난 버전은 그대로 409다 (취소가 반영되지 않았으므로).
   * 실패: 403 FORBIDDEN (요청자도 MANAGER·담당자도 아닌 참여자), 404 (없음·광고주에게 내부 버전),
   *       409 INVALID_DRAFT_STATE (생성 중이 아님, 그 사이 생성이 끝남)
   */
  async cancel(userId: bigint, vid: string): Promise<VersionDetail> {
    // 생성 중인 버전은 늘 내부(INTERNAL) 버전이라 광고주에게는 여기서 404가 나간다 (requireVersion)
    const { version, access } = await this.requireVersion(userId, vid, 'VIEW');
    if (!access.canEdit && version.requestedById !== userId) {
      throw new AppException('FORBIDDEN', '요청한 사람이나 관리자·담당자만 멈출 수 있어요.');
    }
    // 이미 취소됨 → 200 (위 [이미 취소된 버전에 다시 취소]). 권한 확인(403) 뒤에 본다
    if (version.status === 'CANCELLED') return this.detailById(version.id, true);
    const notCancellable = () =>
      new AppException('INVALID_DRAFT_STATE', '만드는 중인 버전만 멈출 수 있어요.');
    if (!CANCELLABLE_VERSION_STATUSES.includes(version.status)) throw notCancellable();
    // 버전의 가장 최근 생성 작업 (재시도하면 작업이 여러 개다. 진행 중일 수 있는 것은 마지막 작업뿐)
    const job = await this.prisma.generationJob.findFirst({
      where: { draftVersionId: version.id },
      orderBy: { id: 'desc' },
    });
    if (!job) throw notCancellable();
    const cancelled = await this.generation.cancel(job.id, {
      errorCode: 'CANCELLED',
      errorMessage: '만들기를 멈췄어요.',
      actorId: userId,
    });
    if (!cancelled) {
      // 같은 순간 들어온 다른 취소 요청이 먼저 끝냈으면 버전은 CANCELLED다 → 200 (활동 기록·반환은 그쪽이 한 번만 남겼다).
      // 아니면 그 사이 워커가 결과를 반영했거나(READY) 실패로 끝난 것이라 409
      const now = await this.prisma.draftVersion.findUniqueOrThrow({
        where: { id: version.id },
        select: { status: true },
      });
      if (now.status === 'CANCELLED') return this.detailById(version.id, true);
      if (now.status === 'GENERATING')
        throw new AppException(
          'INVALID_DRAFT_STATE',
          '이미 만들기 시작해서 멈출 수 없어요. 끝날 때까지 기다려 주세요.',
        );
      throw notCancellable();
    }
    await this.removeQueuedJob(job.publicId);
    return this.detailById(version.id, true);
  }

  /**
   * 시안 묶음 보관 (쓰지 않기로 한 방향). 최소 권한 MANAGER·담당자. 승인된 묶음은 보관할 수 없다
   *
   * [검토 중이던 버전은 SUPERSEDED로]
   *   보관한 묶음에는 승인·수정 요청을 받지 않는다. 그런데 그 묶음에서 광고주에게 검토 요청해 둔 버전이 IN_REVIEW로 남으면
   *   광고주 화면에는 계속 "검토 중"으로 보이고, 눌러 보면 409로 거절된다. 그래서 같은 트랜잭션에서 검토 중인 버전을
   *   \"검토 끝남\"(SUPERSEDED)으로 바꾼다. 승인으로 다른 버전이 밀려나는 경우와 같은 값이다 (draft-review.service.ts approve).
   *   잠금 순서는 승인과 같다: 묶음의 버전 행들 → 묶음 행 (lockDraftVersions)
   *
   * [진행 중인 생성은 멈춘다]
   *   보관한 묶음은 재시도·검토 요청을 받지 않아 결과를 쓸 수 없는데, 그대로 두면 워커가 끝내고 청구된다(settle).
   *   그래서 커밋 뒤에 QUEUED·GENERATING 버전의 마지막 작업을 cancel()과 같이 취소하고 예약을 돌려준다(usage.release).
   *   커밋 뒤에 하는 이유: generation.cancel은 자기 트랜잭션을 쓰므로, 버전 행을 잠근 보관 트랜잭션 안에서 부르면 서로 기다린다
   */
  async archive(userId: bigint, did: string): Promise<DraftView> {
    const { draft, project } = await this.requireDraftForEdit(userId, did);
    await this.prisma.$transaction(async (tx) => {
      await this.lockDraftVersions(tx, draft.id);
      const { count } = await tx.draft.updateMany({
        where: { id: draft.id, status: 'OPEN' },
        data: { status: 'ARCHIVED' },
      });
      if (count === 0) {
        throw new AppException('INVALID_DRAFT_STATE', '작업 중인 시안 묶음만 보관할 수 있어요.');
      }
      await tx.draftVersion.updateMany({
        where: { draftId: draft.id, reviewStatus: 'IN_REVIEW' },
        data: { reviewStatus: 'SUPERSEDED' },
      });
      await this.activity.record(tx, {
        workspaceId: project.workspaceId,
        projectId: project.id,
        actorId: userId,
        action: 'draft.archived',
        targetType: 'draft',
        targetId: draft.id,
        payload: { draftId: draft.publicId, title: draft.title },
      });
    }, DRAFT_VERSIONS_TX_OPTIONS); // 묶음의 버전 행을 모두 잠그는 트랜잭션 (DRAFT_VERSIONS_TX_OPTIONS)
    // 보관한 방향의 진행 중 생성은 멈춘다 (안 멈추면 워커가 끝내고 settle로 청구된다). 워커가 먼저 끝냈으면 cancel이 false라 그대로 둔다
    const inflight = await this.prisma.draftVersion.findMany({
      where: {
        draftId: draft.id,
        status: { in: [...CANCELLABLE_VERSION_STATUSES] as DraftVersionStatus[] },
      },
      select: { id: true },
    });
    for (const v of inflight) {
      const job = await this.prisma.generationJob.findFirst({
        where: { draftVersionId: v.id },
        orderBy: { id: 'desc' },
      });
      if (!job) continue;
      const cancelled = await this.generation.cancel(job.id, {
        errorCode: 'CANCELLED',
        errorMessage: '시안 묶음을 보관해서 만들기를 멈췄어요.',
        actorId: userId,
      });
      if (cancelled) await this.removeQueuedJob(job.publicId);
    }
    return this.getDraft(userId, did);
  }

  // ---------- 조회 ----------

  /**
   * 프로젝트의 시안 묶음 목록 (최근 변경 순). 광고주에게는 공개된 버전이 있는 묶음만
   * "변경"은 묶음 생성, 수정 시안 요청·재시도, 검토 요청·수정 요청, 승인·보관이다 (lockOpenDraft가 시각을 갱신한다).
   * 생성 결과 반영(READY·FAILED)과 의견은 순서를 바꾸지 않는다
   */
  async listDrafts(userId: bigint, pid: string, page: DraftListQuery = {}): Promise<DraftPage> {
    const access = await this.access.requireProject(userId, pid, 'VIEW');
    const client = isClientOnly(access);
    // 광고주에게 보이는 묶음 조건을 DB 조건으로 둔다. 예전처럼 읽은 뒤 거르면 한 페이지가 limit보다 적게 와서
    // "더 보기"가 비어 보이거나 다음 커서가 어긋난다
    const visible: Prisma.DraftWhereInput = {
      projectId: access.project.id,
      ...(client && { versions: { some: { reviewStatus: { not: 'INTERNAL' } } } }),
    };
    const after = decodeDraftCursor(page.cursor);
    const limit = page.limit ?? DRAFT_PAGE_DEFAULT;
    const [drafts, archivedCount] = await Promise.all([
      this.prisma.draft.findMany({
        // 커서 = 마지막 묶음의 (updatedAt, publicId). 같은 시각 묶음이 페이지 경계에 걸쳐도 빠지거나 겹치지 않게
        // 정렬과 같은 두 칸으로 "그보다 뒤"를 고른다 (offset 방식은 반복 조회 중 순서가 바뀌면 겹치거나 빠진다)
        where: after
          ? {
              ...visible,
              OR: [
                { updatedAt: { lt: after.at } },
                { updatedAt: after.at, publicId: { lt: after.id } },
              ],
            }
          : visible,
        // 만든 사람·요청한 사람은 이름만 쓴다 (PERSON_REF_SELECT). 묶음 × 버전 수만큼 사용자 BLOB을 읽지 않게
        include: {
          createdBy: { select: PERSON_REF_SELECT },
          versions: {
            where: client ? { reviewStatus: { not: 'INTERNAL' } } : undefined,
            include: { requestedBy: { select: PERSON_REF_SELECT } },
            orderBy: { version: 'desc' },
          },
        },
        orderBy: [{ updatedAt: 'desc' }, { publicId: 'desc' }],
        take: limit + 1, // 한 개 더 읽어 다음 페이지가 있는지 안다 (개수를 따로 세지 않게)
      }),
      // 보관함 개수는 받은 페이지와 상관없이 전체로 보여 준다 (FE 보관함 제목의 숫자)
      this.prisma.draft.count({ where: { ...visible, status: 'ARCHIVED' } }),
    ]);
    const more = drafts.length > limit;
    const items = more ? drafts.slice(0, limit) : drafts;
    const last = items.at(-1);
    return {
      items: items.map((d) => toDraftView(d, d.versions)),
      nextCursor: more && last ? encodeDraftCursor(last.updatedAt, last.publicId) : null,
      archivedCount,
    };
  }

  /** 시안 묶음 하나 (버전 목록 포함) */
  async getDraft(userId: bigint, did: string): Promise<DraftView> {
    // 응답에 넣을 만든 사람(createdBy)까지 처음 한 번에 읽는다. 묶음 행은 지우지 않으므로(프로젝트를 실제로 지울 때만
    // 함께 지워진다) 끝에서 다시 읽을 필요가 없다. archive도 상태를 바꾼 "뒤에" 이 함수를 불러 바뀐 상태가 보인다
    const draft = await this.findDraft(did);
    // 참여자가 아닌 프로젝트의 묶음도 없는 묶음과 같은 404로 (asResourceNotFound)
    const access = await this.access
      .requireProject(userId, draft.project.publicId, 'VIEW')
      .catch(asResourceNotFound(draftNotFound));
    const client = isClientOnly(access);
    const versions = await this.prisma.draftVersion.findMany({
      where: { draftId: draft.id, ...(client && { reviewStatus: { not: 'INTERNAL' } }) },
      include: { requestedBy: { select: PERSON_REF_SELECT } },
      orderBy: { version: 'desc' },
    });
    if (client && versions.length === 0) throw draftNotFound();
    return toDraftView(draft, versions);
  }

  /** 버전 상세 (이미지·생성 상태·승인). 생성 진행 상황을 볼 때 이 API를 다시 조회한다 */
  async getVersion(userId: bigint, vid: string): Promise<VersionDetail> {
    // 생성 중에는 화면이 이 API를 계속 다시 부른다. 권한 확인용 읽기와 상세 읽기를 따로 하면 같은 버전을 두 번 읽으므로,
    // 팀용 상세를 한 번 읽어 그 행으로 권한을 확인한다 (확인 순서·문구는 requireVersion과 같다: checkVersion).
    const v = await this.prisma.draftVersion.findUnique({
      where: { publicId: vid },
      include: versionDetailInclude,
    });
    if (!v) throw draftNotFound();
    const { clientOnly } = await this.checkVersion(userId, v, 'VIEW');
    return toVersionDetail(v, !clientOnly);
  }

  /**
   * 생성 전 예상 사용량 (GET /projects/:pid/drafts/estimate). 최소 권한 MANAGER·담당자 (usage.service.ts estimate)
   * 사용량 계산은 usage.service.ts estimate가 하고, 여기서는 "지금 생성을 요청하면 받아 주는지"(allowed)에
   * 보관·종료 여부를 더하고 막히는 이유(reason)를 붙인다.
   *
   * [왜 보관·종료도 allowed에 넣나?]
   *   프론트는 allowed가 false면 생성 버튼을 막고 안내를 띄운다. 전에는 사용량만 봐서 보관·종료된 프로젝트에서도 allowed: true가 나가,
   *   버튼을 누르면 그제야 409 PROJECT_ARCHIVED·PROJECT_CLOSED를 받았다. 같은 판단(projectWriteBlock)을 써서
   *   생성 요청이 실제로 받을지와 어긋나지 않게 한다. 조회라서 오류(409)를 던지지 않고 값으로 알려 준다.
   *   reason은 생성 요청이 돌려줄 오류 코드와 같은 이름이다 (보관·종료가 크레딧보다 먼저: 생성 요청도 그 순서로 확인한다).
   */
  async estimate(
    userId: bigint,
    pid: string,
    imageCount: number,
    modelId?: string,
    versionId?: string,
  ): Promise<DraftUsageEstimate> {
    // 권한 확인(404·403)을 먼저 하고(usage.estimate와 같은 기준), 그때 읽은 프로젝트 행으로 보관·종료 여부도 본다
    // (프로젝트를 다시 읽지 않는다)
    const access = await this.access.requireProject(userId, pid, 'EDIT');
    // 원본 버전을 주면 그 버전의 모델(고쳐서 새로 만들기가 쓰는 값), 아니면 고른 모델 (생략 = 생성 요청과 같은 기본 모델).
    // 원본 버전은 이 프로젝트의 것만 찾는다: 다른 프로젝트 버전 id로 그 모델 단가를 엿보지 못하게 (없으면 404)
    let model: ModelChoice;
    if (versionId) {
      const source = await this.prisma.draftVersion.findFirst({
        where: { publicId: versionId, draft: { projectId: access.project.id } },
      });
      if (!source) throw new AppException('NOT_FOUND', '버전을 찾을 수 없어요.');
      model = await this.aiModels.current(modelOfVersion(source));
    } else {
      model = await this.aiModels.pick(modelId);
    }
    const estimate = await this.usage.estimateFor(access, imageCount, model);
    const blocked = projectWriteBlock(access.project);
    return {
      ...estimate,
      allowed: estimate.allowed && blocked === null,
      // 무료 계정의 크레딧 부족은 생성 요청이 돌려줄 CREDIT_INSUFFICIENT로 (막는 이유는 이것뿐)
      reason: blocked ?? (estimate.allowed ? null : 'CREDIT_INSUFFICIENT'),
    };
  }

  /** GET /projects/:pid/drafts/model-prices  켜진 모델마다 1장 단가를 한 번에 (모델 수만큼 estimate를 부르지 않게) */
  async modelPrices(userId: bigint, pid: string) {
    const access = await this.access.requireProject(userId, pid, 'EDIT');
    const models = await this.prisma.aiModel.findMany({
      where: { enabled: true },
      select: { publicId: true, unitPriceKrw: true, listPriceKrw: true },
    });
    return this.usage.unitPrices(
      access,
      // 모델 단가 → 없으면 기준 단가 (choiceOf와 같은 규칙. 기준 단가를 빼먹으면 요금제 단가로 보였다)
      models.map((m) => {
        const p = m.unitPriceKrw ?? m.listPriceKrw;
        return { id: m.publicId, unitPriceKrw: p === null ? null : Number(p) };
      }),
    );
  }

  // ---------- 다른 서비스와 같이 쓰는 함수 ----------

  /**
   * 버전을 찾고 프로젝트 권한을 확인한다. 광고주에게 INTERNAL 버전은 없는 것처럼 404.
   * (draft-review.service.ts·share-link.service.ts도 이 함수로 권한을 확인한다)
   *
   * [확인 순서: 404(없음·볼 수 없음) → 403(권한 부족) → 409(보관)]
   *   프로젝트 권한은 먼저 "볼 수 있는지(VIEW)"로만 확인하고, 공개 범위(광고주에게 INTERNAL 버전은 없음)를 적용한 뒤에
   *   수정 권한(EDIT)을 본다. 순서가 반대면 광고주가 공개 전 버전에 팀 전용 동작(재시도·검토 요청·공유 링크 만들기)을
   *   보냈을 때 404가 아니라 403이 나가, 그 버전이 있다는 사실이 드러난다. 광고주에게 이미 공개된 버전이면 그대로 403이다.
   *   보관 여부(opts.write)도 같은 이유로 공개 범위·권한을 모두 확인한 뒤에 본다.
   *   참여자가 아닌 프로젝트의 버전도 없는 버전과 같은 404 문구로 응답한다 (asResourceNotFound).
   */
  async requireVersion(
    userId: bigint,
    vid: string,
    level: 'VIEW' | 'EDIT',
    opts: ProjectAccessOptions = {},
  ): Promise<VersionAccess> {
    const version = await this.prisma.draftVersion.findUnique({
      where: { publicId: vid },
      include: { draft: { include: { project: true } } },
    });
    if (!version) throw draftNotFound();
    return { version, ...(await this.checkVersion(userId, version, level, opts)) };
  }

  /** 읽어 둔 버전 행으로 requireVersion의 권한 확인만 한다 (getVersion이 상세 행을 그대로 쓰려고 나눴다) */
  private async checkVersion(
    userId: bigint,
    version: {
      reviewStatus: VersionAccess['version']['reviewStatus'];
      draft: { project: { publicId: string } };
    },
    level: 'VIEW' | 'EDIT',
    opts: ProjectAccessOptions = {},
  ): Promise<Omit<VersionAccess, 'version'>> {
    const access = await this.access
      .requireProject(userId, version.draft.project.publicId, 'VIEW')
      .catch(asResourceNotFound(draftNotFound));
    const clientOnly = isClientOnly(access);
    if (clientOnly && version.reviewStatus === 'INTERNAL') throw draftNotFound();
    if (level === 'EDIT') assertCanEdit(access);
    if (opts.write) assertNotArchived(access.project, access); // 보관·종료 409 (문구는 요청한 사람에게 맞춘다)
    return { access, clientOnly };
  }

  /**
   * 시안 묶음에 대한 팀 전용 쓰기(수정 시안 요청·묶음 보관)의 권한 확인. 최소 권한 MANAGER·담당자, 보관·종료된 프로젝트면 409.
   * 확인 순서는 requireVersion과 같다 (404 → 403 → 409): 광고주에게 공개된 버전이 하나도 없는 묶음은
   * 묶음 조회(getDraft)와 마찬가지로 없는 묶음과 같은 404이고, 공개된 버전이 있는 묶음이면 403이다.
   */
  private async requireDraftForEdit(userId: bigint, did: string) {
    const draft = await this.findDraft(did);
    const access = await this.access
      .requireProject(userId, draft.project.publicId, 'VIEW')
      .catch(asResourceNotFound(draftNotFound));
    if (isClientOnly(access)) {
      const visible = await this.prisma.draftVersion.count({
        where: { draftId: draft.id, reviewStatus: { not: 'INTERNAL' } },
      });
      if (visible === 0) throw draftNotFound();
    }
    assertCanEdit(access);
    assertNotArchived(access.project, access);
    return { draft, project: access.project };
  }

  /**
   * 트랜잭션 안에서 시안 묶음의 버전 행을 모두 잠근다(FOR UPDATE). 승인·승인 취소·묶음 보관이 묶음 행보다 먼저 부른다.
   *
   * [왜 묶음 행보다 먼저, 버전 행을 모두 잠그나?]
   *   승인·보관은 묶음 행을 바꾸고, 같은 묶음에서 아직 검토 중인 다른 버전들까지 SUPERSEDED로 바꾼다(승인 취소는 되돌린다).
   *   그런데 검토 요청·수정 요청·재시도는 "버전 행 → 묶음 행" 순서로 잠근다 (lockOpenDraft). 승인이 묶음 행을 쥔 채
   *   다른 버전 행을 기다리면, 그 버전 행을 쥔 채 묶음 행을 기다리는 요청과 서로를 기다려 DB가 한쪽을 교착으로 취소한다(500).
   *   그래서 바꿀 수 있는 버전 행을 묶음 행보다 먼저, 모두 잠근다. 그러면 위 요청들과 같은 "버전 행 → 묶음 행" 순서가 되고,
   *   승인끼리·승인 취소·보관끼리도 같은 순서(버전 번호 순, 이 묶음의 인덱스를 읽는 순서)로 잠가 서로 엇갈리지 않는다.
   *   버전 행을 쥔 채 묶음 행을 기다리는 쪽은 아직 묶음 행을 잡지 않은 이쪽을 기다리지 않으므로 먼저 끝나고, 이쪽은 그 결과를 본다.
   * 트랜잭션은 DRAFT_VERSIONS_TX_OPTIONS(READ COMMITTED)로 연다 (빈틈 잠금 때문에, 그 옵션의 주석).
   */
  async lockDraftVersions(tx: Prisma.TransactionClient, draftId: bigint): Promise<void> {
    await tx.$queryRaw`SELECT id FROM draft_versions WHERE draft_id = ${draftId} ORDER BY version FOR UPDATE`;
  }

  /**
   * 트랜잭션 안에서 시안 묶음 행을 잠그고(FOR UPDATE) 지금 상태가 OPEN인지 확인한다. 아니면 409 INVALID_DRAFT_STATE.
   *
   * [왜 트랜잭션 밖의 확인만으로는 안 되나?]
   *   요청 처음에 읽은 묶음 상태는 그 뒤 승인·보관이 커밋되면 바로 낡은 값이 된다.
   *   잠금 읽기는 가장 최근에 커밋된 값을 읽고, 승인·보관(drafts.status를 바꾸는 update)이 끝날 때까지 기다리므로
   *   "확인한 뒤 바뀌는" 틈이 없다. 잠금은 이 트랜잭션이 끝날 때 풀린다.
   * (draft-review.service.ts의 검토 요청·수정 요청도 이 함수를 쓴다)
   *
   * [묶음의 마지막 변경 시각(updatedAt)도 여기서 갱신한다]
   *   이 함수를 부르는 동작(수정 시안 요청·재시도·검토 요청·수정 요청)은 모두 묶음의 진행 상황을 바꾸지만,
   *   바꾸는 행은 버전 행뿐이라 묶음 행의 updatedAt(Prisma @updatedAt, 묶음 행을 쓸 때만 바뀜)은 그대로였다.
   *   그러면 묶음 목록(listDrafts, 최근 변경 순)에서 방금 새 버전을 검토 요청한 오래된 묶음이
   *   아무 일도 없던 새 묶음보다 아래에 놓이고, 응답의 updatedAt도 낡은 값이 된다.
   *   바로 위에서 이 행을 배타 잠금으로 잡았으므로 같은 행을 쓰는 것은 잠금을 새로 늘리지 않는다 (잠금 순서 그대로).
   *   거절(409)되면 트랜잭션이 함께 취소되어 시각도 바뀌지 않는다.
   */
  async lockOpenDraft(
    tx: Prisma.TransactionClient,
    draftId: bigint,
    message: string,
  ): Promise<void> {
    const rows = await tx.$queryRaw<
      { status: string }[]
    >`SELECT status FROM drafts WHERE id = ${draftId} FOR UPDATE`;
    if (rows[0]?.status !== 'OPEN') throw new AppException('INVALID_DRAFT_STATE', message);
    await tx.draft.update({ where: { id: draftId }, data: { updatedAt: new Date() } });
  }

  async detailById(versionId: bigint, forTeam: boolean): Promise<VersionDetail> {
    const v = await this.prisma.draftVersion.findUniqueOrThrow({
      where: { id: versionId },
      include: versionDetailInclude,
    });
    return toVersionDetail(v, forTeam);
  }

  // ---------- 내부 함수 ----------

  /** 버전 행 + 생성 작업 행을 만든다 (트랜잭션 안에서, lockForGeneration으로 잠근 뒤) */
  private async createVersionRow(
    tx: Prisma.TransactionClient,
    lock: ReserveLock,
    p: {
      project: { id: bigint; workspaceId: bigint };
      draftId: bigint;
      version: number;
      brief: Brief;
      references: string[];
      documents: string; // 프로젝트 PDF 문서에서 뽑은 글 (없으면 빈 문자열, document-notes.ts)
      instructions: string | null;
      previousInstructions: string[]; // 이어받는 이전 지시들, 오래된 것 → 최근 것 (earlierInstructions)
      sourceVersionId: bigint | null;
      imageCount: number;
      model: ModelChoice; // 고른 AI 모델 (버전에 적어 두고 예약 단가로 쓴다)
      userId: bigint;
    },
  ): Promise<{
    versionId: bigint;
    versionPublicId: string;
    job: NewJobRef;
  }> {
    const prompt = buildDraftPrompt({
      brief: {
        productName: p.brief.productName,
        productFeatures: p.brief.productFeatures,
        purpose: p.brief.purpose,
        mood: p.brief.mood as string[],
        color: p.brief.color as string[],
        lighting: p.brief.lighting as string[],
        composition: p.brief.composition as string[],
      },
      instructions: p.instructions,
      documents: p.documents,
      previousInstructions: p.previousInstructions,
      // 제품 사진을 똑같이 맞추라는 지시는 생성기가 사진을 실제로 받을 때만 넣는다 (image-generator.ts usesReferences).
      // 안 받는데 지시만 넣으면 모델은 없는 사진을 따라 하려 하고, 팀이 보는 프롬프트도 사진을 쓴 것처럼 보인다
      hasReferenceImages: p.references.length > 0 && this.generator.usesReferences === true,
    });
    const version = await tx.draftVersion.create({
      data: {
        publicId: newPublicId(),
        draftId: p.draftId,
        version: p.version,
        instructions: p.instructions,
        prompt,
        briefVersion: p.brief.version,
        referenceFileIds: p.references,
        imageCount: p.imageCount,
        sourceVersionId: p.sourceVersionId,
        requestedById: p.userId,
        imageModel: p.model.model,
        modelLabel: p.model.label,
        modelUnitPriceKrw: p.model.unitPriceKrw,
      },
    });
    const job = await tx.generationJob.create({
      data: {
        publicId: newPublicId(),
        draftVersionId: version.id,
        provider: this.generator.provider,
        requestedById: p.userId,
      },
    });
    // 사용량 예약. 무료 계정의 크레딧이 모자라면 여기서 오류가 나고, 같은 트랜잭션이라 위의 버전·작업도 함께 취소된다
    await this.usage.reserve(tx, lock, {
      workspaceId: p.project.workspaceId,
      projectId: p.project.id,
      generationJobId: job.id,
      quantity: p.imageCount,
      model: p.model,
    });
    return {
      versionId: version.id,
      versionPublicId: version.publicId,
      job: { id: job.id, publicId: job.publicId },
    };
  }

  /**
   * 생성 요청(사용량 예약) 트랜잭션에서 워크스페이스 행 → 프로젝트 행 순서로 잠근다.
   * 돌려준 값을 usage.reserve()에 넘긴다.
   *
   * [잠금 순서: (버전 행 →) (묶음 행 →) 워크스페이스 행 → 프로젝트 행]
   *   생성 요청 트랜잭션은 묶음·버전·예약·활동 기록을 넣으면서 외래 키 확인으로 프로젝트·워크스페이스 행에 공유 잠금을 걸고,
   *   첫 시안이면 프로젝트 상태를 바꾸며(systemTransition) 프로젝트 행을 배타 잠금으로 올린다.
   *   브리프 저장·검토 요청·승인·프로젝트 상태 변경도 워크스페이스 행 → 프로젝트 행(배타) 순서로 잠근다.
   *   생성 요청이 행을 넣으면서 프로젝트 행을 먼저 쥔 뒤 워크스페이스 행을 잠그면 이 순서와 엇갈리고,
   *   같은 프로젝트의 생성 요청 두 개가 둘 다 공유 잠금을 쥔 채 배타 잠금을 기다리면 서로를 기다리게 된다.
   *   어느 쪽이든 DB가 한쪽을 교착으로 취소해 요청이 500으로 끝난다.
   *   그래서 행을 넣기 전에 워크스페이스 행(사용량 예약용, usage.service.ts lockWorkspaceForReserve)을 잡고,
   *   이어서 프로젝트 행을 처음부터 배타 잠금으로 잡는다. 같은 프로젝트의 요청은 차례로 처리되고, 다른 쓰기와도 순서가 같다.
   *   버전·묶음 행을 잠가야 하는 경로(재시도, 수정 시안)는 그 잠금을 먼저 잡는다 (승인·검토 요청과 같은 순서).
   *
   * [청구 계정 행은 프로젝트 행 다음]  워크스페이스 행(공유) → 프로젝트 행(배타) → 청구 계정(대표) 행
   *   요금제가 계정 단위라 크레딧으로만 만드는 무료 계정이면 대표의 사용자 행을 배타 잠금으로 잡는다 (usage.service.ts lockWorkspaceForReserve).
   *   그 잠금을 프로젝트 행보다 먼저 잡으면, 같은 프로젝트의 브리프 저장(프로젝트 행 배타 → 활동 기록 INSERT의 외래 키 확인으로
   *   작성자 = 대표의 사용자 행 공유 잠금)과 서로를 기다려 교착이 난다. 사용자 행을 프로젝트 행 뒤에 잡으면 브리프 저장은
   *   프로젝트 행에서 먼저 기다리므로 엇갈리지 않는다. 같은 계정의 다른 프로젝트 요청은 사용자 행에서 차례로 줄을 선다.
   *
   * 프로젝트 행 잠금(access.service.ts lockWritableProject)은 보관 여부도 다시 확인한다.
   * 트랜잭션 밖의 확인 뒤 보관이 커밋됐으면 여기서 409 PROJECT_ARCHIVED로 끝나 생성·예약이 남지 않는다.
   */
  private async lockForGeneration(
    tx: Prisma.TransactionClient,
    project: { id: bigint; workspaceId: bigint },
  ): Promise<ReserveLock> {
    // 프로젝트 행(그 안에서 워크스페이스 행 공유 잠금부터) → 청구 계정 행 (위 [청구 계정 행은 프로젝트 행 다음])
    await this.access.lockWritableProject(tx, project);
    return this.usage.lockWorkspaceForReserve(tx, project.workspaceId);
  }

  /**
   * 취소한 생성 작업을 큐에서 지운다 (대기·재시도 대기 중이면 공급사를 호출하지 않게).
   * 실행 중인 작업은 BullMQ가 지우기를 거절하고(잠금), 큐에 이미 없을 수도 있다. 어느 경우든 DB가 이미
   * 취소 상태라 워커가 실행해도 아무것도 하지 않으므로, 실패는 로그만 남기고 응답에는 영향을 주지 않는다.
   */
  private async removeQueuedJob(jobPublicId: string): Promise<void> {
    try {
      // 큐 작업 ID = generation_jobs.public_id (enqueue)
      await (await this.queue.getJob(jobPublicId))?.remove();
    } catch (e) {
      this.logger.warn(`취소한 생성 작업을 큐에서 지우지 못함 job=${jobPublicId}: ${String(e)}`);
    }
  }

  /**
   * 생성 작업을 큐에 넣는다. (트랜잭션 커밋 후 호출)
   * 큐(Redis)에 연결할 수 없으면 버전이 영원히 QUEUED로 남지 않도록 FAILED로 표시하고 오류를 돌려준다.
   * → 나중에 재시도 API로 다시 넣을 수 있다.
   * Redis가 내려가 있으면 queue.add가 기다리지 않고 바로 오류를 낸다 (core/infra/queue/queues.ts queueConnection).
   *
   * [오류 응답: 503 QUEUE_UNAVAILABLE + details에 묶음·버전 ID]
   *   이 시점에는 묶음·버전이 이미 커밋돼 있다 (버전은 FAILED, 예약은 반환). 전에는 ID 없는 500 INTERNAL_ERROR를 돌려줘서,
   *   클라이언트는 무엇이 만들어졌는지 모른 채 같은 요청을 다시 보냈고, 그때마다 실패한 묶음이 하나씩 더 쌓였다.
   *   일시적인 장애라는 뜻으로 503을 쓰고, details[0]의 versionId로 재시도(POST /draft-versions/:vid/retry)하면
   *   새 묶음을 만들지 않고 같은 버전을 다시 생성한다.
   *
   * [큐 호출의 오류가 "등록되지 않았다"는 뜻은 아니다]
   *   Redis가 명령을 실행한 뒤 응답만 잃거나 연결이 끊기면, 호출한 쪽은 오류를 받지만 작업은 큐에 들어가 있다.
   *   그동안 워커가 그 작업을 가져가 생성·정산(CONFIRM)까지 끝냈을 수도 있다. 이때 무조건 작업·버전을 FAILED로 바꾸고
   *   예약을 반환하면, 성공한 생성이 실패로 보이고 원장에는 확정과 반환이 함께 남는다.
   *   그래서 오류를 받으면 failIfNotStarted로 "아직 아무도 시작하지 않은 작업"일 때만 실패로 정리한다.
   *     - 정리했으면 → 503 QUEUE_UNAVAILABLE (위 내용 그대로)
   *     - 워커가 이미 가져갔으면(RUNNING, 재시도 대기 중인 QUEUED, SUCCEEDED, 워커가 실패 처리한 FAILED, 그 사이 취소된 CANCELLED)
   *       → 등록은 실제로 된 것이므로 건드리지 않고 정상으로 끝낸다. 호출한 쪽은 지금 버전 상세를 응답한다
   *         (이미 READY일 수도, 아직 생성 중일 수도 있다. 결과는 평소처럼 버전 상세로 확인한다).
   *         503을 주면 클라이언트는 실패로 알고 재시도하는데, 버전이 FAILED가 아니라 재시도도 409로 거절되고
   *         이미 확정된 사용량만 남아 원인을 알 수 없게 된다.
   *
   * [정리한 뒤에 큐의 작업이 실행되면]
   *   등록 여부가 불확실한 상태에서 실패로 정리했는데 작업이 실제로는 큐에 있었다면, 워커가 나중에 그 작업을 가져가도
   *   generation.service.ts run()이 "이미 끝난 작업"(FAILED)으로 보고 아무것도 하지 않는다 (공급사 호출·청구 없음).
   *   정리 트랜잭션은 작업 행을 잠그고 하므로, 워커의 시작(QUEUED → RUNNING 조건부 update)과는 둘 중 하나만 반영된다.
   *
   * [정리 트랜잭션 자체가 실패하면]  (DB 오류 등)
   *   작업·버전은 QUEUED, 예약은 그대로 남고 오류가 나간다. 작업이 실제로 큐에 들어갔다면 워커가 평소처럼 처리한다.
   *   들어가지 않았다면 주기 점검(generation-sweeper.ts)이 "DB에서는 오래 QUEUED인데 큐에는 없는 작업"으로 찾아
   *   failUnfinished로 FAILED + 예약 반환을 한다. 그래서 어느 쪽이든 결국 정리된다.
   */
  private async enqueue(job: NewJobRef, versionId: bigint, target: EnqueueTarget): Promise<void> {
    try {
      // generation_jobs.public_id를 BullMQ 작업 ID로도 써서, 같은 작업이 두 번 들어가지 않게 한다
      await this.queue.add(
        'generate',
        { jobId: job.publicId },
        { ...GENERATION_JOB_OPTIONS, jobId: job.publicId },
      );
    } catch (e) {
      this.logger.error(`작업 큐 추가 실패 job=${job.publicId}: ${String(e)}`);
      if (!(await this.failIfNotStarted(job, versionId))) {
        this.logger.warn(
          `작업 큐 추가가 오류를 냈지만 작업은 이미 워커가 가져감 job=${job.publicId}: 등록된 것으로 보고 그대로 둔다`,
        );
        return;
      }
      throw new AppException(
        'QUEUE_UNAVAILABLE',
        '시안 만들기를 시작하지 못했어요. 잠시 뒤 이 버전을 다시 만들어 주세요.',
        [target],
      );
    }
  }

  /**
   * 큐에 넣지 못한(그렇게 보이는) 생성 작업을, 아직 아무도 시작하지 않았을 때만 실패로 정리한다 (enqueue 주석).
   *   작업 FAILED (QUEUE_UNAVAILABLE) + 버전 FAILED (이 작업이 버전의 마지막 작업일 때만) + 예약 반환 (정산 전일 때만)
   * @returns 이번 호출로 정리했으면 true (→ 503), 워커가 이미 가져간 작업이라 그대로 두었으면 false (→ 정상 응답)
   *
   * ["아직 시작하지 않음"의 기준: status = QUEUED 이고 started_at이 없다]
   *   워커는 실행을 시작하는 트랜잭션에서 작업을 RUNNING으로 바꾸고 started_at을 적는다 (generation.service.ts run).
   *   재시도할 오류로 다시 QUEUED가 되어도 started_at은 남는다. 그래서 started_at이 있으면 큐에 들어가 실행된 적이 있는 작업이다.
   *   그 밖의 상태(RUNNING·SUCCEEDED·FAILED·CANCELLED)는 워커·취소·주기 점검이 이미 다루었고, 정산도 그쪽이 같은 트랜잭션에서 했다.
   *
   * [잠금 순서: 작업 행 → 버전 행 → (원장 INSERT의 외래 키 확인으로) 워크스페이스·프로젝트 행 공유 잠금]
   *   작업을 끝내는 다른 트랜잭션(결과 반영, 마지막 실패, cancel, failUnfinished)과 같은 순서다 (generation.service.ts 상단 [잠금 순서]).
   *   1) 작업 행을 FOR UPDATE로 잡고 상태를 읽는다. 워커의 시작·결과 반영도 이 행을 먼저 잡으므로,
   *      이 트랜잭션이 끝날 때까지 기다렸다가 FAILED를 보고 아무것도 하지 않는다. 반대로 워커가 먼저면 여기서 그 결과를 본다.
   *      그래서 "시작 전인지 확인 → 실패 기록 → 예약 반환"이 워커의 정산과 섞이지 않는다.
   *   2) 버전은 이 작업이 그 버전의 마지막 생성 작업이고 아직 생성 중일 때만 바꾼다 (failUnfinished와 같은 규칙).
   *      오래된 작업의 정리가 재시도로 붙은 새 작업의 버전 상태를 덮어쓰지 않게 한다.
   *   3) 예약 반환은 정산 전인 작업에만 기록된다 (usage.service.ts release). 작업 행을 잡은 채라 그 사이 정산이 끼어들 수 없다.
   *   워크스페이스·프로젝트 행은 명시적으로 잠그지 않는다: 이 트랜잭션은 새 행을 만들지 않으므로
   *   생성 요청의 "워크스페이스 행 → 프로젝트 행 → 새 작업 행" 순서와 엇갈리는 잠금이 없다.
   */
  private async failIfNotStarted(job: NewJobRef, versionId: bigint): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      const [row] = await tx.$queryRaw<{ status: string; started_at: Date | null }[]>`
        SELECT status, started_at FROM generation_jobs WHERE id = ${job.id} FOR UPDATE`;
      // 작업 행이 없으면(프로젝트·워크스페이스가 완전히 지워짐) 바꿀 것이 없다. 등록되지 않은 것으로 보고 503을 준다
      if (!row) return true;
      if (row.status !== 'QUEUED' || row.started_at !== null) return false;

      await tx.generationJob.update({
        where: { id: job.id },
        data: {
          status: 'FAILED',
          errorCode: 'QUEUE_UNAVAILABLE',
          errorMessage: '작업 큐에 연결할 수 없어요.',
          finishedAt: new Date(),
        },
      });
      // 버전 행 잠금 → 더 나중 작업이 있는지 일반 조회 → 아직 생성 중일 때만 FAILED
      // (generation.service.ts endVersionIfLatest와 같은 방식: 나중 작업의 유무를 잠그는 조건으로 넣지 않는다)
      await tx.$queryRaw`SELECT id FROM draft_versions WHERE id = ${versionId} FOR UPDATE`;
      const later = await tx.generationJob.count({
        where: { draftVersionId: versionId, id: { gt: job.id } },
      });
      if (later === 0) {
        await tx.draftVersion.updateMany({
          where: { id: versionId, status: { in: ['QUEUED', 'GENERATING'] } },
          data: { status: 'FAILED' },
        });
      }
      // 생성이 시작되지도 않았으므로 예약을 돌려준다 (이미 정산된 작업이면 release가 아무것도 하지 않는다)
      await this.usage.release(tx, job.id);
      return true;
    }, QUEUE_RECOVERY_TX_OPTIONS);
  }

  /**
   * 수정 시안이 이어받을 이전 지시들. 원본 버전에서 source_version_id를 따라 거슬러 올라가며 모으고,
   * 오래된 것 → 최근 것 순서로 돌려준다 (draft-prompt.ts가 이 순서대로 번호를 붙여 넣는다).
   *
   * [왜 원본 버전의 지시만으로는 부족한가?]
   *   버전에 저장되는 instructions는 그 버전에서 새로 적은 지시뿐이다. 전에는 원본의 지시만 넘겨서
   *   v1 "빨간 리본" → v2 "정면 시점" → v3 "조명 더 밝게"로 이어 고치면 v3의 프롬프트에 v1의 빨간 리본이 빠졌다.
   *   지금 생성 경로는 원본 이미지를 수정 입력으로 넘기지 않으므로(openai-image.generator.ts [참조 이미지]),
   *   이미지가 앞선 지시를 대신 기억하지도 않는다. 그래서 고친 경로(원본의 원본 …)의 지시를 모두 다시 넘긴다.
   *   스키마를 바꾸지 않고 이미 저장된 source_version_id 연결만으로 경로를 되짚는다.
   *
   * [충돌하는 지시]
   *   "빨간 리본" 뒤에 "리본 빼기"처럼 앞의 지시를 뒤집는 지시가 올 수 있다. 지시를 해석해 합치지는 않고,
   *   순서를 그대로 넘기면서 프롬프트에 "나중 지시가 앞의 지시를, 이번 지시가 전부를 이긴다"고 적는다 (draft-prompt.ts).
   *   프롬프트 길이가 넘치면 가장 오래된 지시부터 줄어든다 (같은 파일).
   *
   * [넘기지 않는 지시]
   *   - 원본 버전: includeSource가 false면 뺀다. 원본을 지정하지 않았는데 실패·취소된 버전이 원본이 된 경우다 (createVersion)
   *   - 원본보다 앞선 버전: 실패·취소(ABANDONED_VERSION_STATUSES)로 끝난 버전의 지시는 뺀다.
   *     결과 없이 끝난 지시는 버린 방향이거나 공급사가 거절한 지시라, 다시 넣으면 버린 방향이 되살아나거나 또 거절된다
   *     (원본을 고를 때 실패·취소 버전을 건너뛰는 것과 같은 이유, findSource).
   *     직접 고른 원본만 예외로 상태와 관계없이 넘기므로(고른 사람의 뜻), 그 원본의 지시는 바로 다음 버전에만 들어가고
   *     그 뒤 버전에서는 이 규칙으로 빠진다. 그 지시를 계속 살리려면 그 버전을 재시도해 이미지를 만들면 된다 (상태가 READY로 바뀜).
   *     생성 중(QUEUED·GENERATING)인 버전은 아직 결과를 모를 뿐 버린 것이 아니므로 넘긴다.
   *   - 빈 지시(첫 버전을 지시 없이 만든 경우 등)는 넣을 것이 없어 건너뛴다.
   *
   * [상한] 원본 포함 MAX_INSTRUCTION_HISTORY개 버전까지만 거슬러 올라간다. 다른 묶음의 버전을 가리키거나(정상이면 없음)
   *   연결이 끊긴(원본 삭제로 NULL) 곳에서 멈추고, 같은 버전을 두 번 만나면(정상이면 없음) 멈춘다.
   * 버전의 지시·원본 연결은 만든 뒤 바뀌지 않으므로 트랜잭션 밖에서 읽는다 (findSource와 같음)
   */
  private async earlierInstructions(
    source: {
      id: bigint;
      draftId: bigint;
      instructions: string | null;
      sourceVersionId: bigint | null;
    },
    includeSource: boolean,
  ): Promise<string[]> {
    const newestFirst: string[] = [];
    if (includeSource && source.instructions?.trim()) newestFirst.push(source.instructions);
    const seen = new Set<bigint>([source.id]);
    let parentId = source.sourceVersionId;
    for (let depth = 1; parentId !== null && depth < MAX_INSTRUCTION_HISTORY; depth++) {
      if (seen.has(parentId)) break;
      seen.add(parentId);
      const parent = await this.prisma.draftVersion.findUnique({
        where: { id: parentId },
        select: { draftId: true, status: true, instructions: true, sourceVersionId: true },
      });
      if (!parent || parent.draftId !== source.draftId) break;
      if (!ABANDONED_VERSION_STATUSES.includes(parent.status) && parent.instructions?.trim()) {
        newestFirst.push(parent.instructions);
      }
      parentId = parent.sourceVersionId;
    }
    return newestFirst.reverse();
  }

  /**
   * 수정 시안의 원본 버전을 찾는다. 없으면 null (404는 호출한 쪽이 낸다).
   *   sourceVersionId를 지정하면: 이 묶음의 그 버전
   *   지정하지 않으면: 이 묶음에서 이미지가 만들어진(READY) 가장 최근 버전, 그런 버전이 없으면 가장 최근 버전
   *
   * [지정하지 않았을 때 왜 READY 버전을 먼저 고르나?]
   *   전에는 상태와 관계없이 번호가 가장 큰 버전을 골랐다. 마지막 버전이 실패·취소된 경우
   *   (예: v1 READY → v2 공급사 거절로 FAILED 또는 방향이 바뀌어 CANCELLED)
   *   v3의 프롬프트에 v2의 지시가 "이전 방향"으로 들어가, 버린 방향이 다시 반영되거나 거절된 지시로 또 거절됐다.
   *   고치는 대상은 실제로 결과(이미지)가 있는 버전이어야 하므로 READY 중 가장 최근 것을 고른다.
   *   같은 지시로 다시 만들고 싶으면 재시도(POST /draft-versions/:vid/retry)를 쓴다.
   *   생성 중(QUEUED·GENERATING) 버전도 아직 결과가 없어 같은 이유로 건너뛴다.
   */
  private async findSource(draftId: bigint, sourceVersionId: string | null | undefined) {
    if (sourceVersionId) {
      return this.prisma.draftVersion.findFirst({ where: { draftId, publicId: sourceVersionId } });
    }
    const latestReady = await this.prisma.draftVersion.findFirst({
      where: { draftId, status: 'READY' },
      orderBy: { version: 'desc' },
    });
    return (
      latestReady ??
      this.prisma.draftVersion.findFirst({ where: { draftId }, orderBy: { version: 'desc' } })
    );
  }

  private async latestBrief(projectId: bigint): Promise<Brief> {
    const brief = await this.prisma.brief.findFirst({
      where: { projectId },
      orderBy: { version: 'desc' },
    });
    if (!brief) {
      throw new AppException(
        'BRIEF_REQUIRED',
        '브리프를 먼저 저장해 주세요. AI 시안은 브리프를 바탕으로 만들어요.',
      );
    }
    return brief;
  }

  /**
   * 참조로 넘길 사진의 public_id. 제품 사진(최대 4) → 참고 사진(최대 2) → 문서 중 그림 파일(최대 1) 순서, 종류마다 최근 업로드 순.
   * 문서의 PDF는 이미지 모델이 받지 못해 넣지 않는다 (그림 파일만)
   */
  private async referenceFileIds(projectId: bigint): Promise<string[]> {
    const groups = await Promise.all(
      (['PRODUCT_PHOTO', 'REFERENCE', 'ETC'] as const).map((kind) =>
        this.prisma.file.findMany({
          where: { projectId, kind, deletedAt: null, mimeType: { startsWith: 'image/' } },
          orderBy: { createdAt: 'desc' },
          take: MAX_REFERENCE_IMAGES[kind],
          select: { publicId: true },
        }),
      ),
    );
    return groups.flat().map((f) => f.publicId);
  }

  /** 시안 묶음 + 프로젝트 공개 ID + 만든 사람 (없으면 404). 묶음 응답(getDraft)에 쓸 만든 사람까지 한 번에 읽는다 */
  private async findDraft(did: string) {
    const draft = await this.prisma.draft.findUnique({
      where: { publicId: did },
      include: {
        project: { select: { publicId: true } },
        createdBy: { select: PERSON_REF_SELECT },
      },
    });
    if (!draft) throw draftNotFound();
    return draft;
  }
}

/** 수정 권한(MANAGER·담당자)이 없으면 403. 공개 범위(404)를 확인한 뒤에 부른다 (requireVersion [확인 순서]) */
function assertCanEdit(access: ProjectAccess): void {
  if (!access.canEdit) throw new AppException('FORBIDDEN', '이 일을 할 권한이 없어요.');
}

/** 버전에 적어 둔 모델 정보 (재시도·고쳐서 새로 만들기가 원래 버전 값을 그대로 쓴다) */
function modelOfVersion(v: {
  imageModel: string | null;
  modelLabel: string | null;
  modelUnitPriceKrw: Prisma.Decimal | null;
}): ModelChoice {
  return {
    model: v.imageModel,
    label: v.modelLabel,
    unitPriceKrw: v.modelUnitPriceKrw === null ? null : Number(v.modelUnitPriceKrw),
  };
}
