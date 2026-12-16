// 워커 프로세스 시작점 (#17). `node dist/worker` — HTTP를 열지 않고 작업 큐 워커·주기 정리·시작 시 채우기만 돌린다.
//
// [왜 API와 나누나]
//   한 프로세스에 다 있으면 API를 다시 띄울 때마다 백필(PII·미리보기·CRC)과 정리 타이머가 같이 새로 시작하고,
//   AI 생성 작업이 이벤트 루프·메모리를 쓰는 동안 API 응답도 같이 느려진다. 배포할 때 API만 갈아 끼우면
//   돌던 생성 작업도 끊긴다. 나누면 API 재시작은 HTTP만 다시 뜨고, 워커는 자기 속도로 끝내고 내려간다.
// [한 대만 돈다]
//   리더 잠금(core/infra/leader-lock.ts)을 쥔 워커만 Nest 앱을 띄운다. 잠금을 잃으면 앱을 닫고 종료(코드 1)해
//   compose가 다시 띄우면 처음부터 잠금을 기다린다. 종료 신호를 받으면 앱을 닫고(돌던 작업이 끝날 때까지) 잠금을 놓는다.
// [PROCESS_ROLE]
//   이 파일은 worker로 고정한다. app.module.ts가 이 값으로 WorkersModule을 넣고, 이 프로세스에는 HTTP가 없어
//   ApiModule의 컨트롤러는 쓰이지 않는다 (서비스는 워커가 함께 쓴다).
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import Redis from 'ioredis';
import { acquireLeadership } from './core/infra/leader-lock';

process.env.PROCESS_ROLE = 'worker';

const LEADER_KEY = 'scenarie:worker-leader';
const log = new Logger('Worker');

async function bootstrap() {
  const url = process.env.REDIS_URL;
  if (!url) throw new Error('REDIS_URL이 없어 워커 리더 잠금을 잡을 수 없습니다.');
  const redis = new Redis(url, { maxRetriesPerRequest: null });

  // 잠금을 기다리는 동안 종료 신호가 오면 바로 끝낸다 (앱을 띄우기 전이라 닫을 것이 없다)
  const stop = new AbortController();
  const onSignal = () => stop.abort();
  process.once('SIGTERM', onSignal);
  process.once('SIGINT', onSignal);

  log.log('리더 잠금을 기다리는 중…');
  // ttl 30초: 워커가 죽으면 늦어도 30초 뒤 다른 워커가 이어받는다. 늘리기는 10초마다
  const lead = await acquireLeadership(redis, LEADER_KEY, {
    ttlMs: 30_000,
    pollMs: 5_000,
    signal: stop.signal,
  });
  if (!lead) {
    await redis.quit();
    return;
  }
  process.off('SIGTERM', onSignal);
  process.off('SIGINT', onSignal);
  log.log('리더 잠금을 잡았어요. 워커를 시작합니다.');

  // 앱 모듈은 잠금을 잡은 뒤에 불러온다: 불러오는 순간 app.module.ts가 PROCESS_ROLE을 읽는다 (위에서 worker로 정함)
  const { AppModule } = await import('./app.module');
  const app = await NestFactory.createApplicationContext(AppModule);
  app.enableShutdownHooks(); // SIGTERM → 돌던 작업이 끝날 때까지 기다린 뒤 닫힌다 (prisma.service.ts 등)

  // 앱이 닫히면(종료 신호) 잠금을 놓는다
  const close = app.close.bind(app);
  app.close = async () => {
    await close();
    await lead.release();
    await redis.quit();
  };

  void lead.lost.then(async () => {
    log.error('리더 잠금을 잃었어요. 다른 워커와 겹치지 않게 종료합니다.');
    await app.close().catch(() => undefined);
    process.exit(1);
  });
}

void bootstrap();
