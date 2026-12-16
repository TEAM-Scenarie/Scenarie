// 초대 메일(워크스페이스 멤버 초대·광고주 초대) 큐의 워커. (계정 메일 워커 domains/auth/auth-mail.worker.ts와 같은 구조)
//
// 작업 큐(Redis)에서 초대 메일 작업을 꺼내 invitation.service.ts의 deliverInvitationMail에 넘긴다.
// 실제 처리(초대가 아직 유효한지 확인 → 링크 토큰 발급 → 발송)는 서비스에 있고, 이 파일은 "꺼내서 넘기기"와 실패 기록만 한다.
// 큐를 쓰는 이유는 core/infra/queue/queues.ts의 INVITATION_MAIL_QUEUE 주석 참고.
import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { Job } from 'bullmq';
import { INVITATION_MAIL_QUEUE, InvitationMailJobData } from '../../core/infra/queue/queues';
import { InvitationService } from './invitation.service';

// 동시에 처리할 메일 작업 수. 대부분 메일 서버 응답을 기다리는 시간이라 몇 개를 같이 처리한다.
// 일괄 초대(최대 20통)가 들어와도 메일 서버에 연결을 한꺼번에 많이 열지 않도록 계정 메일 워커와 비슷하게 작게 둔다
const CONCURRENCY = 3;

@Processor(INVITATION_MAIL_QUEUE, { concurrency: CONCURRENCY })
export class InvitationMailWorker extends WorkerHost {
  private readonly logger = new Logger(InvitationMailWorker.name);

  constructor(private readonly invitations: InvitationService) {
    super();
  }

  async process(job: Job<InvitationMailJobData>): Promise<void> {
    try {
      await this.invitations.deliverInvitationMail(job.data);
    } catch (e) {
      // 예외를 다시 던지면 BullMQ가 백오프 후 다시 시도한다 (다시 시도할 때 링크 토큰도 새로 만든다).
      // 마지막 시도까지 실패하면 작업은 버려지므로 로그로 남긴다.
      // 받는 사람 주소는 남기지 않는다 (개인정보). 어느 초대의 메일이 몇 번째 시도에서 실패했는지만 남긴다
      const attempt = job.attemptsMade + 1;
      const max = job.opts.attempts ?? 1;
      const message = e instanceof Error ? e.message : String(e);
      const line = `초대 메일 발송 실패 (초대 ${job.data.invitationId}, ${attempt}/${max}회): ${message}`;
      if (attempt >= max) this.logger.error(`${line} → 다시 시도하지 않음`);
      else this.logger.warn(line);
      throw e;
    }
  }
}
