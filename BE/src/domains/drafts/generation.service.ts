// AI 시안 이미지 생성 작업 처리. (2차, domains/drafts/generation.worker.ts가 작업 큐에서 꺼내 호출)
//
// [작업 한 건의 흐름]
//   0) 프로젝트·워크스페이스가 삭제됐으면 AI를 호출하지 않고 취소 (생성 후 저장 직전에도 한 번 더 확인)
//   1) 작업·버전 상태를 RUNNING·GENERATING으로
//   2) 참조 제품 사진을 저장소에서 읽고(참조 사진을 쓰는 생성기만), 브리프 힌트와 함께 AI 생성기 호출 (core/infra/ai/)
//   3) 받은 이미지를 시안 이미지(DRAFT_IMAGE)로 저장 → 썸네일·서명 URL 다운로드가 그대로 동작
//   4) 작업 SUCCEEDED + 버전 READY + 원가·사용량 기록 + 사용량 원장 확정 (usage.service.ts)
//
// [실패하면]
//   재시도할 만한 오류(공급사 일시 장애 등)이고 시도 횟수가 남았으면 → 오류를 다시 던져 큐가 잠시 뒤 재시도
//   그 외(재시도해도 안 되는 오류, 마지막 시도) → 작업·버전을 FAILED로 표시하고 예약을 반환한 뒤 끝낸다
//   (FAILED 버전은 재시도 API로 다시 요청할 수 있다: draft.service.ts의 retry)
//   고객에게는 오류 코드별로 정해 둔 문구만 저장하고, 오류 원문은 서버 로그에만 남긴다 (generation-error.ts)
//
// [큐가 작업을 끝내지 못한 경우] → failUnfinished
//   위의 정리는 run() 안에서 오류를 잡았을 때만 일어난다. 그 밖에서 작업이 끝나 버리는 경우가 있다.
//     - 마지막 시도에서 try 블록 밖(삭제 확인, RUNNING으로 바꾸기)의 DB 오류로 run()이 예외를 던짐
//     - 처리 중 서버가 여러 번 재시작되어 큐가 작업을 "멈춘 작업"으로 보고 실패 처리
//     - Redis 데이터가 사라져 작업 자체가 없어짐
//   이때 DB에는 작업 QUEUED·RUNNING, 버전 QUEUED·GENERATING, 예약(RESERVE)이 그대로 남는다.
//   재시도 API는 FAILED만 받고, 정산되지 않은 예약은 한도 계산에서 계속 빠지므로 그대로 두면 복구할 수 없다.
//   그래서 워커의 실패 이벤트(generation.worker.ts)와 주기 점검(generation-sweeper.ts)이 failUnfinished로
//   작업·버전을 FAILED로 바꾸고 예약을 반환한다.
//   이렇게 바깥에서 먼저 끝낼 수 있으므로, run()의 상태 변경은 모두 "아직 진행 중일 때만" 바꾸는 조건부 update다.
//
// [취소] → cancel  (사용자의 생성 취소 draft.service.ts cancel, 프로젝트 삭제)
//   작업·버전을 CANCELLED로 바꾸고 예약을 반환한다. failUnfinished처럼 바깥에서 먼저 끝내는 경우라서
//   run()은 위의 조건부 update로 결과를 반영하지 않는다. 추가로:
//     - 공급사 호출이 끝난 뒤 이미지를 저장하기 전에 작업이 아직 진행 중인지 한 번 더 보고, 끝났으면 저장하지 않는다
//     - 저장한 뒤 결과 반영이 거절되면(그 사이 취소·실패 처리됨) 이번 시도에서 저장한 이미지를 지운다
//       (취소·실패한 버전에 이미지가 남아 보이지 않게. 다른 시도가 저장한 이미지는 건드리지 않는다)
//     - 취소·실패로 버전을 끝내는 쪽(cancel, failUnfinished, 마지막 시도의 실패)도 같은 트랜잭션에서
//       그 버전에 이미 저장돼 있던 이미지를 지운다 (워커가 저장 직후 멈춰 위의 정리가 일어나지 않는 경우 대비)
//     - 취소된 작업이면 공급사가 알려준 원가·사용량을 작업 행에 내부용으로 남긴다 (고객 청구는 없음)
//
// [같은 작업이 겹쳐 실행될 때: 결과를 반영한 실행의 이미지만 남긴다]
//   큐가 같은 작업을 다시 넘겨주면(처리가 오래 걸려 멈춘 것으로 판정 등) 같은 작업의 실행 둘이 함께 돌 수 있다.
//   두 실행이 각자 이미지를 저장하면 버전에 두 벌이 섞이고(같은 sortOrder가 겹침) 청구 장수와 보이는 장수가 달라진다.
//   그래서 "어느 실행의 이미지인가"를 실행마다 따로 기억하고, 결과를 반영한 실행의 이미지만 남긴다.
//     - 실행의 구분: 이번 실행이 INSERT한 이미지 행의 id 목록(savedFileIds). 행 id는 그 실행만 가지므로 따로 열을 두지 않는다.
//     - 저장: 이미지 행은 "작업 행을 잠그고 아직 RUNNING인지" 확인한 트랜잭션에서만 넣는다 (assertStillRunning).
//       결과 반영·취소·실패 처리도 같은 작업 행을 먼저 잡으므로, 작업이 끝난 뒤에는 어느 실행도 이미지를 더할 수 없다.
//     - 결과 반영: 작업 행을 잡은 트랜잭션에서 "내 이미지가 모두 남아 있는지" 확인한 뒤, 그 버전의 나머지 이미지
//       (겹친 다른 실행이 그 사이 저장한 것)를 함께 지운다. 커밋 시점에 보이는 이미지는 반영한 실행의 것뿐이다.
//     - 그 밖의 모든 종료(다른 실행에 밀림·취소·실패·재시도 대기·예외)는 finally에서 이번 실행의 이미지를 지운다
//       (DB 소프트 삭제 + 저장소의 원본·썸네일. discardRunImages)
//
// [잠금 순서: 작업 행 → 버전 행 → (워크스페이스·프로젝트 행)]
//   작업을 끝내는 트랜잭션(결과 반영, 마지막 시도의 실패, cancel, failUnfinished)은 작업 행을 조건부 update로 잡고,
//   이어서 버전 행을 바꾼 뒤, 사용량 원장·활동 기록 INSERT의 외래 키 확인으로 워크스페이스·프로젝트 행에 공유 잠금을 건다.
//   생성 요청(draft.service.ts)은 "(버전 행 →) (묶음 행 →) 워크스페이스 행 → 프로젝트 행" 순서로 잡은 뒤 새 작업 행을 넣는다.
//   두 순서가 엇갈리지 않으려면 작업을 끝내는 쪽이 "다른 작업 행"에 잠금을 걸면 안 된다.
//   버전을 끝낼지 정할 때 "더 나중에 만든 작업이 있는지"를 보는데, 이것을 버전 update의 조건(관계 필터)으로 넣으면
//   MySQL 기본 격리 수준(REPEATABLE READ)에서 generation_jobs의 "id가 더 큰 범위 전체"(끝까지)에 공유 잠금이 걸린다.
//   그러면 트랜잭션이 끝날 때까지 모든 생성 요청의 작업 행 INSERT가 기다리고, 그 요청은 이미 프로젝트 행을 배타 잠금으로
//   쥐고 있어서, 이쪽이 이어서 프로젝트 행을 기다리는 순간 서로를 기다리게 된다 (DB가 한쪽을 교착으로 취소 → 500).
//   그래서 cancel·failUnfinished는 READ COMMITTED로 열고(END_JOB_TX_OPTIONS), 버전 행을 먼저 잠근 뒤
//   나중 작업의 유무는 잠그지 않는 일반 조회로 확인한다 (endVersionIfLatest).
import { Inject, Injectable, Logger } from '@nestjs/common';
import { Prisma } from '../../generated/prisma/client';
import { Readable } from 'node:stream';
import sharp from 'sharp';
import {
  GenerateImagesResult,
  IMAGE_GENERATOR,
  ImageGenerationError,
  ImageGenerator,
  ReferenceImage,
} from '../../core/infra/ai/image-generator';
import { AppException } from '../../core/errors';
import { PrismaService } from '../../core/infra/prisma/prisma.service';
import { StorageService } from '../../core/infra/storage/storage.service';
import { ConfigService } from '@nestjs/config';
import { Env } from '../../core/config/env.validation';
import { ActivityLogService } from '../activities/activity-log.service';
import { thumbnailKeyOf } from '../files/file.model';
import { FileService, type PreparedDraftImage } from '../files/file.service';
import { UsageService } from '../usage/usage.service';
import { ABORTED_GENERATION_MESSAGE, publicGenerationMessage } from './generation-error';

