// 끝나지 않은 채 남은 AI 시안 생성 작업의 주기 점검. (workers.module.ts에 등록, 워커와 같은 프로세스에서 돈다)
//
// [왜 필요한가?]
//   생성 작업은 DB(generation_jobs)와 작업 큐(Redis) 양쪽에 있다. 보통은 워커가 처리하면서 DB 상태를 끝까지 바꾸지만,
//   큐 쪽에서 작업이 끝나 버리면 워커의 처리 코드가 불리지 않아 DB가 진행 중(QUEUED·RUNNING)으로 남는다.
//     - 처리 중 서버가 여러 번 재시작됨 → 큐가 "멈춘 작업"으로 보고 실패 처리 (워커의 실패 이벤트도 불리지 않는다)
//     - 워커의 실패 이벤트에서 DB 정리가 실패함 (generation.worker.ts onFailed)
//     - Redis 데이터가 사라짐 → 작업 자체가 없어짐
//   그대로 두면 버전은 재시도할 수 없고(재시도 API는 FAILED만 받음), 사용량 예약도 반환되지 않는다.
//   그래서 몇 분마다 "오래 진행 중인데 큐에서는 더 실행되지 않을" 작업을 찾아 실패로 정리한다.
//
// [정리 대상]
//   1) DB에서 QUEUED·RUNNING이고 마지막 상태 변경이 STALE_AFTER_MS보다 오래됨
//      (막 만든 작업은 큐에 넣기 직전일 수 있어서 바로 건드리지 않는다: draft.service.ts enqueue는 커밋 뒤에 넣는다)
//   2) 그리고 큐에 그 작업이 없거나, 큐에서 이미 끝난(실패·완료) 상태
//   1)에 해당하는 작업은 한 번의 점검에서 100개씩 이어 읽어 모두 확인한다 (sweep 주석)
//   큐에서 대기·실행·재시도 대기 중인 작업은 대기열이 길어 오래 걸리는 것일 수 있으므로 건드리지 않는다.
//   실제 정리(작업·버전 FAILED + 예약 반환)는 generation.service.ts의 failUnfinished가 한다.
//
// [서버가 여러 대여도 괜찮나?]
//   failUnfinished는 "아직 진행 중일 때만" 바꾸는 조건부 update라서 여러 곳에서 동시에 정리해도 한 번만 처리된다.
import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { Queue } from 'bullmq';
import { GENERATION_QUEUE, GenerationJobData } from '../../core/infra/queue/queues';
import { GenerationService, UnfinishedJobCursor } from './generation.service';

// 점검 주기. 서버가 뜬 뒤 첫 점검도 이만큼 지나서 한다 (재시작 직후 큐가 멈춘 작업을 되돌리는 시간을 준다)
const SWEEP_INTERVAL_MS = 5 * 60_000;
// 마지막 상태 변경 뒤 이 시간이 지나야 정리 대상으로 본다.
// 한 번의 시도는 공급사 요청 제한 시간(2분) 안에 끝나고, 재시도 대기는 수십 초라서 이보다 넉넉히 둔다
const STALE_AFTER_MS = 10 * 60_000;
// 한 번에 읽어 확인할 작업 수. 한 번의 점검은 오래된 진행 중 작업을 이만큼씩 끝까지 넘겨 가며 본다 (sweep)
const SWEEP_BATCH = 100;
// 큐 상태를 함께 물어볼 작업 수 (Redis에 한꺼번에 몰리지 않게 작게 둔다)
const QUEUE_CHECK_CONCURRENCY = 10;
// 큐가 아직 이 작업을 실행할 상태. 이 상태면 오래됐어도 정리하지 않는다
const PENDING_STATES = new Set(['waiting', 'active', 'delayed', 'prioritized', 'waiting-children']);

