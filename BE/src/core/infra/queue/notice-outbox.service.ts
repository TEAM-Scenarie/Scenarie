// 알림 대기열(outbox). 납품 알림·시안 검토 요청 알림·요금제와 결제 안내를 "상태 변경과 함께 커밋된 것만, 빠짐없이" 작업 큐로 넘긴다.
// (테이블: prisma/schema.prisma NoticeOutbox, 주기 점검: notice-outbox.sweeper.ts)
//
// [흐름]
//   1) 상태를 바꾸는 트랜잭션 안에서 record(tx, ...)로 받는 사람마다 notice_outbox 행을 쓴다 (상태 변경과 같은 커밋)
//   2) 커밋된 뒤 relay(records)로 큐에 넣는다. 작업 ID = "notice-<행 public_id>", 작업 data = payload + outboxId
//   3) 워커는 handle(job, deliver)로 처리한다: 행이 남아 있을 때만 deliver를 부르고, 끝나면(보냄·보낼 필요 없음·
//      마지막 시도까지 실패) 행을 지운다
//   4) 주기 점검(sweep)이 커밋된 지 RELAY_GRACE_MS가 지났는데 남아 있는 행을 다시 큐에 넣는다
//
// [트랜잭션 안에서 바로 큐에 넣으면 생기는 문제]
//   대기열 없이 하려면 상태를 바꾸는 트랜잭션 안에서, 커밋 전에 (대상·종류·받는 사람)으로 고정한 작업 ID로 큐에 넣고 지연시켜야 한다.
//   커밋 뒤에 넣다가 실패하면 상태만 남고 알림이 빠지기 때문이다. 그런데 이 방식은
//     - 큐에 넣은 뒤 커밋이 실패하면 작업만 남는다. 곧바로 다시 시도한 요청이 같은 작업 ID로 넣으면 BullMQ는 남은 작업과 합치고
//       지연 시각을 새로 정하지 않는다. 남은 작업이 다시 시도한 요청의 커밋보다 먼저 실행되면 "아직 바뀌지 않음"을 보고 끝나
//       작업이 지워지고, 뒤이어 커밋된 상태에는 보낼 작업이 없어 알림이 빠진다 (납품·결정·리마인더·자동 확정 안내 모두).
//     - 커밋이 지연 시간보다 오래 걸려도 같은 이유로 빠진다 (워커는 "아직 커밋 전"과 "롤백됨"을 구별할 수 없다).
//     - Redis가 내려가 있으면 상태 변경 자체를 롤백하고 500을 돌려줘야 한다.
//   알림을 보낼지 정한 사실을 상태 변경과 같은 커밋으로 DB에 남기고, 커밋된 뒤에만 큐에 넣으면 세 문제가 함께 없어진다:
//     - 롤백된 시도는 행도 작업도 남기지 않는다 (relay는 커밋된 뒤에만 부른다). 작업 ID가 행마다 달라 다른 시도와 합쳐지지 않는다.
//     - 작업이 실행될 때는 이미 커밋되어 있으므로 지연이 필요 없다 (그래서 알림도 바로 나간다).
//     - 큐에 넣지 못해도(Redis 장애) 행이 남아 있으므로 상태 변경은 그대로 성공하고, Redis가 돌아오면 점검이 넣는다.
//       넣은 작업이 Redis에서 사라진 경우(데이터 초기화 등)도 행이 남아 있으면 점검이 다시 넣는다.
//
// [같은 알림이 두 번 나가지 않는 이유]
//   - 알림을 보낼지는 조건부 update가 정한다(한 번만 성공). 그 트랜잭션만 행을 쓰므로 알림 하나에 행 하나다.
//   - 점검이 같은 행을 다시 넣어도 작업 ID가 같아, 작업이 아직 큐에 있으면(대기·실행 중·재시도 대기) BullMQ가 새로 넣지 않는다.
//   - 작업이 끝나 큐에서 지워진 뒤에 점검이 다시 넣은 작업은, 행이 이미 지워져 아무것도 하지 않는다 (handle).
//   예외: 메일을 보낸 직후 행을 지우기 전에 프로세스가 죽거나 DB 기록이 실패하면 다시 시도할 때 한 번 더 나갈 수 있다.
//   메일 발송과 DB 기록을 한 번에 묶을 방법은 없어서, 알림이 빠지는 쪽보다 한 번 더 가는 쪽을 택했다 (다른 메일 큐도 같다).
//
// [다시 시도 정책은 그대로]  작업 옵션은 큐마다 정한 값(queues.ts SYSTEM_NOTICE_JOB_OPTIONS: 약 4시간)을 쓴다.
//   마지막 시도까지 실패하면 행도 지운다. 지우지 않으면 점검이 새 작업으로 다시 넣어 끝없이 다시 시도하게 된다.
import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, Logger } from '@nestjs/common';
import { NoticeOutbox, Prisma } from '../../../generated/prisma/client';
import { Job, Queue } from 'bullmq';
import { newPublicId } from '../../common/utils/crypto';
import { PrismaService } from '../prisma/prisma.service';
import {
  BILLING_NOTICE_JOB_OPTIONS,
  BILLING_NOTICE_QUEUE,
  DELIVERY_NOTICE_JOB_OPTIONS,
  DELIVERY_NOTICE_QUEUE,
  DRAFT_REVIEW_NOTICE_JOB_OPTIONS,
  DRAFT_REVIEW_NOTICE_QUEUE,
  OutboxJobRef,
} from './queues';