/** 생성 취소 이유. 고객에게는 errorMessage가 버전 상세의 job.errorMessage로 보인다 */
export interface CancelReason {
  errorCode: 'CANCELLED' | 'PROJECT_DELETED';
  errorMessage: string;
  actorId?: bigint; // 취소한 사람 (있으면 활동 기록을 남긴다)
}

const PROJECT_DELETED: CancelReason = {
  errorCode: 'PROJECT_DELETED',
  errorMessage: '프로젝트가 삭제돼 만들기를 멈췄어요.',
};

/**
 * 진행 중인 작업을 바깥에서 끝내는 트랜잭션(cancel, failUnfinished)의 옵션.
 *
 * [왜 READ COMMITTED인가?]
 *   REPEATABLE READ에서는 트랜잭션의 첫 일반 읽기 시점에 읽기 스냅샷이 고정된다. 이 트랜잭션은 버전 행 잠금을 받기 전에
 *   일반 읽기(작업·버전 조회)를 하므로, 잠금을 기다린 사이 재시도(draft.service.ts retry)가 커밋한 새 작업을
 *   "더 나중 작업이 있는지" 확인에서 보지 못할 수 있다. READ COMMITTED는 문장마다 그 시점에 커밋된 값을 읽는다.
 *   또 범위 잠금(gap 잠금)을 걸지 않아, 이 트랜잭션의 조회가 다른 요청의 행 INSERT를 막지 않는다 (파일 상단 [잠금 순서]).
 *   나머지 변경은 모두 id로 고르는 조건부 update와 행 잠금이라 이 격리 수준에서도 그대로 한 번만 반영된다.
 */
const END_JOB_TX_OPTIONS = {
  isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
} as const;

/** 생성 작업과 함께 읽는 버전·묶음·프로젝트 (run, failUnfinished, cancel이 같은 모양으로 읽는다) */
const JOB_WITH_PROJECT = {
  draftVersion: { include: { draft: { include: { project: true } } } },
} satisfies Prisma.GenerationJobInclude;

/** 주기 점검이 읽는 진행 중 작업 한 건이자 다음 페이지의 시작점 (findUnfinishedBefore) */
export interface UnfinishedJobCursor {
  id: bigint;
  publicId: string;
  updatedAt: Date;
}

/** 결과 반영 트랜잭션을 되돌리는 신호: 같은 작업의 다른 실행이 이번 실행의 이미지를 정리했다 (run 참고) */
class SupersededRun extends Error {}

/**
 * 이미지 행을 넣기 직전에 작업이 이미 끝나 있었다는 신호 (assertStillRunning → file.service.ts saveDraftImage가 그대로 다시 던짐).
 * 같은 작업의 다른 실행이 결과를 반영했거나, 그 사이 취소·실패 처리된 경우다. run()은 오류가 아니라 "이미 끝난 작업"으로 처리한다.
 */
class RunEnded extends Error {}

/**
 * 시안 이미지 저장 중 난 오류가 "공급사가 준 이미지가 쓸 수 없는 형식·깨진 이미지"(UNSUPPORTED_FILE_TYPE)이면
 * 재시도하지 않는 PROVIDER_BAD_RESPONSE로 바꾼다. 그 밖의 오류(저장소·DB)는 그대로 둔다 (아래 run의 catch가 INTERNAL·재시도로 본다).
 *
 * [왜 재시도하지 않나?]
 *   형식 검사는 같은 바이트에 늘 같은 답을 낸다. 공급사·모델이 지원하지 않는 형식을 돌려주는 경우라면 다시 호출해도
 *   같은 결과라서, 재시도는 공급사 비용만 두 번 더 쓰고 같은 실패로 끝난다. 실패 문구도 "저장 중 서버 오류"(INTERNAL)가 아니라
 *   "AI 응답을 처리하지 못함"이어야 원인을 알 수 있다. 일회성으로 깨진 이미지였다면 재시도 API로 다시 요청하면 된다.
 */
function asBadProviderImage(e: unknown): unknown {
  if (!(e instanceof AppException)) return e;
  const body = e.getResponse() as { code?: string };
  if (body.code !== 'UNSUPPORTED_FILE_TYPE') return e;
  return new ImageGenerationError(
    'PROVIDER_BAD_RESPONSE',
    `공급사가 준 이미지를 저장할 수 없음: ${e.message}`,
    false,
  );
}

const streamToBuffer = async (stream: Readable): Promise<Buffer> => {
  const chunks: Buffer[] = [];
  for await (const chunk of stream)
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string));
  return Buffer.concat(chunks);
};

