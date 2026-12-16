// AI 시안 생성 큐의 워커. (Flask에서 Celery 워커가 하던 일)
//
// 작업 큐(Redis)에서 생성 작업을 하나씩 꺼내 domains/drafts/generation.service.ts에 넘긴다.
// 실제 처리 로직은 서비스에 있고, 이 파일은 "큐에서 꺼내서 넘기기"와 시도 횟수 전달,
// 큐가 작업을 최종 실패로 끝냈을 때 DB를 정리하도록 알리는 일만 한다.
//
// [지금은 API 서버와 같은 프로세스에서 실행]
//   app.module.ts가 WorkersModule을 불러오면 API 서버가 뜰 때 워커도 함께 돈다.
//   생성량이 늘면 워커만 따로 띄우는 진입점(예: src/worker.ts)을 만들어 서버를 분리할 수 있다.
import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { Job } from 'bullmq';
import { GENERATION_QUEUE, GenerationJobData } from '../../core/infra/queue/queues';
import { GenerationService } from './generation.service';

// 동시에 처리할 생성 작업 수. 공급사 요청 한도·서버 메모리를 보고 조정한다
const CONCURRENCY = 2;

@Processor(GENERATION_QUEUE, { concurrency: CONCURRENCY })
export class GenerationWorker extends WorkerHost {
  private readonly logger = new Logger(GenerationWorker.name);

  constructor(private readonly generation: GenerationService) {
    super();
  }

  async process(job: Job<GenerationJobData>): Promise<void> {
    // attemptsMade: 지금까지 실패한 횟수 → 이번 시도 번호는 +1
    await this.generation.run(job.data.jobId, job.attemptsMade + 1, job.opts.attempts ?? 1);
  }

  /**
   * process()가 예외를 던질 때마다 BullMQ가 부른다. (재시도가 남은 실패에도 불린다)
   *
   * [왜 필요한가?]
   *   run()은 생성 단계의 오류를 직접 잡아, 마지막 시도면 작업·버전을 FAILED로 바꾸고 예약을 반환한 뒤 정상 종료한다.
   *   하지만 그 밖의 단계(삭제 확인, RUNNING으로 바꾸기 등)에서 마지막 시도에 예외가 나면
   *   큐는 시도 횟수를 다 썼으므로 작업을 실패로 끝내고, DB는 QUEUED·RUNNING인 채로 남는다.
   *   그래서 큐가 더 이상 다시 시도하지 않는 실패이면 failUnfinished로 DB를 정리한다.
   *   (재시도가 남은 실패는 큐가 다시 실행하므로 건드리지 않는다. 이미 끝난 작업이면 failUnfinished가 아무것도 하지 않는다)
   */
  @OnWorkerEvent('failed')
  async onFailed(job: Job<GenerationJobData> | undefined): Promise<void> {
    if (!job) return;
    // 실패 처리(moveToFailed) 뒤에 불리므로 attemptsMade에는 이번 시도까지 들어 있다.
    // finishedOn은 큐가 작업을 최종 실패로 옮겼을 때만 채워진다 (재시도 예정이면 비어 있다)
    const final = Boolean(job.finishedOn) || job.attemptsMade >= (job.opts.attempts ?? 1);
    if (!final) return;
    try {
      await this.generation.failUnfinished(job.data.jobId);
    } catch (e) {
      // 여기서 실패해도 주기 점검(generation-sweeper.ts)이 나중에 다시 정리한다
      this.logger.error(`최종 실패한 생성 작업 정리 실패 job=${job.data.jobId}: ${String(e)}`);
    }
  }
}