/** 알림 대기열을 거쳐 작업을 넣는 큐 */
export type OutboxQueue =
  typeof DELIVERY_NOTICE_QUEUE | typeof DRAFT_REVIEW_NOTICE_QUEUE | typeof BILLING_NOTICE_QUEUE;

/** 큐별 작업 옵션 (다시 시도 횟수·백오프·끝난 작업 정리) */
const JOB_OPTIONS: Record<OutboxQueue, typeof DELIVERY_NOTICE_JOB_OPTIONS> = {
  [DELIVERY_NOTICE_QUEUE]: DELIVERY_NOTICE_JOB_OPTIONS,
  [DRAFT_REVIEW_NOTICE_QUEUE]: DRAFT_REVIEW_NOTICE_JOB_OPTIONS,
  [BILLING_NOTICE_QUEUE]: BILLING_NOTICE_JOB_OPTIONS,
};

/**
 * 커밋된 지 이만큼 지났는데 남아 있는 행만 점검이 다시 넣는다.
 * 커밋 직후에는 요청이 곧 relay로 넣으므로 그 사이를 건드리지 않는다 (같은 작업 ID라 겹쳐도 문제는 없지만 할 일이 없다).
 * 길게 잡으면 Redis 장애 뒤 알림이 그만큼 늦어진다. 점검 주기(1분)와 합쳐 Redis가 돌아온 뒤 3분 안에 나간다.
 */
export const RELAY_GRACE_MS = 2 * 60_000;
// 점검 1회에 한 번에 읽어 넣는 행 수와 최대 반복 수 (밀린 행이 많아도 한 번의 점검이 너무 오래 붙잡지 않게)
const SWEEP_BATCH = 200;
const SWEEP_MAX_PAGES = 10;

/** 대기열에 쓸 알림 하나 (큐·작업 이름·작업에 담을 값) */
export interface OutboxEntry {
  queue: OutboxQueue;
  name: string; // BullMQ 작업 이름 (Redis·로그에서 구분하기 위한 이름)
  data: object; // 작업 data (queues.ts의 큐별 타입). JSON으로 저장되므로 문자열·숫자 값만 담는다
}

/** 대기열에 쓴 알림 (id = notice_outbox.public_id) */
export interface OutboxRecord extends OutboxEntry {
  id: string;
}

/** 대기열 행의 큐 작업 ID. BullMQ는 작업 ID에 ':'을 쓸 수 없어 '-'로 잇는다 */
export const outboxJobId = (id: string): string => `notice-${id}`;

/** 이번이 이 작업의 마지막 시도인지 (BullMQ attemptsMade는 이번 시도 전까지 실패한 횟수) */
export const isLastAttempt = (job: Job): boolean =>
  job.attemptsMade + 1 >= (job.opts.attempts ?? 1);