@Injectable()
export class GenerationService {
  private readonly logger = new Logger(GenerationService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly files: FileService,
    private readonly activity: ActivityLogService,
    private readonly usage: UsageService,
    private readonly config: ConfigService<Env, true>,
    @Inject(IMAGE_GENERATOR) private readonly generator: ImageGenerator,
  ) {}

  /**
   * 생성 작업 1건 실행.
   * @param attempt     이번이 몇 번째 시도인지 (1부터)
   * @param maxAttempts 큐에 설정된 최대 시도 횟수
   */
  async run(jobPublicId: string, attempt: number, maxAttempts: number): Promise<void> {
    const job = await this.prisma.generationJob.findUnique({
      where: { publicId: jobPublicId },
      include: JOB_WITH_PROJECT,
    });
    // 이미 끝난 작업이면 아무것도 하지 않는다 (같은 작업이 중복으로 실행되는 경우, 취소된 작업이 큐에 남은 경우 대비)
    if (!job || (job.status !== 'QUEUED' && job.status !== 'RUNNING')) return;
    const version = job.draftVersion;
    const project = version.draft.project;

    // 요청한 뒤 프로젝트·워크스페이스가 삭제됐으면 AI를 호출하지 않고 취소한다.
    // (대기열에 남아 있던 작업이나 재시도 대기 중인 작업이 삭제 후에 실행되는 경우)
    if (await this.isProjectGone(project.id)) {
      await this.cancel(job.id, PROJECT_DELETED);
      return;
    }

    const started = await this.prisma.$transaction(async (tx) => {
      // 아직 진행 중인 작업만 시작한다. 그 사이 failUnfinished가 끝낸 작업이면 아무것도 하지 않는다
      // (RUNNING도 받는 이유: 처리 중 서버가 재시작되면 큐가 같은 작업을 다시 넘겨준다)
      const { count } = await tx.generationJob.updateMany({
        where: { id: job.id, status: { in: ['QUEUED', 'RUNNING'] } },
        data: { status: 'RUNNING', attempts: attempt, startedAt: job.startedAt ?? new Date() },
      });
      if (count === 0) return false;
      await tx.draftVersion.update({ where: { id: version.id }, data: { status: 'GENERATING' } });
      return true;
    });
    if (!started) return;

    // 이번 실행이 저장한 이미지 행 (실행의 구분. 파일 상단 [같은 작업이 겹쳐 실행될 때]).
    // try 밖에 두는 이유: 저장 도중 오류(catch)·이미 끝난 작업·다른 실행에 밀린 경우 등 모든 종료 경로의
    // finally에서 이 목록으로 이번 실행의 이미지를 지워야 한다. 결과를 반영한(committed) 실행만 지우지 않는다.
    const savedFileIds: bigint[] = [];
    // 이미지 저장의 앞 단계(검사·썸네일·저장소 쓰기)는 여러 장을 한꺼번에 시작한다 (이미지마다 수백 ms라 순서대로면 장수만큼 늘어난다).
    // 행 넣기만 아래에서 순서대로 한다: 겹친 실행의 안전 규칙(행을 넣기 직전 작업 잠금 확인)은 행 단위라 그대로다.
    // 행이 되지 못한 준비분(중간에 끝남·실패)은 finally에서 지운다. try 밖에 두는 이유는 savedFileIds와 같다.
    let prepared: Promise<PreparedDraftImage>[] = [];
    const insertedIndexes = new Set<number>();
    let committed = false;
    try {
      const [references, brief] = await Promise.all([
        // 참조 사진을 쓰지 않는 생성기(지금의 mock·openai)면 읽지 않는다 (image-generator.ts usesReferences)
        this.generator.usesReferences
          ? this.loadReferences(version.referenceFileIds as string[])
          : Promise.resolve([]),
        version.briefVersion
          ? this.prisma.brief.findUnique({
              where: {
                projectId_version: { projectId: project.id, version: version.briefVersion },
              },
            })
          : null,
      ]);

      const result = await this.generator.generate({
        prompt: version.prompt,
        count: version.imageCount,
        model: version.imageModel ?? undefined, // 버전을 만들 때 고른 모델 (없으면 서버 기본 AI_IMAGE_MODEL)
        size: this.config.get('AI_IMAGE_SIZE', { infer: true }),
        references,
        hints: {
          productName: brief?.productName ?? project.title,
          colors: (brief?.color as string[] | undefined) ?? [],
          label: `v${version.version}`,
        },
      });

      // 생성하는 동안 삭제됐다면 결과를 저장하지 않는다
      if (await this.isProjectGone(project.id)) {
        // 공급사가 이미 만들었으므로 청구한다 (삭제로 비용을 피하지 못하게)
        await this.cancel(job.id, PROJECT_DELETED, {
          produced: Math.min(result.images.length, version.imageCount),
          costKrw: result.costKrw ?? null,
          promptKrw: result.promptCostKrw ?? 0,
        });
        await this.keepCancelledCost(job.id, result);
        return;
      }
      // 생성하는 동안 취소·실패 처리됐으면 이미지를 저장하지 않는다 (공급사 비용은 이미 생겼으므로 원가만 남긴다).
      // 아직 실행 중이면 이전 시도에서 일부만 저장된 이미지를 정리한다 (재시도 시 이미지가 두 벌 쌓이지 않게)
      if (!(await this.clearPreviousImagesIfRunning(job.id, version.id))) {
        await this.keepCancelledCost(job.id, result);
        this.logger.warn(`생성 결과 저장 건너뜀 job=${jobPublicId}: 이미 끝난 작업`);
        return;
      }
      const images = result.images.slice(0, version.imageCount);
      prepared = images.map((buffer) => this.files.prepareDraftImage(project.publicId, buffer));
      // 차례가 오기 전에 실패한 준비가 처리되지 않은 거부로 프로세스를 흔들지 않게 한다 (오류는 차례가 올 때 saveDraftImage가 던진다)
      for (const p of prepared) p.catch(() => undefined);
      for (const [index, buffer] of images.entries()) {
        const saved = await this.files
          .saveDraftImage({
            project: { id: project.id, publicId: project.publicId },
            draftVersionId: version.id,
            versionNumber: version.version,
            index,
            uploadedById: job.requestedById,
            buffer,
            prepared: prepared[index],
            // 행을 넣기 직전에 작업 행을 잠그고 아직 RUNNING인지 본다. 끝난 작업이면 RunEnded로 행을 넣지 않는다
            // (저장소에 올린 내용은 saveDraftImage가 지운다)
            beforeInsert: (tx) => this.assertStillRunning(tx, job.id),
          })
          .catch((e: unknown) => {
            if (e instanceof RunEnded) return null;
            throw asBadProviderImage(e);
          });
        if (saved === null) {
          // 같은 작업의 다른 실행이 결과를 반영했거나, 그 사이 취소·실패 처리됐다.
          // 이미 저장한 이미지는 finally가 지운다 (결과를 반영한 실행이 이미 지웠으면 저장소 내용만 정리된다)
          await this.keepCancelledCost(job.id, result);
          this.logger.warn(`생성 결과 저장 중단 job=${jobPublicId}: 이미 끝난 작업`);
          return;
        }
        savedFileIds.push(saved);
        insertedIndexes.add(index);
      }

      const applied = await this.prisma
        .$transaction(async (tx) => {
          // 생성하는 동안 이 작업이 취소되거나 failUnfinished가 실패로 끝냈다면(예약도 이미 반환됨) 결과를 반영하지 않는다
          const { count } = await tx.generationJob.updateMany({
            where: { id: job.id, status: 'RUNNING' },
            data: {
              status: 'SUCCEEDED',
              model: result.model,
              // 공급사가 준 JSON을 그대로 저장 (unknown 값이 섞여 있어 Prisma JSON 타입으로 지정)
              usage: result.usage as Prisma.InputJsonObject | undefined,
              costKrw: result.costKrw ?? null,
              errorCode: null,
              errorMessage: null,
              finishedAt: new Date(),
            },
          });
          if (count === 0) return false;
          // [같은 작업이 동시에 두 번 실행된 경우]
          //   큐가 같은 작업을 다시 넘겨주면(처리가 오래 걸려 멈춘 것으로 판정된 경우 등) 두 실행이 함께 돌 수 있다.
          //   다른 실행이 이전 이미지 정리(clearPreviousImagesIfRunning)로 이번 실행의 이미지를 지웠다면,
          //   여기서 반영하면 "READY인데 이미지가 없는 버전"이 정산까지 되어 남는다.
          //   위의 조건부 update로 작업 행을 잡은 뒤 세므로, 다른 실행의 정리(같은 행을 FOR UPDATE)와 순서가 정해진다.
          //   이미지가 하나라도 지워졌으면 되돌리고(SupersededRun) 반영은 이미지를 가진 다른 실행에 맡긴다.
          const kept = await tx.file.count({
            where: { id: { in: savedFileIds }, deletedAt: null },
          });
          if (kept !== savedFileIds.length) throw new SupersededRun();
          // [이번 실행의 이미지만 남긴다]
          //   두 실행이 모두 이전 이미지 정리를 마친 뒤 저장을 시작하면, 서로의 이미지를 지우지 않은 채 둘 다 저장한다.
          //   이 실행이 반영하는 지금, 버전에 남아 있는 다른 이미지는 겹친 다른 실행이 저장한 것이다
          //   (이전 시도의 이미지는 clearPreviousImagesIfRunning이 이미 지웠다). 그대로 두면 READY 버전에
          //   요청보다 많은 이미지가 같은 sortOrder로 섞여 보이고, 청구 장수(images.length)와도 달라진다.
          //   작업 행을 잡은 이 트랜잭션에서 지우므로, 다른 실행이 아직 넣지 못한 이미지는 그 뒤 assertStillRunning에서
          //   SUCCEEDED를 보고 거절된다 → 커밋 이후 이 버전에 보이는 이미지는 이번 실행의 savedFileIds뿐이다.
          //   지운 다른 실행의 이미지는 그 실행이 끝날 때 저장소에서도 정리한다 (discardRunImages).
          await tx.file.updateMany({
            where: { draftVersionId: version.id, deletedAt: null, id: { notIn: savedFileIds } },
            data: { deletedAt: new Date() },
          });
          // 생성기가 프롬프트를 고쳐 썼으면(글 모델 정리, openai-image.generator.ts) 실제로 보낸 글로 바꿔 남긴다
          await tx.draftVersion.update({
            where: { id: version.id },
            data: { status: 'READY', ...(result.prompt ? { prompt: result.prompt } : {}) },
          });
          // 만든 장수만 확정, 덜 만들어졌으면 나머지는 반환
          // 자료 프롬프트 변환 AI(글 모델) 원가는 그대로 청구에 더한다 (settle)
          await this.usage.settle(
            tx,
            job.id,
            images.length,
            result.costKrw ?? null,
            result.promptCostKrw ?? 0,
          );
          await this.activity.record(tx, {
            workspaceId: project.workspaceId,
            projectId: project.id,
            actorId: job.requestedById,
            action: 'draft_version.ready',
            targetType: 'draft_version',
            targetId: version.id,
            payload: {
              draftId: version.draft.publicId,
              version: version.version,
              images: images.length,
            },
          });
          return true;
        })
        .catch((e: unknown) => {
          if (!(e instanceof SupersededRun)) throw e;
          // 같은 작업의 다른 실행이 이어서 결과를 반영한다. 이 실행은 자기 이미지만 정리하고 끝낸다 (작업 상태는 그대로)
          return 'superseded' as const;
        });
      if (applied === true) {
        committed = true; // 이 실행의 이미지가 버전의 결과가 됐다 → finally에서 지우지 않는다
        return;
      }
      // 아래 두 경우 모두 이번 실행의 이미지는 finally가 지운다 (다른 실행의 이미지는 건드리지 않는다)
      if (applied === 'superseded') {
        this.logger.warn(
          `생성 결과 반영 건너뜀 job=${jobPublicId}: 같은 작업의 다른 실행이 진행 중`,
        );
        return;
      }
      // 취소·실패 처리됐거나 같은 작업의 다른 실행이 먼저 결과를 반영했다
      await this.keepCancelledCost(job.id, result);
      this.logger.warn(`생성 결과 반영 건너뜀 job=${jobPublicId}: 이미 끝난 작업`);
    } catch (e) {
      const err =
        e instanceof ImageGenerationError
          ? e
          : // 알 수 없는 오류(저장소·DB 등)는 일시적일 수 있어 재시도 대상으로 본다
            new ImageGenerationError('INTERNAL', e instanceof Error ? e.message : String(e), true);
      const final = !err.retryable || attempt >= maxAttempts;
      // 오류 원문(내부 경로·쿼리·공급사 응답이 섞일 수 있음)은 서버 로그에만 남긴다.
      // 알 수 없는 오류는 어디서 났는지 알 수 있게 호출 위치(stack)도 함께 남긴다.
      // stack은 같은 메시지 안에 이어 붙인다: Nest Logger.warn(message, ...rest)는 뒤의 인자를 "추가 메시지"로 한 줄씩 찍어서,
      // stack이 없는 경우(공급사 오류·mock 실패 등 대부분의 실패)에 undefined를 넘기면 "WARN [GenerationService] undefined"라는
      // 뜻 없는 줄이 따로 남는다. 넘길 값이 있을 때만 붙이면 실패 한 건이 언제나 한 항목으로 남는다
      const stack = e instanceof ImageGenerationError || !(e instanceof Error) ? null : e.stack;
      this.logger.warn(
        `생성 실패 job=${jobPublicId} attempt=${attempt}/${maxAttempts} final=${final}: ${err.code} ${err.message}` +
          (stack ? `\n${stack}` : ''),
      );
      // 고객에게 보이는 job.errorMessage에는 코드별로 정해 둔 문구만 저장한다 (generation-error.ts)
      const errorMessage = publicGenerationMessage(err.code);

      if (!final) {
        const requeued = await this.prisma.$transaction(async (tx) => {
          const { count } = await tx.generationJob.updateMany({
            where: { id: job.id, status: 'RUNNING' },
            data: { status: 'QUEUED', errorCode: err.code, errorMessage },
          });
          if (count === 0) return false; // 그 사이 취소·failUnfinished로 끝난 작업 → 되살리지 않는다
          await tx.draftVersion.update({ where: { id: version.id }, data: { status: 'QUEUED' } });
          return true;
        });
        // 이미 끝난 작업은 큐가 다시 시도할 이유가 없다 → 정상 반환 (다시 실행돼도 run()이 바로 끝나지만 공연한 재시도를 줄인다)
        if (!requeued) return;
        throw err; // 큐가 잠시 뒤 다시 시도한다
      }

      await this.prisma.$transaction(async (tx) => {
        const { count } = await tx.generationJob.updateMany({
          where: { id: job.id, status: 'RUNNING' },
          data: {
            status: 'FAILED',
            errorCode: err.code,
            errorMessage,
            finishedAt: new Date(),
          },
        });
        if (count === 0) return; // 이미 failUnfinished가 실패 처리·예약 반환을 마쳤다
        await tx.draftVersion.update({ where: { id: version.id }, data: { status: 'FAILED' } });
        // 일부 이미지를 저장한 뒤 오류가 난 경우(예: 두 번째 이미지 저장 실패) 앞서 저장한 이미지가 남지 않게
        await this.discardUnappliedImages(tx, version.id);
        await this.usage.release(tx, job.id); // 실패는 청구하지 않는다
        await this.activity.record(tx, {
          workspaceId: project.workspaceId,
          projectId: project.id,
          actorId: job.requestedById,
          action: 'draft_version.failed',
          targetType: 'draft_version',
          targetId: version.id,
          payload: {
            draftId: version.draft.publicId,
            version: version.version,
            errorCode: err.code,
          },
        });
      });
      // 정상 반환 → 큐는 이 작업을 더 재시도하지 않는다
    } finally {
      // 행이 되지 못한 준비분의 저장소 파일을 지운다. 아직 쓰는 중인 준비가 있으면 끝나길 기다린 뒤 지운다
      // (먼저 지우면 뒤늦게 쓰인 파일이 주인 없이 남는다). 행이 된 것은 아래 정리나 결과 반영이 맡는다.
      const settled = await Promise.allSettled(prepared);
      for (const [index, r] of settled.entries()) {
        if (r.status === 'fulfilled' && !insertedIndexes.has(index)) {
          await this.files.discardPreparedDraftImage(r.value);
        }
      }
      // 결과를 반영하지 못한 실행은 어떤 경로로 끝나든(다른 실행에 밀림·이미 끝난 작업·저장 도중 오류·재시도 대기·
      // 예상하지 못한 예외) 이번 실행이 저장한 이미지를 지운다.
      // 예) 같은 작업의 실행 A·B가 겹쳐 B가 한 장 저장한 뒤 A가 결과를 반영하고, B의 다음 저장이 실패하면
      //     B의 오류 처리는 작업이 RUNNING이 아니라서 상태를 바꾸지 않고 끝난다. 여기서 지우지 않으면
      //     B가 저장한 이미지(DB 행은 A의 반영이 지웠더라도 저장소의 원본·썸네일)가 주인 없이 남는다.
      // 정리 실패가 원래 결과(재시도를 위한 예외 등)를 가리지 않게 로그만 남긴다.
      // 남은 행은 다음 시도의 이전 이미지 정리나 작업을 끝내는 쪽(discardUnappliedImages)이 지운다.
      if (!committed && savedFileIds.length > 0) {
        await this.discardRunImages(job.id, savedFileIds).catch((e: unknown) =>
          this.logger.warn(`생성 이미지 정리 실패 job=${jobPublicId}: ${String(e)}`),
        );
      }
    }
  }

