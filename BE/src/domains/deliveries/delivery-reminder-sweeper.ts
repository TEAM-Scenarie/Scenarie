// 납품 수령 확인 리마인더·자동 수령 확정의 주기 점검. (workers.module.ts에 등록, 워커와 같은 프로세스에서 돈다)
//
// 몇 분마다 delivery-reminder.service.ts의 sweep()을 부른다. 무엇을 어떻게 판단하는지는 그 파일 상단 주석 참고.
// 날짜 단위 정책이라 몇 분 늦어도 문제가 없고, 서버가 꺼져 있던 동안 지난 일은 다시 켜진 뒤 첫 점검에서 처리된다.
//
// [서버가 여러 대여도 괜찮나?]
//   리마인더 단계·자동 확정 모두 조건부 update라서 여러 곳에서 동시에 점검해도 한 번만 처리된다.
//   같은 프로세스 안에서는 앞 점검이 끝나기 전에 다음 점검을 시작하지 않는다 (running).
import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { DeliveryReminderService } from './delivery-reminder.service';

// 점검 주기. 서버가 뜬 뒤 첫 점검도 이만큼 지나서 한다
const SWEEP_INTERVAL_MS = 10 * 60_000;

@Injectable()
export class DeliveryReminderSweeper implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(DeliveryReminderSweeper.name);
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(private readonly reminders: DeliveryReminderService) {}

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
      await this.reminders.sweep();
    } catch (e) {
      this.logger.error(`납품 리마인더 점검 실패: ${String(e)}`);
    } finally {
      this.running = false;
    }
  }
}
