// 보관 기간이 정해진 기록의 주기 정리. (workers.module.ts에 등록, 워커와 같은 프로세스에서 돈다)
//
// [무엇을 얼마나 두나]  (개인정보 보호법 제21조: 보관 기간이 지나면 지체 없이 파기)
//   - admin_access_logs          관리자 조회 기록    2년 (안전성 확보조치 기준 제8조①: 1년, 정보주체 5만 명 이상이면 2년 → 처음부터 2년)
//   - withdrawn_billing_records  탈퇴 계정 거래 상대 5년 (전자상거래법 시행령 제6조 대금결제 기록, 국세기본법 증빙)
//   - error_reports              오류 기록           마지막으로 난 지 1년 (겪은 사람·브라우저 정보를 끝없이 두지 않게)
//   관리자 감사 기록(admin_audit_logs)은 지우지 않는다: 권한 부여·변경 기록은 3년 이상 보관해야 하고 행 수가 적다.
//
// 하루에 한 번이면 된다. 지우는 대상이 "기준 시각보다 오래된 행"이라 여러 서버에서 동시에 돌아도 결과가 같다 (auth-token-sweeper.ts와 같은 방식)
import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { PrismaService } from './prisma/prisma.service';

const DAY_MS = 86_400_000;
// 법정 기간은 '년'이라 일수(365일×N)로 세면 2월 29일이 낀 해에 하루 일찍 지운다 → 달력 기준 년으로 센다
export const ACCESS_LOG_KEEP_YEARS = 2;
export const WITHDRAWN_RECORD_KEEP_YEARS = 5;
export const ERROR_REPORT_KEEP_DAYS = 365;

const SWEEP_INTERVAL_MS = DAY_MS;
const FIRST_SWEEP_DELAY_MS = 10 * 60_000;

const before = (now: Date, days: number) => new Date(now.getTime() - days * DAY_MS);
// 법정 보관 기간은 달력 기준 년(2월 29일 포함)이라 같은 날짜의 N년 전을 기준으로 한다
export const yearsBefore = (now: Date, years: number) => {
  const d = new Date(now);
  d.setUTCFullYear(d.getUTCFullYear() - years);
  return d;
};

/** 보관 기간이 지난 행을 지운다. 지운 수를 돌려준다 (테스트·로그용) */
export async function pruneExpiredRecords(prisma: PrismaService, now = new Date()) {
  const [access, withdrawn, errors] = await Promise.all([
    prisma.adminAccessLog.deleteMany({
      where: { createdAt: { lt: yearsBefore(now, ACCESS_LOG_KEEP_YEARS) } },
    }),
    prisma.withdrawnBillingRecord.deleteMany({
      where: { withdrawnAt: { lt: yearsBefore(now, WITHDRAWN_RECORD_KEEP_YEARS) } },
    }),
    prisma.errorReport.deleteMany({
      where: { lastAt: { lt: before(now, ERROR_REPORT_KEEP_DAYS) } },
    }),
  ]);
  return { access: access.count, withdrawn: withdrawn.count, errors: errors.count };
}

@Injectable()
export class RecordRetentionSweeper implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(RecordRetentionSweeper.name);
  private first?: NodeJS.Timeout;
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(private readonly prisma: PrismaService) {}

  onApplicationBootstrap(): void {
    this.first = setTimeout(() => void this.tick(), FIRST_SWEEP_DELAY_MS);
    this.timer = setInterval(() => void this.tick(), SWEEP_INTERVAL_MS);
    this.first.unref();
    this.timer.unref();
  }

  onModuleDestroy(): void {
    if (this.first) clearTimeout(this.first);
    if (this.timer) clearInterval(this.timer);
  }

  /** 한 번 정리한다. 실패해도 로그만 남기고 다음 주기에 다시 한다 */
  async tick(now = new Date()): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const n = await pruneExpiredRecords(this.prisma, now);
      if (n.access + n.withdrawn + n.errors > 0) {
        this.logger.log(
          `보관 기간이 지난 기록 정리: 관리자 조회 ${n.access}건, 탈퇴 거래 상대 ${n.withdrawn}건, 오류 ${n.errors}건`,
        );
      }
    } catch (e) {
      this.logger.error(`보관 기간이 지난 기록 정리 실패: ${String(e)}`);
    } finally {
      this.running = false;
    }
  }
}
