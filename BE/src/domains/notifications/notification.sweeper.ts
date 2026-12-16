// 오래된 앱 안 알림의 주기 정리. (workers.module.ts에 등록, 다른 정리 작업과 같은 프로세스에서 돈다)
//
// [왜 필요한가]  알림은 활동마다 받는 사람 수만큼 쌓인다. 벨 목록은 최근 소식을 보는 곳이라
//   NOTIFICATION_RETENTION_DAYS(90일)가 지난 알림은 읽음 여부와 관계없이 지운다. 지난 일은 활동 기록(activity_logs)에 남아 있다.
// [서버가 여러 대여도 괜찮나?]  "기준 시각보다 오래된 행"을 지우는 일이라 여러 곳에서 동시에 돌아도 결과가 같다
//   (idempotency.sweeper.ts와 같은 방식). 같은 프로세스 안에서는 앞 정리가 끝나기 전에 다음 정리를 시작하지 않는다.
import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { NotificationService } from './notification.service';

// 정리 주기. 날짜 단위 기준이라 자주 돌 필요가 없다
const SWEEP_INTERVAL_MS = 60 * 60_000;
// 서버가 뜬 뒤 첫 정리까지 (자주 다시 켜는 개발 중에도 한 번은 돌게 주기보다 짧게)
const FIRST_SWEEP_DELAY_MS = 5 * 60_000;

@Injectable()
export class NotificationSweeper implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(NotificationSweeper.name);
  private first?: NodeJS.Timeout;
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(private readonly notifications: NotificationService) {}

  onApplicationBootstrap(): void {
    this.first = setTimeout(() => void this.tick(), FIRST_SWEEP_DELAY_MS);
    this.timer = setInterval(() => void this.tick(), SWEEP_INTERVAL_MS);
    // 이 타이머 때문에 프로세스가 종료되지 못하는 일이 없게 한다
    this.first.unref();
    this.timer.unref();
  }

  onModuleDestroy(): void {
    if (this.first) clearTimeout(this.first);
    if (this.timer) clearInterval(this.timer);
  }

  /** 한 번 정리한다. 실패해도 로그만 남기고 다음 주기에 다시 한다 */
  async tick(now = new Date()): Promise<number> {
    if (this.running) return 0;
    this.running = true;
    try {
      const n = await this.notifications.prune(now);
      if (n > 0) this.logger.log(`오래된 알림 ${n}건을 정리했습니다.`);
      return n;
    } catch (e) {
      this.logger.error(`알림 정리 실패: ${String(e)}`);
      return 0;
    } finally {
      this.running = false;
    }
  }
}