@Injectable()
export class NoticeOutboxService {
  private readonly logger = new Logger(NoticeOutboxService.name);
  private readonly queues: Record<OutboxQueue, Queue>;

  constructor(
    private readonly prisma: PrismaService,
    @InjectQueue(DELIVERY_NOTICE_QUEUE) deliveryQueue: Queue,
    @InjectQueue(DRAFT_REVIEW_NOTICE_QUEUE) draftReviewQueue: Queue,
    @InjectQueue(BILLING_NOTICE_QUEUE) billingQueue: Queue,
  ) {
    this.queues = {
      [DELIVERY_NOTICE_QUEUE]: deliveryQueue,
      [DRAFT_REVIEW_NOTICE_QUEUE]: draftReviewQueue,
      [BILLING_NOTICE_QUEUE]: billingQueue,
    };
  }

  /**
   * 알림을 대기열에 쓴다. 알림을 보낼지 정하는 상태 변경과 같은 트랜잭션 안에서 부른다.
   * 돌려받은 값을 커밋된 뒤에 relay로 넘긴다 (트랜잭션 안에서 큐에 넣지 않는 이유는 파일 상단 [트랜잭션 안에서 바로 큐에 넣으면 생기는 문제]).
   * notice_outbox에는 외래 키가 없어, 이 INSERT가 다른 행에 잠금을 걸지 않는다 (호출하는 쪽의 잠금 순서가 그대로다).
   */
  async record(tx: Prisma.TransactionClient, entries: OutboxEntry[]): Promise<OutboxRecord[]> {
    if (entries.length === 0) return [];
    const records = entries.map((e) => ({ ...e, id: newPublicId() }));
    // 시각은 앱에서 정해 넣는다: 점검이 앱 시각(new Date())과 비교하므로 DB 서버의 시간대 설정과 관계없이 같은 기준이 된다
    const createdAt = new Date();
    await tx.noticeOutbox.createMany({
      data: records.map((r) => ({
        publicId: r.id,
        queue: r.queue,
        jobName: r.name,
        payload: r.data,
        createdAt,
      })),
    });
    return records;
  }

  /**
   * 커밋된 알림을 큐에 넣는다. 실패해도(Redis 장애) 오류를 던지지 않는다: 상태 변경은 이미 커밋됐고,
   * 행이 남아 있으므로 점검(sweep)이 다시 넣는다. 요청한 사람에게 실패를 돌려줘도 다시 시도할 일이 없다.
   */
  async relay(records: OutboxRecord[]): Promise<void> {
    if (records.length === 0) return;
    try {
      await this.add(records);
    } catch (e) {
      this.logger.warn(
        `알림 작업 ${records.length}건을 큐에 넣지 못했습니다. 대기열 점검이 다시 넣습니다: ${String(e)}`,
      );
    }
  }

  /**
   * 점검 1회: 커밋된 지 RELAY_GRACE_MS가 지났는데 남아 있는 행을 큐에 다시 넣는다. 넣은 행 수를 돌려준다.
   * 아직 큐에 있는 작업(대기·실행 중·재시도 대기)은 같은 작업 ID라 BullMQ가 새로 넣지 않으므로 그대로 이어진다.
   * 큐에 넣지 못하면 예외를 던진다 (점검을 부르는 쪽이 로그를 남기고, 다음 점검에서 다시 시도한다).
   * @param now 기준 시각 (기본: 지금)
   */
  async sweep(now: Date = new Date()): Promise<number> {
    const cutoff = new Date(now.getTime() - RELAY_GRACE_MS);
    // 커서를 다음 점검으로 이어 간다(돌아가며 보기): 매번 0부터 보면 행이 SWEEP_BATCH × SWEEP_MAX_PAGES(2000)건을 넘게 밀렸을 때
    // 앞쪽 2000건만 매분 다시 넣고, 그 뒤에 있는 행(큐에 못 들어간 것)은 앞이 다 풀릴 때까지 영영 넣지 못했다. 끝까지 보면 0으로 돌아간다
    let cursor = this.sweepCursor;
    let total = 0;
    for (let page = 0; page < SWEEP_MAX_PAGES; page++) {
      const rows = await this.prisma.noticeOutbox.findMany({
        where: { createdAt: { lte: cutoff }, id: { gt: cursor } },
        orderBy: { id: 'asc' },
        take: SWEEP_BATCH,
      });
      if (rows.length > 0) {
        await this.add(rows.flatMap((r) => this.toRecord(r)));
        total += rows.length;
        cursor = rows[rows.length - 1].id;
      }
      if (rows.length < SWEEP_BATCH) {
        cursor = 0n; // 끝까지 봤다: 다음 점검은 처음부터
        break;
      }
    }
    this.sweepCursor = cursor;
    return total;
  }