  /**
   * 아직 진행 중(QUEUED·RUNNING)으로 남아 있는 작업을 실패로 끝낸다. 작업 큐가 이 작업을 더 실행하지 않을 때 부른다.
   *   - 작업 FAILED (GENERATION_ABORTED) + 버전 FAILED → 재시도 API로 다시 요청할 수 있다
   *   - 사용량 예약 반환 (청구하지 않고, 한도 계산에서도 빠진다)
   * 이미 끝난 작업이면 아무것도 하지 않는다 (여러 곳에서 동시에 불러도 한 번만 처리된다).
   * @returns 이번 호출로 실패 처리했으면 true
   * (호출: generation.worker.ts의 실패 이벤트, generation-sweeper.ts의 주기 점검)
   */
  async failUnfinished(jobPublicId: string): Promise<boolean> {
    const job = await this.prisma.generationJob.findUnique({
      where: { publicId: jobPublicId },
      include: JOB_WITH_PROJECT,
    });
    if (!job) return false;
    const version = job.draftVersion;
    const project = version.draft.project;

    const failed = await this.prisma.$transaction(async (tx) => {
      // 조건부 update: 그 사이 run()이 끝냈거나 다른 호출이 먼저 처리했으면 count가 0이다
      const { count } = await tx.generationJob.updateMany({
        where: { id: job.id, status: { in: ['QUEUED', 'RUNNING'] } },
        data: {
          status: 'FAILED',
          errorCode: 'GENERATION_ABORTED',
          errorMessage: ABORTED_GENERATION_MESSAGE,
          finishedAt: new Date(),
        },
      });
      if (count === 0) return false;
      // 버전은 이 작업이 그 버전의 마지막 생성 작업일 때만 바꾼다
      // (더 나중에 만든 작업이 있으면 버전 상태는 그 작업이 정한다)
      const ended = await this.endVersionIfLatest(tx, version.id, job.id, 'FAILED');
      // 버전을 실패로 끝냈으면, 결과 반영 전에 저장돼 있던 이미지도 함께 지운다 (이유는 discardUnappliedImages)
      if (ended) await this.discardUnappliedImages(tx, version.id);
      await this.usage.release(tx, job.id); // 끝내지 못한 생성은 청구하지 않는다
      await this.activity.record(tx, {
        workspaceId: project.workspaceId,
        projectId: project.id,
        actorId: job.requestedById,
        action: 'draft_version.failed',
        targetType: 'draft_version',
        targetId: version.id,
        payload: {
          draftId: version.draft.publicId,
          version: version.version,
          errorCode: 'GENERATION_ABORTED',
        },
      });
      return true;
    }, END_JOB_TX_OPTIONS); // 생성 요청과 엇갈리는 잠금을 걸지 않게 (END_JOB_TX_OPTIONS, 파일 상단 [잠금 순서])
    if (failed) this.logger.warn(`끝나지 않은 생성 작업을 실패로 정리 job=${jobPublicId}`);
    return failed;
  }

