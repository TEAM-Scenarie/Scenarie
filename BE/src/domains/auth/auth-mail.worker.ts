// 계정 메일(이메일 인증·비밀번호 재설정·이메일 변경 링크, 보안 알림) 큐의 워커.
//
// 작업 큐(Redis)에서 메일 작업을 꺼내 domains/auth/auth.service.ts의 deliverAccountMail에 넘긴다.
// 실제 처리(가입 여부 확인 → 토큰 발급 → 발송)는 서비스에 있고, 이 파일은 "꺼내서 넘기기"와 실패 기록만 한다.
// 큐를 쓰는 이유는 core/infra/queue/queues.ts의 AUTH_MAIL_QUEUE 주석 참고.
import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { Job } from 'bullmq';
import { maskEmail } from '../../core/common/utils/mask-email';
import { AUTH_MAIL_QUEUE, AuthMailJobData } from '../../core/infra/queue/queues';
import { AuthService } from './auth.service';

// 동시에 처리할 메일 작업 수. 대부분 메일 서버 응답을 기다리는 시간이라 몇 개를 같이 처리한다
const CONCURRENCY = 5;
// 오류 문구 안의 이메일 주소. 메일 서버의 거부 응답은 받는 주소를 그대로 담아 오는 일이 많다 (예: "550 <a@b.com>: Recipient address rejected")
const EMAIL_IN_TEXT = /[^\s<>"'(),;:[\]]+@[^\s<>"'(),;:[\]]+/g;

@Processor(AUTH_MAIL_QUEUE, { concurrency: CONCURRENCY })
export class AuthMailWorker extends WorkerHost {
  private readonly logger = new Logger(AuthMailWorker.name);

  constructor(private readonly auth: AuthService) {
    super();
  }

  async process(job: Job<AuthMailJobData>): Promise<void> {
    try {
      // attemptsMade > 0: 같은 작업의 재시도. 앞 시도가 토큰을 만든 뒤 발송에 실패했을 수 있으므로
      // 받는 주소별 발송 간격을 보지 않는다 (auth.service.ts deliverAccountMail 주석)
      await this.auth.deliverAccountMail(job.data, { retry: job.attemptsMade > 0 });
    } catch (e) {
      // 예외를 다시 던지면 BullMQ가 백오프 후 다시 시도한다. 마지막 시도까지 실패하면 작업은 버려지므로 로그로 남긴다.
      // 받는 사람 주소는 남기지 않는다 (개인정보). 어떤 메일이 몇 번째 시도에서 실패했는지만 남긴다
      const attempt = job.attemptsMade + 1;
      const max = job.opts.attempts ?? 1;
      // 오류 문구에 섞여 온 주소도 일부를 가린다
      const message = (e instanceof Error ? e.message : String(e)).replace(
        EMAIL_IN_TEXT,
        maskEmail,
      );
      const line = `계정 메일 발송 실패 (${job.data.kind}, ${attempt}/${max}회): ${message}`;
      if (attempt >= max) this.logger.error(`${line} → 다시 시도하지 않음`);
      else this.logger.warn(line);
      throw e;
    }
  }
}
