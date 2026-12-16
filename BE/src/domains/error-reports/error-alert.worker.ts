// 새 오류 알림 메일 큐의 워커. 처음 보는 오류가 기록되면 운영자 주소(ERROR_ALERT_EMAIL)로 한 통 보낸다.
// 큐를 쓰는 이유는 core/infra/queue/queues.ts의 ERROR_ALERT_QUEUE 주석 참고.
import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Job } from 'bullmq';
import { Env } from '../../core/config/env.validation';
import { MailService } from '../../core/infra/mail/mail.service';
import { ERROR_ALERT_QUEUE, ErrorAlertJobData } from '../../core/infra/queue/queues';

@Processor(ERROR_ALERT_QUEUE)
export class ErrorAlertWorker extends WorkerHost {
  private readonly logger = new Logger(ErrorAlertWorker.name);

  constructor(
    private readonly mail: MailService,
    private readonly config: ConfigService<Env, true>,
  ) {
    super();
  }

  async process(job: Job<ErrorAlertJobData>): Promise<void> {
    // 큐에 넣은 뒤 주소를 지웠으면 보내지 않는다
    const to = this.config.get('ERROR_ALERT_EMAIL', { infer: true });
    if (!to) return;
    const { fingerprint, source, message, url } = job.data;
    // 남이 보낸 글(공개 /client-errors)이 줄을 나누면 메일 틀이 주소 한 줄을 공식 단추로 만든다 → 한 줄로 편다
    const flatMessage = message.replace(/\s+/g, ' ');
    const flatUrl = url?.replace(/\s+/g, ' ') ?? null;
    try {
      await this.mail.send({
        to,
        subject: `[Scenarié] 새 오류 (${source}): ${flatMessage.slice(0, 80)}`,
        text: [
          `새 오류가 기록됐어요. 같은 오류는 다시 알리지 않아요.`,
          ``,
          `출처: ${source}`,
          `메시지: ${flatMessage}`,
          `주소: ${flatUrl ?? '-'}`,
          ``,
          `횟수·스택은 DB의 error_reports 표에서 fingerprint = '${fingerprint}'로 찾아보세요.`,
        ].join('\n'),
      });
    } catch (e) {
      // 다시 던지면 BullMQ가 백오프 후 다시 시도한다. 마지막 시도까지 실패하면 작업은 버려지므로 로그로 남긴다
      const attempt = job.attemptsMade + 1;
      const max = job.opts.attempts ?? 1;
      const line = `새 오류 알림 메일 실패 (${fingerprint}, ${attempt}/${max}회): ${String(e)}`;
      if (attempt >= max) this.logger.error(`${line} → 다시 시도하지 않음`);
      else this.logger.warn(line);
      throw e;
    }
  }
}
