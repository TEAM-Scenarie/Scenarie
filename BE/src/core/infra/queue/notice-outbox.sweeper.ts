// 알림 대기열(notice_outbox)의 주기 점검. (workers.module.ts에 등록, 워커와 같은 프로세스에서 돈다)
//
// 1분마다 notice-outbox.service.ts의 sweep()을 불러, 커밋됐는데 큐에 들어가지 못한(Redis 장애, 커밋 직후 프로세스 종료)
// 알림이나 큐에서 사라진 알림을 다시 넣는다. 무엇을 어떻게 판단하는지는 그 파일 상단 주석 참고.
//
// [서버가 여러 대여도 괜찮나?]
//   같은 행은 같은 작업 ID로 넣으므로 여러 곳에서 동시에 넣어도 큐에는 하나만 들어가고, 워커는 행이 남아 있을 때만 보낸다.
//   같은 프로세스 안에서는 앞 점검이 끝나기 전에 다음 점검을 시작하지 않는다 (running).
import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { NoticeOutboxService } from './notice-outbox.service';

// 점검 주기. 서버가 뜬 뒤 첫 점검도 이만큼 지나서 한다
const SWEEP_INTERVAL_MS = 60_000;

@Injectable()
export class NoticeOutboxSweeper implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(NoticeOutboxSweeper.name);
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(private readonly outbox: NoticeOutboxService) {}

  onApplicationBootstrap(): void {
    this.timer = setInterval(() => void this.tick(), SWEEP_INTERVAL_MS);
    // 이 타이머 때문에 프로세스가 종료되지 못하는 일이 없게 한다
    this.timer.unref();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  private async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const relayed = await this.outbox.sweep();
      // 재시도 대기 중인 작업(이미 큐에 있어 BullMQ가 합친 것)도 세므로, 매 분 남는 일반 로그 대신 debug로 남긴다
      if (relayed > 0) this.logger.debug(`남아 있는 알림 ${relayed}건을 큐에 다시 넣었습니다.`);
    } catch (e) {
      // Redis가 아직 내려가 있으면 여기로 온다. 행은 그대로 남아 다음 점검에서 다시 시도된다
      this.logger.error(`알림 대기열 점검 실패: ${String(e)}`);
    } finally {
      this.running = false;
    }
  }
}