  /**
   * 마지막 상태 변경이 before보다 오래된, 아직 진행 중(QUEUED·RUNNING)인 작업 (오래된 순, 최대 limit개).
   * generation-sweeper.ts가 이 중 작업 큐에 더 이상 없는 작업을 failUnfinished로 정리한다.
   * @param after 이전 페이지의 마지막 작업. 주면 (updatedAt, id) 순서로 그 뒤부터 읽는다.
   *   큐에서 아직 대기 중인 작업은 정리하지 않고 건너뛰므로, 항상 앞에서부터 limit개만 읽으면 대기 중인 작업이
   *   limit개 이상 쌓였을 때 그 뒤의 작업을 영영 보지 못한다 (generation-sweeper.ts sweep).
   *   같은 시각(ms)에 바뀐 작업이 여러 개여도 id로 순서가 정해져 빠지거나 두 번 읽히지 않는다.
   */
  async findUnfinishedBefore(
    before: Date,
    limit: number,
    after?: UnfinishedJobCursor,
  ): Promise<UnfinishedJobCursor[]> {
    return this.prisma.generationJob.findMany({
      where: {
        status: { in: ['QUEUED', 'RUNNING'] },
        updatedAt: { lt: before },
        ...(after && {
          OR: [
            { updatedAt: { gt: after.updatedAt } },
            { updatedAt: after.updatedAt, id: { gt: after.id } },
          ],
        }),
      },
      orderBy: [{ updatedAt: 'asc' }, { id: 'asc' }],
      take: limit,
      select: { id: true, publicId: true, updatedAt: true },
    });
  }

