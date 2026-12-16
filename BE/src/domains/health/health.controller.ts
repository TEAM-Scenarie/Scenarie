// 헬스체크 API. 서버와 DB, 작업 큐(Redis)가 살아 있는지 확인한다.
//
// [누가 쓰나?]
//   - docker-compose / 리버스 프록시 / 모니터링 도구가 주기적으로 호출해서 장애를 감지한다.
//   - 배포 직후 "서버가 제대로 떴는지" 사람이 확인할 때도 쓴다.
//
// 경로: GET /api/health  (명세상 버전(/v1)이 붙지 않는 유일한 API → VERSION_NEUTRAL)
// 응답: 200 { data: { status: 'ok', db: 'up', redis: 'up', time } }
//       503 { data: { status: 'degraded', db: 'up' | 'down', redis: 'up' | 'down', time } }  ← 둘 중 하나라도 연결 실패
//
// [Redis도 확인하는 이유]
//   작업을 큐에 넣는 API(AI 시안 생성, 가입·인증 메일, 이메일 변경, 비밀번호 찾기, 인증 메일 재발송 등)는
//   Redis가 내려가 있으면 기다리지 않고 바로 실패한다 (core/infra/queue/queues.ts의 queueConnection).
//   DB만 확인하면 그동안에도 200 ok가 나가서, 모니터링이 장애를 알아채지 못한다.
//   그래서 Redis에도 가벼운 명령 하나를 보내 보고, 응답이 없으면 DB 장애와 같이 503으로 알린다.
//   (API 서버를 다시 시작해도 Redis는 살아나지 않으므로, "실패하면 컨테이너를 다시 시작"하는 용도의 검사에는
//    이 경로 대신 서버가 떠 있는지만 보는 방법을 쓰는 편이 맞다)
import { InjectQueue } from '@nestjs/bullmq';
import { Controller, Get, HttpStatus, Req, Res, VERSION_NEUTRAL } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Queue } from 'bullmq';
import { Request, Response } from 'express';
import { Public } from '../../core/common/decorators/public.decorator';
import { PrismaService } from '../../core/infra/prisma/prisma.service';
import { AUTH_MAIL_QUEUE } from '../../core/infra/queue/queues';

/**
 * Redis 응답을 기다리는 최대 시간.
 * 큐 연결은 끊긴 동안 명령을 바로 실패시키지만, 서버가 시작한 뒤 Redis에 한 번도 연결하지 못했으면
 * BullMQ가 첫 연결을 기다리느라 응답이 오지 않는다 (queues.ts의 queueConnection 주석).
 * 그때 헬스체크까지 멈추면 모니터링 도구는 "응답 없음"만 보게 되므로, 이 시간이 지나면 down으로 본다.
 */
const REDIS_CHECK_TIMEOUT_MS = 1000;

/**
 * DB 응답을 기다리는 최대 시간.
 * DB가 멈춰(락·디스크 문제 등) 연결은 살아 있는데 답이 오지 않으면 SELECT 1이 커넥션 풀 대기·쿼리 시간만큼 붙잡힌다.
 * 그동안 헬스체크도 응답하지 않아 모니터링 도구는 "응답 없음(타임아웃)"만 보게 되므로, 이 시간이 지나면 바로 down(503)으로 본다.
 */
const DB_CHECK_TIMEOUT_MS = 2000;

type Probe = 'up' | 'down';

@ApiTags('health')
@Controller({ path: 'health', version: VERSION_NEUTRAL })
export class HealthController {
  constructor(
    private readonly prisma: PrismaService,
    // 어느 큐든 같은 Redis 연결 설정(queueConnection)을 쓴다. 비밀번호 찾기·인증 메일이 쓰는 계정 메일 큐로 확인한다
    @InjectQueue(AUTH_MAIL_QUEUE) private readonly queue: Queue,
  ) {}

  @Public() // 모니터링 도구는 로그인하지 않으므로 인증 없이 호출 가능해야 한다
  @Get()
  async check(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    // 두 확인은 서로 관계가 없으므로 같이 보낸다 (Redis를 기다리는 동안 DB 확인이 늦어지지 않게)
    const [db, redis] = await Promise.all([this.checkDb(), this.checkRedis()]);
    const ok = db === 'up' && redis === 'up';
    // 503을 줘야 모니터링 도구가 "비정상"으로 인식한다 (200이면 정상으로 봄)
    if (!ok) res.status(HttpStatus.SERVICE_UNAVAILABLE);
    // 바깥(nginx·Caddy를 거친 요청)에는 상태만 알린다: DB·Redis가 따로 있는지·어느 쪽이 죽었는지는 공격 준비에 쓰이는 내부 정보다.
    // 서버 안의 확인(Docker healthcheck·운영자의 curl 127.0.0.1)은 프록시를 거치지 않아 X-Forwarded-For가 없고 소켓이 루프백이다 → 자세히
    if (!isInternal(req)) return { status: ok ? 'ok' : 'degraded' };
    return { status: ok ? 'ok' : 'degraded', db, redis, time: new Date().toISOString() };
  }

  /** 가장 가벼운 쿼리로 DB 연결만 확인. 실패하거나 DB_CHECK_TIMEOUT_MS 안에 답이 없으면 down */
  private checkDb(): Promise<Probe> {
    return withinTimeout(() => this.prisma.$queryRaw`SELECT 1`, DB_CHECK_TIMEOUT_MS);
  }

  /** 큐가 쓰는 Redis 연결로 명령 하나를 보내 본다. 실패하거나 REDIS_CHECK_TIMEOUT_MS 안에 답이 없으면 down */
  private checkRedis(): Promise<Probe> {
    // queue.client: 큐의 Redis 연결. 첫 연결 전이면 연결될 때까지 기다리므로 명령과 함께 시간 제한 안에 둔다.
    // BullMQ의 연결 타입에는 PING이 없어서, 없는 키 하나를 읽는다 (PING처럼 왕복 한 번이고 아무것도 바꾸지 않는다)
    return withinTimeout(
      () => this.queue.client.then((client) => client.get(`${this.queue.qualifiedName}:health`)),
      REDIS_CHECK_TIMEOUT_MS,
    );
  }
}

/** run이 ms 안에 성공하면 up, 실패하거나 시간이 지나면 down */
async function withinTimeout(run: () => PromiseLike<unknown>, ms: number): Promise<Probe> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('health check timeout')), ms);
  });
  try {
    await Promise.race([run(), timeout]);
    return 'up';
  } catch {
    return 'down';
  } finally {
    clearTimeout(timer); // 먼저 끝났으면 남은 타이머가 프로세스를 붙잡지 않게 정리한다
  }
}

/** 서버 안에서 직접 온 요청인지: 프록시가 붙이는 X-Forwarded-For가 없고, 연결이 루프백(127.0.0.1·::1)일 때만 */
export function isInternal(req: Pick<Request, 'headers' | 'socket'>): boolean {
  if (req.headers['x-forwarded-for'] !== undefined) return false;
  const ip = req.socket.remoteAddress ?? '';
  return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
}
