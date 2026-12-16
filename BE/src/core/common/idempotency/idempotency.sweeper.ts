// 기한이 지난 중복 방지 기록(idempotency_keys)의 주기 정리. (workers.module.ts에 등록, 워커와 같은 프로세스에서 돈다)
//
// [왜 필요한가]
//   키 행은 24시간이 지나면 쓰이지 않지만(idempotency.interceptor.ts가 없는 키로 본다) 지우는 곳이 없으면 끝없이 쌓인다.
//   응답 내용(response_body)도 들고 있어 테이블이 빨리 커진다. 정리 방식은 오래된 토큰 기록 정리(auth-token-sweeper.ts)와 같다.
// [무엇을 지우나]  expires_at이 지난 행 (COMPLETED·IN_PROGRESS 모두. 24시간 넘게 처리 중인 요청은 없다)
//   한 번에 BATCH_SIZE행씩 지운다: 한 문장으로 많이 지우면 그동안 인덱스 잠금이 길어져 새 키를 넣는 요청이 기다린다.
// [서버가 여러 대여도 괜찮나?]  "기준 시각보다 오래된 행"을 지우는 일이라 여러 곳에서 동시에 돌아도 결과가 같다.
//   같은 프로세스 안에서는 앞 정리가 끝나기 전에 다음 정리를 시작하지 않는다 (running).
import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { PrismaService } from '../../infra/prisma/prisma.service';

// 정리 주기. 하루치 기록이 기준이라 자주 돌 필요가 없다
const SWEEP_INTERVAL_MS = 60 * 60_000;
// 서버가 뜬 뒤 첫 정리까지 기다리는 시간 (자주 다시 켜는 개발 중에도 한 번은 돌게 주기보다 짧게)
const FIRST_SWEEP_DELAY_MS = 5 * 60_000;
// 한 번에 지우는 행 수, 한 번의 정리에서 반복하는 최대 횟수 (남은 행은 다음 주기에)
const BATCH_SIZE = 1000;
const MAX_BATCHES = 50;

/** 기한이 지난 키 행을 지운다. 지운 행 수 */
export async function pruneExpiredIdempotencyKeys(
  prisma: PrismaService,
  now = new Date(),
): Promise<number> {
  let total = 0;
  for (let i = 0; i < MAX_BATCHES; i++) {
    const rows = await prisma.idempotencyKey.findMany({
      where: { expiresAt: { lte: now } },
      select: { id: true },
      orderBy: { expiresAt: 'asc' },
      take: BATCH_SIZE,
    });
    if (rows.length === 0) break;
    // 다시 조건을 걸어 지운다: 고른 뒤 같은 키가 새로 잡혔다면(지난 행을 지우고 새로 넣음) 그 행은 id가 달라 지워지지 않는다
    const { count } = await prisma.idempotencyKey.deleteMany({
      where: { id: { in: rows.map((r) => r.id) }, expiresAt: { lte: now } },
    });
    total += count;
    if (rows.length < BATCH_SIZE) break;
  }
  return total;
}

@Injectable()
export class IdempotencySweeper implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(IdempotencySweeper.name);
  private first?: NodeJS.Timeout;
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(private readonly prisma: PrismaService) {}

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
      const n = await pruneExpiredIdempotencyKeys(this.prisma, now);
      if (n > 0) this.logger.log(`기한이 지난 중복 방지 기록 ${n}건을 정리했습니다.`);
      return n;
    } catch (e) {
      this.logger.error(`중복 방지 기록 정리 실패: ${String(e)}`);
      return 0;
    } finally {
      this.running = false;
    }
  }
}