  /**
   * run()의 이번 실행에서 저장한 이미지만 지운다: DB 소프트 삭제 + 저장소의 원본·썸네일 삭제.
   * 결과를 반영하지 못하고 끝난 실행의 finally에서 부른다 (다른 실행에 밀림·취소·실패·재시도 대기·예외).
   * 다른 실행·시도가 저장한 이미지는 건드리지 않는다.
   *
   * [작업 행을 잠그고 SUCCEEDED인지 먼저 보는 이유]
   *   결과 반영 트랜잭션이 DB에서는 커밋됐는데 응답을 받지 못해(연결 끊김 등) 이 실행이 오류로 끝나는 경우가 있다.
   *   그때 이 실행의 이미지는 READY 버전의 결과라서 지우면 안 된다. 작업 행을 FOR UPDATE로 잡으면 아직 끝나지 않은
   *   반영 트랜잭션은 끝날 때까지 기다린 뒤의 상태를 본다.
   *   SUCCEEDED인데 이 실행의 이미지가 하나라도 남아 있으면 이 실행이 반영한 것이다
   *   (다른 실행이 반영했다면 그 반영이 이 실행의 이미지를 모두 지웠고, 그 뒤의 저장은 assertStillRunning이 거절한다).
   *
   * [저장소 내용까지 지우는 이유]
   *   여기서 지우는 이미지는 결과로 반영된 적이 없어 누구에게도 보인 적이 없고, 다시 쓰일 일도 없다.
   *   소프트 삭제만 하면 저장소에 원본·썸네일이 계속 남는다. DB 커밋 뒤에 지우므로, 저장소 삭제가 실패해도
   *   DB 기준으로는 이미 보이지 않는다 (remove는 없는 파일이어도 오류를 내지 않는다).
   * 잠금 순서는 작업 행 → 파일 행으로 파일 상단 [잠금 순서]와 같고, 범위 잠금을 걸지 않게 READ COMMITTED로 연다.
   */
  private async discardRunImages(jobId: bigint, savedFileIds: bigint[]): Promise<void> {
    const keys = await this.prisma.$transaction(async (tx) => {
      const [row] = await tx.$queryRaw<{ status: string }[]>`
        SELECT status FROM generation_jobs WHERE id = ${jobId} FOR UPDATE`;
      const mine = await tx.file.findMany({
        where: { id: { in: savedFileIds } },
        select: { id: true, storageKey: true, deletedAt: true },
      });
      if (row?.status === 'SUCCEEDED' && mine.some((f) => f.deletedAt === null)) return [];
      await tx.file.updateMany({
        where: { id: { in: savedFileIds }, deletedAt: null },
        data: { deletedAt: new Date() },
      });
      return mine.map((f) => f.storageKey);
    }, END_JOB_TX_OPTIONS);
    for (const key of keys) {
      await this.storage.remove(key);
      await this.storage.remove(thumbnailKeyOf(key));
    }
  }

  /**
   * 시안 이미지 행을 넣기 직전에(file.service.ts saveDraftImage의 beforeInsert, 같은 트랜잭션) 부른다.
   * 작업 행을 FOR UPDATE로 잡고 아직 RUNNING인지 본다. 아니면 RunEnded를 던져 행을 넣지 않게 한다.
   *
   * [왜 필요한가]
   *   결과 반영 트랜잭션은 작업 행을 잡은 채 "반영하는 실행의 이미지가 아닌 것"을 지운다 (run).
   *   이 확인이 없으면, 겹친 다른 실행이 반영이 커밋된 뒤에 이미지를 더 넣어 READY 버전에 다시 섞일 수 있다.
   *   작업 행 잠금으로 순서가 정해진다:
   *     - INSERT가 먼저 커밋되면: 반영 트랜잭션이 그 이미지를 보고 지운다.
   *     - 반영(또는 취소·실패 처리)이 먼저 커밋되면: 여기서 RUNNING이 아니므로 넣지 않는다.
   *   잠금 순서는 작업 행 → 파일 행(INSERT의 외래 키 확인으로 버전·프로젝트 행에 공유 잠금)으로 파일 상단 [잠금 순서]와 같다.
   *   작업 행은 기본 키로 정확히 하나를 잡으므로 격리 수준과 관계없이 범위 잠금이 생기지 않는다.
   */
  private async assertStillRunning(tx: Prisma.TransactionClient, jobId: bigint): Promise<void> {
    const rows = await tx.$queryRaw<{ id: bigint }[]>`
      SELECT id FROM generation_jobs WHERE id = ${jobId} AND status = 'RUNNING' FOR UPDATE`;
    if (rows.length === 0) throw new RunEnded();
  }

