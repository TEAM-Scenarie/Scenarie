// 요금제·결제 안내 메일 큐의 워커. (납품 알림 워커 deliveries/delivery-notice.worker.ts와 같은 구조)
//
// 작업은 알림 대기열(notice_outbox)을 거쳐 들어오므로, 그 행이 남아 있을 때만 보내고 끝나면 지운다
// (NoticeOutboxService.handle: 점검이 같은 안내를 다시 넣어도 한 번만 보낸다).
// 실제 처리(받는 사람 다시 확인 → 문구 → 발송)는 billing-notice.service.ts deliver.
import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { Job } from 'bullmq';
import { isLastAttempt, NoticeOutboxService } from '../../core/infra/queue/notice-outbox.service';
import {
  BILLING_NOTICE_QUEUE,
  BillingNoticeJobData,
  OutboxJobRef,
} from '../../core/infra/queue/queues';
import { BillingNoticeService } from './billing-notice.service';

// 동시에 처리할 메일 작업 수. 대부분 메일 서버 응답을 기다리는 시간이라 몇 개를 같이 처리한다
const CONCURRENCY = 3;

@Processor(BILLING_NOTICE_QUEUE, { concurrency: CONCURRENCY })
export class BillingNoticeWorker extends WorkerHost {
  private readonly logger = new Logger(BillingNoticeWorker.name);

  constructor(
    private readonly notices: BillingNoticeService,
    private readonly outbox: NoticeOutboxService,
  ) {
    super();
  }

  async process(job: Job<BillingNoticeJobData & OutboxJobRef>): Promise<void> {
    try {
      await this.outbox.handle(job, (data) => this.notices.deliver(data));
    } catch (e) {
      // 받는 사람 주소는 남기지 않는다 (개인정보). 어느 작업실의 어떤 안내가 몇 번째 시도에서 실패했는지만
      const attempt = job.attemptsMade + 1;
      const max = job.opts.attempts ?? 1;
      const message = e instanceof Error ? e.message : String(e);
      const line = `요금제 안내 메일 실패 (${job.data.kind} ${job.data.userId}, ${attempt}/${max}회): ${message}`;
      if (isLastAttempt(job)) this.logger.error(`${line} → 다시 시도하지 않음`);
      else this.logger.warn(line);
      throw e;
    }
  }
}
