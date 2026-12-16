// 휴지통 주기 정리: 지운 지 30일(TRASH_RETENTION_DAYS)이 지난 자료 파일을 저장소와 DB에서 지운다.
// (workers.module.ts에 등록, 다른 정리 작업과 같은 프로세스에서 돈다. 규칙은 trash.ts 상단 주석)
//
// [왜 주기 정리인가]  되살릴 수 있는 기간 동안은 저장소 파일을 남겨 둬야 하고, 기간이 지나면 아무도 열 수 없는 파일이
//   저장소 용량만 차지한다. 지울 때 따로 예약하지 않고 "30일이 지난 휴지통 행"을 주기적으로 찾아 지운다.
// [서버가 여러 대여도 괜찮나?]  행 삭제를 "아직 30일이 지난 채 휴지통에 있음" 조건으로 하므로(file.service.ts purgeExpiredTrash)
//   여러 곳에서 동시에 돌아도 한 곳만 지운다. 같은 프로세스 안에서는 앞 정리가 끝나기 전에 다음 정리를 시작하지 않는다.
// [작업실은 지우지 않는다]  30일이 지나면 되살릴 수만 없다. 사용량·주문·납품 기록과 얽혀 있어 행을 남긴다 (trash.ts).
import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { FileService } from '../files/file.service';

// 정리 주기. 날짜 단위 기준이라 자주 돌 필요가 없다
const SWEEP_INTERVAL_MS = 60 * 60_000;
// 서버가 뜬 뒤 첫 정리까지 (자주 다시 켜는 개발 중에도 한 번은 돌게 주기보다 짧게)
const FIRST_SWEEP_DELAY_MS = 5 * 60_000;

@Injectable()
export class TrashSweeper implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(TrashSweeper.name);
  private first?: NodeJS.Timeout;
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(private readonly files: FileService) {}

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
      const n = await this.files.purgeExpiredTrash(now);
      if (n > 0) this.logger.log(`휴지통에서 30일이 지난 자료 ${n}건을 정리했습니다.`);
      return n;
    } catch (e) {
      this.logger.error(`휴지통 정리 실패: ${String(e)}`);
      return 0;
    } finally {
      this.running = false;
    }
  }
}
