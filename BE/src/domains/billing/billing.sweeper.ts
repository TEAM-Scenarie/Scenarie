// 자동결제 구독의 주기 점검. (workers.module.ts에 등록, 워커와 같은 프로세스에서 돈다)
//
// 10분마다 billing.service.ts의 sweep()을 부른다: 해지 예약이 끝난 구독 정리, 기간 끝 1시간 전 갱신 결제, 결제 실패 뒤 다시 시도(1·3·7일),
// 결제사 응답이 끊겨 남은 청구서 정리. 흔한 '매일 한 번'보다 촘촘하게 돌아 결제일이 구독을 시작한 시각을 따라간다 (billing.rules.ts).
// 서버가 꺼져 있던 동안 지난 결제는 다시 켜진 뒤 첫 점검에서 한다.
// 이어서 요금제·결제 안내의 날짜 안내(라이선스 끝나 감·끝남, 정기결제 사전 고지)를 본다 (billing-notice.service.ts sweep).
// 결제 점검이 실패해도 안내는 따로 본다 (서로 막지 않게).
//
// [서버가 여러 대여도 괜찮나?]  결제마다 작업실·구독 행을 잠그고 PENDING 청구서를 먼저 만들어(claim) 한 기간에 한 번만 결제한다.
//   같은 프로세스 안에서는 앞 점검이 끝나기 전에 다음 점검을 시작하지 않는다 (running).
import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { BillingNoticeService } from './billing-notice.service';
import { BillingService } from './billing.service';

const SWEEP_INTERVAL_MS = 10 * 60_000;

@Injectable()
export class BillingSweeper implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(BillingSweeper.name);
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(
    private readonly billing: BillingService,
    private readonly notices: BillingNoticeService,
  ) {}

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
      const r = await this.billing.sweep();
      if (r.ended || r.charged || r.reconciled) {
        this.logger.log(`구독 점검: 끝남 ${r.ended} · 결제 ${r.charged} · 정리 ${r.reconciled}`);
      }
    } catch (e) {
      this.logger.error(`구독 점검 실패: ${String(e)}`);
    }
    try {
      const sent = await this.notices.sweep();
      if (sent) this.logger.log(`요금제 안내 ${sent}건`);
    } catch (e) {
      this.logger.error(`요금제 안내 점검 실패: ${String(e)}`);
    } finally {
      this.running = false;
    }
  }
}