  /** 프로젝트 또는 그 워크스페이스가 삭제(소프트)됐는지 */
  private async isProjectGone(projectId: bigint): Promise<boolean> {
    const alive = await this.prisma.project.count({
      where: { id: projectId, deletedAt: null, workspace: { deletedAt: null } },
    });
    return alive === 0;
  }

  /**
   * 아직 진행 중(QUEUED·RUNNING)인 생성 작업 취소: 작업 CANCELLED + 버전 CANCELLED + 사용량 예약 반환 (+ 활동 기록).
   *   - 사용자의 생성 취소 (draft.service.ts cancel): actorId가 있으면 활동 기록 draft_version.cancelled
   *   - 삭제된 프로젝트의 작업 (run 안에서): 활동 기록 없이 정리만 한다
   * 조건부 update라 run()의 결과 반영·failUnfinished·다른 취소와 동시에 와도 하나만 반영된다.
   * 버전은 이 작업이 그 버전의 마지막 생성 작업이고 아직 생성 중일 때만 바꾼다 (failUnfinished와 같은 규칙).
   * 다시 시도하지 않는다 (재시도 API로 새 작업을 만들 수 있다).
   * @returns 이번 호출로 취소했으면 true, 이미 끝난(성공·실패·취소) 작업이면 false
   */
  async cancel(
    jobId: bigint,
    reason: CancelReason,
    billed?: { produced: number; costKrw: number | null; promptKrw: number },
  ): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      const { count } = await tx.generationJob.updateMany({
        // 사용자의 취소(actorId)는 아직 시작하지 않은 작업만: 시작하면 공급사 비용이 생기므로 끝까지 만들고 청구한다
        where: {
          id: jobId,
          status: { in: ['QUEUED', 'RUNNING'] },
          ...(reason.actorId !== undefined && { startedAt: null }),
        },
        data: {
          status: 'CANCELLED',
          errorCode: reason.errorCode,
          errorMessage: reason.errorMessage,
          finishedAt: new Date(),
        },
      });
      if (count === 0) return false; // 이미 끝난 작업
      const job = await tx.generationJob.findUniqueOrThrow({
        where: { id: jobId },
        include: JOB_WITH_PROJECT,
      });
      const version = job.draftVersion;
      const ended = await this.endVersionIfLatest(tx, version.id, jobId, 'CANCELLED');
      // 버전을 취소로 끝냈으면, 결과 반영 전에 저장돼 있던 이미지도 함께 지운다 (이유는 discardUnappliedImages)
      if (ended) await this.discardUnappliedImages(tx, version.id);
      if (billed)
        await this.usage.settle(tx, jobId, billed.produced, billed.costKrw, billed.promptKrw);
      else await this.usage.release(tx, jobId); // 시작 전 취소는 청구하지 않는다
      if (reason.actorId !== undefined) {
        await this.activity.record(tx, {
          workspaceId: version.draft.project.workspaceId,
          projectId: version.draft.project.id,
          actorId: reason.actorId,
          action: 'draft_version.cancelled',
          targetType: 'draft_version',
          targetId: version.id,
          payload: {
            draftId: version.draft.publicId,
            version: version.version,
            // 생성을 한 번이라도 시작한 뒤(공급사 호출 중·재시도 대기 중)에 취소했는지, 대기열에서 취소했는지
            started: job.startedAt !== null,
          },
        });
      }
      return true;
    }, END_JOB_TX_OPTIONS); // 생성 요청과 엇갈리는 잠금을 걸지 않게 (END_JOB_TX_OPTIONS, 파일 상단 [잠금 순서])
  }

  /**
   * 작업을 끝낸 트랜잭션 안에서, 그 작업이 버전의 마지막 생성 작업이고 버전이 아직 생성 중(QUEUED·GENERATING)이면
   * 버전 상태를 status로 바꾼다. END_JOB_TX_OPTIONS(READ COMMITTED)로 연 트랜잭션에서 부른다.
   * @returns 이번 호출로 버전을 끝냈으면 true
   *
   * [순서]
   *   1) 버전 행을 배타 잠금으로 잡는다 (작업 행 → 버전 행: 결과 반영·마지막 실패와 같은 순서. 어차피 이어지는 update가 잡는 행이다)
   *      재시도(retry)는 버전 행을 잡은 채 새 작업 행을 넣고 커밋하므로, 잠금을 받은 뒤에는 그 작업이 이미 커밋돼 있다.
   *   2) 더 나중에 만든 작업이 있는지 일반 조회로 본다. READ COMMITTED라 1)에서 기다린 사이 커밋된 작업까지 보이고,
   *      generation_jobs에는 잠금을 걸지 않는다. (버전 update의 조건으로 넣으면 REPEATABLE READ에서 "id가 더 큰 범위 전체"를
   *      공유 잠금으로 잡아, 다른 생성 요청의 작업 행 INSERT를 막는다: 파일 상단 [잠금 순서])
   *   3) 없으면 버전을 아직 생성 중일 때만 바꾼다 (조건부 update)
   */
  private async endVersionIfLatest(
    tx: Prisma.TransactionClient,
    versionId: bigint,
    jobId: bigint,
    status: 'FAILED' | 'CANCELLED',
  ): Promise<boolean> {
    await tx.$queryRaw`SELECT id FROM draft_versions WHERE id = ${versionId} FOR UPDATE`;
    const later = await tx.generationJob.count({
      where: { draftVersionId: versionId, id: { gt: jobId } },
    });
    if (later > 0) return false;
    const { count } = await tx.draftVersion.updateMany({
      where: { id: versionId, status: { in: ['QUEUED', 'GENERATING'] } },
      data: { status },
    });
    return count > 0;
  }

  /**
   * 결과가 반영되지 않은 채 끝나는(취소·실패) 버전에 남아 있는 시안 이미지를 지운다 (소프트 삭제). 트랜잭션 안에서 부른다.
   *
   * [왜 필요한가]
   *   워커는 이미지를 한 장씩 저장한 뒤에야 결과 반영 트랜잭션(SUCCEEDED·READY·청구 확정)을 연다.
   *   그 사이에 취소·실패 처리가 먼저 커밋되면 run()이 "이번 시도에서 저장한 이미지"를 지우지만,
   *   워커 프로세스가 저장 직후 멈추면 그 정리가 일어나지 않는다. 큐가 작업을 다시 넘겨줘도
   *   run()은 이미 끝난(CANCELLED·FAILED) 작업을 보고 바로 끝나므로, 이미지가 취소·실패한 버전에 계속 남는다.
   *   청구는 반환됐는데(예약 RELEASE) 이미지는 남아 있게 되므로, 버전을 끝내는 쪽에서 같은 트랜잭션으로 지운다.
   *   (버전 상세·다운로드도 READY가 아닌 버전의 이미지는 주지 않는다: draft.model.ts toVersionDetail, file.service.ts findWithAccess)
   *
   * 이 버전의 상태를 이번 호출로 끝낸 경우(이 작업이 버전의 마지막 작업)에만 부른다.
   * READY가 아닌 버전은 아직 결과가 반영된 적이 없으므로, 남아 있는 이미지는 모두 반영 전 이미지다
   * (재시도는 FAILED·CANCELLED 버전에서만 되고, 새 시도는 저장 전에 이전 이미지를 지운다).
   */
  private async discardUnappliedImages(
    tx: Prisma.TransactionClient,
    versionId: bigint,
  ): Promise<void> {
    await tx.file.updateMany({
      where: { draftVersionId: versionId, kind: 'DRAFT_IMAGE', deletedAt: null },
      data: { deletedAt: new Date() },
    });
  }

  /**
   * 공급사 호출 뒤 이미지를 저장하기 전에 부른다. 작업이 아직 실행 중(RUNNING)이면 그 버전에 남아 있는
   * 이전 시도의 이미지를 지우고 true, 이미 끝난(취소·실패) 작업이면 아무것도 하지 않고 false.
   *
   * [확인과 정리를 한 트랜잭션에서, 작업 행을 잠근 채로 하는 이유]
   *   확인과 정리를 따로 하면, 그 사이에 이 작업의 취소 → 재시도 → 새 작업의 결과 반영이 끝났을 때
   *   이 작업이 새 작업의 이미지까지 지워 "READY인데 이미지가 없는 버전"이 남는다.
   *   작업 행을 FOR UPDATE로 잡은 채 확인·정리하면, 취소(cancel·failUnfinished도 이 행을 조건부 update로 잡는다)와 순서가 정해진다.
   *     - 취소가 먼저면: 여기서 RUNNING이 아니므로 아무것도 지우지 않는다.
   *     - 이쪽이 먼저면: 취소와 재시도는 이 정리가 커밋된 뒤에야 일어나므로, 새 작업의 이미지는 항상 이 정리보다 뒤에 저장된다.
   *   이 작업이 그 뒤 취소되면 결과 반영이 거절되고, 이번 시도에서 저장한 이미지만 지운다 (run의 savedFileIds).
   * READ COMMITTED: 작업을 끝내는 다른 트랜잭션과 같은 이유로 범위(gap) 잠금을 걸지 않는다 (END_JOB_TX_OPTIONS).
   * 잠금 순서는 작업 행 → (파일 행)으로 파일 상단 [잠금 순서]와 같다.
   */
  private async clearPreviousImagesIfRunning(jobId: bigint, versionId: bigint): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<{ id: bigint }[]>`
        SELECT id FROM generation_jobs WHERE id = ${jobId} AND status = 'RUNNING' FOR UPDATE`;
      if (rows.length === 0) return false;
      await tx.file.updateMany({
        where: { draftVersionId: versionId, deletedAt: null },
        data: { deletedAt: new Date() },
      });
      return true;
    }, END_JOB_TX_OPTIONS);
  }

  /**
   * 공급사 호출은 끝났지만 취소돼 결과를 쓰지 않은 작업의 원가·사용량을 작업 행에 남긴다 (내부 원가 추적용).
   * 고객 청구(사용량 원장)는 이미 반환되어 있고 바꾸지 않는다. 취소된 작업에만, 처음 한 번만 적는다.
   */
  private async keepCancelledCost(jobId: bigint, result: GenerateImagesResult): Promise<void> {
    await this.prisma.generationJob.updateMany({
      where: { id: jobId, status: 'CANCELLED', model: null },
      data: {
        model: result.model,
        usage: result.usage as Prisma.InputJsonObject | undefined,
        costKrw: result.costKrw ?? null,
      },
    });
  }

  /**
   * 참조 제품 사진을 저장소에서 읽는다. 그 사이 삭제된 파일은 건너뛴다.
   * 읽지 못한 사진(저장소에 내용이 없음 등)도 로그만 남기고 건너뛴다.
   *   DB 행은 있는데 저장소의 내용이 없는 경우가 있다 (일부만 복원한 백업, 커밋 응답을 받지 못해 업로드가 내용을 지운 경우).
   *   참조 사진은 프로젝트의 최근 제품 사진 4장을 늘 같은 방식으로 고르므로(draft.service.ts referenceFileIds),
   *   한 장 때문에 작업을 실패시키면 사진을 지울 때까지 그 프로젝트의 모든 생성·재시도가 같은 이유로 실패한다.
   *   참조 사진은 결과를 돕는 재료라서 없는 사진을 빼고 생성하는 편이 낫다.
   */
  private async loadReferences(fileIds: string[]): Promise<ReferenceImage[]> {
    if (!fileIds.length) return [];
    const rows = await this.prisma.file.findMany({
      where: { publicId: { in: fileIds }, deletedAt: null },
    });
    // 고른 순서(제품 사진 먼저 → 참고 사진 → 문서 그림)를 지킨다: 프롬프트가 "앞의 사진이 제품"이라고 알려 준다
    const byId = new Map(rows.map((f) => [f.publicId, f]));
    const files = fileIds.flatMap((id) => byId.get(id) ?? []);
    // 한 장씩 처리한다: 큰 사진 여러 장을 한꺼번에 풀면 메모리가 모자랄 수 있다
    const loaded: (ReferenceImage | null)[] = [];
    for (const f of files) {
      loaded.push(
        await (async (): Promise<ReferenceImage | null> => {
          try {
            const original = await streamToBuffer((await this.storage.read(f.storageKey)).stream);
            // 공급사는 장당 5MB까지 받는다 (BizRouter Google 모델). 원본은 20MB까지라 긴 변 1536px JPEG로 줄여 넘긴다
            return {
              buffer: await sharp(original, { failOn: 'none', limitInputPixels: 120_000_000 })
                .rotate()
                .resize({ width: 1536, height: 1536, fit: 'inside', withoutEnlargement: true })
                .flatten({ background: '#ffffff' })
                .jpeg({ quality: 88 })
                .toBuffer(),
              mimeType: 'image/jpeg',
            };
          } catch (e) {
            this.logger.warn(`참조 사진을 읽지 못해 빼고 생성 file=${f.publicId}: ${String(e)}`);
            return null;
          }
        })(),
      );
    }
    return loaded.filter((r): r is ReferenceImage => r !== null);
  }
}
