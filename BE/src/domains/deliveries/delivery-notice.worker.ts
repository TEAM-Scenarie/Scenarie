// 납품 알림 메일(납품 알림, 광고주의 수령 확인·수정 요청 알림, 수령 확인 리마인더, 자동 수령 확정 안내) 큐의 워커. (계정 메일 워커 auth-mail.worker.ts와 같은 구조)
//
// 작업 큐(Redis)에서 알림 작업을 꺼내 delivery-reminder.service.ts의 deliver에 넘긴다.
// 실제 처리(상태·받는 사람 다시 확인 → 문구 만들기 → 발송)는 서비스에 있고, 이 파일은 "꺼내서 넘기기"와 실패 기록만 한다.
// 작업은 알림 대기열(notice_outbox)을 거쳐 들어오므로, 그 행이 남아 있을 때만 보내고 끝나면 지운다
// (NoticeOutboxService.handle: 점검이 같은 알림을 다시 넣어도 한 번만 보낸다).
// 큐를 쓰는 이유는 core/infra/queue/queues.ts의 DELIVERY_NOTICE_QUEUE 주석 참고.
import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { Job } from 'bullmq';
import { isLastAttempt, NoticeOutboxService } from '../../core/infra/queue/notice-outbox.service';
import {
  DELIVERY_NOTICE_QUEUE,
  DeliveryNoticeJobData,
  OutboxJobRef,
} from '../../core/infra/queue/queues';
import { DeliveryReminderService } from './delivery-reminder.service';

// 동시에 처리할 메일 작업 수. 대부분 메일 서버 응답을 기다리는 시간이라 몇 개를 같이 처리한다
const CONCURRENCY = 3;

@Processor(DELIVERY_NOTICE_QUEUE, { concurrency: CONCURRENCY })
export class DeliveryNoticeWorker extends WorkerHost {
  private readonly logger = new Logger(DeliveryNoticeWorker.name);

  constructor(
    private readonly reminders: DeliveryReminderService,
    private readonly outbox: NoticeOutboxService,
  ) {
    super();
  }

  async process(job: Job<DeliveryNoticeJobData & OutboxJobRef>): Promise<void> {
    try {
      await this.outbox.handle(job, (data) => this.reminders.deliver(data));
    } catch (e) {
      // 예외를 다시 던지면 BullMQ가 백오프 후 다시 시도한다. 마지막 시도까지 실패하면 작업은 버려지므로 로그로 남긴다.
      // 받는 사람 주소는 남기지 않는다 (개인정보). 어느 회차의 어떤 알림이 몇 번째 시도에서 실패했는지만 남긴다
      const attempt = job.attemptsMade + 1;
      const max = job.opts.attempts ?? 1;
      const message = e instanceof Error ? e.message : String(e);
      const line = `납품 알림 메일 실패 (${job.data.kind} ${job.data.deliveryId}, ${attempt}/${max}회): ${message}`;
      if (isLastAttempt(job)) this.logger.error(`${line} → 다시 시도하지 않음`);
      else this.logger.warn(line);
      throw e;
    }
  }
}
