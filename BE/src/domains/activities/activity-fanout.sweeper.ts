// 아직 알림을 나누지 못한 활동 기록을 다시 나눈다 (#16). (workers.module.ts에 등록, 다른 정리 작업과 같은 프로세스에서 돈다)
//
// [왜 필요한가]  활동 기록은 변경과 같은 트랜잭션에서 쓰고, 알림은 커밋된 뒤 요청 쪽이 바로 나눈다(activity-log.service.ts record).
//   커밋과 나누기 사이에 서버가 죽거나 나누기가 실패하면 그 기록은 notified_at = NULL로 남는다. 여기서 주기적으로 찾아 나눈다.
// [서버가 여러 대여도 괜찮나?]  fanout이 notified_at이 NULL인 행만 바꾸는 UPDATE로 먼저 차지해서, 겹쳐도 한 번만 나눈다.
//   같은 프로세스 안에서는 앞 점검이 끝나기 전에 다음 점검을 시작하지 않는다.
import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { ActivityLogService } from './activity-log.service';

// 점검 주기. 놓친 알림이 이 시간 안에는 나가도록 짧게 둔다 (찾는 쿼리는 notified_at 인덱스라 가볍다)
const SWEEP_INTERVAL_MS = 30_000;
// 막 쓴 기록은 요청 쪽이 나누는 중일 수 있어 이만큼 지난 것만 본다
const GRACE_MS = 30_000;

@Injectable()
export class ActivityFanoutSweeper implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(ActivityFanoutSweeper.name);
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(private readonly activity: ActivityLogService) {}

  onApplicationBootstrap(): void {
    this.timer = setInterval(() => void this.tick(), SWEEP_INTERVAL_MS);
    this.timer.unref(); // 이 타이머 때문에 프로세스가 종료되지 못하는 일이 없게 한다
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  /** 한 번 점검한다. 실패해도 로그만 남기고 다음 주기에 다시 한다 */
  async tick(now = new Date()): Promise<number> {
    if (this.running) return 0;
    this.running = true;
    try {
      const n = await this.activity.fanoutPending(new Date(now.getTime() - GRACE_MS));
      if (n > 0) this.logger.warn(`놓친 활동 알림 ${n}건을 다시 나눴습니다.`);
      return n;
    } catch (e) {
      this.logger.error(`활동 알림 다시 나누기 실패: ${String(e)}`);
      return 0;
    } finally {
      this.running = false;
    }
  }
}