@Injectable()
export class GenerationSweeper implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(GenerationSweeper.name);
  private timer?: NodeJS.Timeout;
  // 앞 회차가 아직 도는 중이면 이번 회차는 건너뛴다: 밀린 작업이 많아 5분을 넘기면 두 회차가 같은 작업을 겹쳐 보며 Redis·DB 부하만 두 배가 됐다
  private running = false;

  constructor(
    private readonly generation: GenerationService,
    @InjectQueue(GENERATION_QUEUE) private readonly queue: Queue<GenerationJobData>,
  ) {}

  onApplicationBootstrap(): void {
    this.timer = setInterval(() => {
      if (this.running) return;
      this.running = true;
      this.sweep()
        .catch((e) => this.logger.error(`생성 작업 점검 실패: ${String(e)}`))
        .finally(() => (this.running = false));
    }, SWEEP_INTERVAL_MS);
    // 이 타이머 때문에 프로세스가 종료되지 못하는 일이 없게 한다
    this.timer.unref();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  /**
   * 점검 1회. 정리한 작업 수를 돌려준다.
   * @param now 기준 시각 (기본: 지금)
   */
  async sweep(now: Date = new Date()): Promise<number> {
    const staleBefore = new Date(now.getTime() - STALE_AFTER_MS);
    let cleaned = 0;
    // [왜 페이지를 넘겨 가며 끝까지 보나?]
    //   큐에서 아직 대기 중인 작업은 건너뛰는데, 대기 중인 작업은 워커가 가져갈 때까지 DB 행이 바뀌지 않아
    //   "가장 오래된 작업"으로 계속 앞에 남는다. 앞에서 100개만 읽으면, 대기열이 길어 오래된 대기 작업이 100개를 넘을 때
    //   그 뒤에 있는 큐에서 사라진 작업은 대기열이 줄 때까지 한 번도 확인되지 않아 버전이 생성 중으로 묶이고 예약도 반환되지 않는다.
    //   그래서 (updatedAt, id) 순서로 이어 읽어, 한 번의 점검에서 오래된 진행 중 작업을 모두 확인한다.
    //   읽는 범위는 staleBefore보다 오래된 작업으로 고정되고 시작점은 계속 뒤로 가므로 반드시 끝난다
    //   (정리하거나 워커가 가져간 작업은 updatedAt이 지금으로 바뀌어 범위에서 빠진다).
    let after: UnfinishedJobCursor | undefined;
    for (;;) {
      const page = await this.generation.findUnfinishedBefore(staleBefore, SWEEP_BATCH, after);
      // 큐 확인(Redis 1~2번)은 작업마다 하나씩 기다리면 100개에 수백 번 왕복이라, QUEUE_CHECK_CONCURRENCY개씩 함께 묻는다.
      // DB 정리(failUnfinished)는 트랜잭션이라 예전처럼 하나씩 한다
      for (let i = 0; i < page.length; i += QUEUE_CHECK_CONCURRENCY) {
        const chunk = page.slice(i, i + QUEUE_CHECK_CONCURRENCY);
        const pending = await Promise.all(
          chunk.map(async ({ publicId }) => {
            // 큐 작업 ID = generation_jobs.public_id (draft.service.ts enqueue)
            const queued = await this.queue.getJob(publicId);
            return !!queued && PENDING_STATES.has(await queued.getState());
          }),
        );
        for (const [k, { publicId }] of chunk.entries()) {
          if (pending[k]) continue;
          // 작업 하나의 정리가 실패해도(트랜잭션 시간 초과·교착) 나머지는 계속한다: 멈추면 남은 작업의 예약 크레딧이 다음 회차까지 묶인다
          try {
            if (await this.generation.failUnfinished(publicId)) cleaned++;
          } catch (e) {
            this.logger.error(
              `생성 작업 ${publicId} 정리 실패, 다음 점검에서 다시 봅니다: ${String(e)}`,
            );
          }
        }
      }
      if (page.length < SWEEP_BATCH) break;
      after = page[page.length - 1];
    }
    if (cleaned > 0) this.logger.warn(`끝나지 않은 생성 작업 ${cleaned}건을 실패로 정리했습니다.`);
    return cleaned;
  }
}