  /** 점검이 이어 볼 곳 (서버마다 따로, 재시작하면 처음부터). sweep 주석 */
  private sweepCursor = 0n;

  /**
   * 워커의 작업 처리. 대기열 행이 남아 있을 때만 deliver를 부르고, 끝나면 행을 지운다.
   *   행이 없음      → 이미 끝난 알림(점검이 다시 넣은 작업 등). 아무것도 하지 않는다
   *   deliver 성공   → 행을 지운다 (보냈거나, 상태·받는 사람을 다시 보고 보낼 필요가 없었다)
   *   deliver 실패   → 예외를 그대로 던져 BullMQ가 다시 시도하게 한다. 마지막 시도였으면 행도 지운다
   *                    (남겨 두면 점검이 새 작업으로 넣어 다시 시도 정책보다 오래 끝없이 보내려 한다)
   */
  async handle<T extends OutboxJobRef>(
    job: Job<T>,
    deliver: (data: T) => Promise<void>,
  ): Promise<void> {
    const id = job.data.outboxId;
    const row = await this.prisma.noticeOutbox.findUnique({
      where: { publicId: id },
      select: { id: true },
    });
    if (!row) return;
    try {
      await deliver(job.data);
    } catch (e) {
      if (isLastAttempt(job)) {
        // 원래 오류를 가리지 않게, 행 정리 실패는 로그만 남긴다 (남은 행은 점검이 다시 넣어 한 번 더 시도된다)
        await this.finish(id).catch((err: unknown) =>
          this.logger.error(`알림 대기열 행을 지우지 못했습니다 (${id}): ${String(err)}`),
        );
      }
      throw e;
    }
    await this.finish(id);
  }

  // ---------- 내부 함수 ----------

  /** 끝난 알림의 행을 지운다 (이미 지워졌으면 아무것도 하지 않는다) */
  private async finish(id: string): Promise<void> {
    await this.prisma.noticeOutbox.deleteMany({ where: { publicId: id } });
  }

  /** 큐별로 모아 한 번에 넣는다 */
  private async add(records: OutboxRecord[]): Promise<void> {
    const byQueue = new Map<OutboxQueue, OutboxRecord[]>();
    for (const r of records) {
      const list = byQueue.get(r.queue);
      if (list) list.push(r);
      else byQueue.set(r.queue, [r]);
    }
    for (const [name, list] of byQueue) {
      await this.queues[name].addBulk(
        list.map((r) => ({
          name: r.name,
          data: { ...r.data, outboxId: r.id },
          opts: { ...JOB_OPTIONS[name], jobId: outboxJobId(r.id) },
        })),
      );
    }
  }

  /** DB 행 → 넣을 알림. 알 수 없는 큐 이름의 행(코드에서 큐를 없앤 경우)은 넣지 않고 로그만 남긴다 */
  private toRecord(row: NoticeOutbox): OutboxRecord[] {
    if (!(row.queue in this.queues)) {
      this.logger.error(`알 수 없는 큐의 알림 대기열 행입니다 (${row.publicId}, ${row.queue})`);
      return [];
    }
    return [
      {
        id: row.publicId,
        queue: row.queue as OutboxQueue,
        name: row.jobName,
        data: row.payload as object,
      },
    ];
  }
}
