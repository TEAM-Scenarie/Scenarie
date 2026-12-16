// 오류 수집: 화면(web)이 보낸 오류와 서버가 낸 500 오류를 error_reports 한 테이블에 모은다.
//
// [같은 오류는 한 행]  fingerprint(출처 + 가린 메시지 + 첫 스택 줄, error-scrub.ts)가 같으면 새 행을 만들지 않고
//   count를 올리고 last_at만 바꾼다. 한 번 난 버그가 수천 번 되풀이돼도 행은 하나라 DB가 불어나지 않는다.
//   INSERT ... ON DUPLICATE KEY UPDATE 한 문장이라 서버가 여러 대여도 행이 겹쳐 생기지 않는다 (fingerprint UNIQUE).
// [새 오류만 메일]  그 문장이 새 행을 만들었을 때만(MySQL 영향 행 수 1 = 새 행, 2 = 기존 행 갱신) ERROR_ALERT_EMAIL로
//   한 통 보낸다 (비어 있으면 보내지 않는다). 같은 오류가 다시 나도 메일은 다시 가지 않는다. 운영자는 DB에서 count·last_at을 본다.
// [화면 오류 상한]  /client-errors는 로그인 없이도 받는다. 매번 다른 메시지로 보내면 매번 새 행·새 알림 메일이 생겨
//   메일 할당량이 바닥나고 진짜 알림이 묻힌다. 그래서 화면(web) 오류만 두 가지 상한을 둔다 (서버 오류는 우리 코드라 그대로):
//     - 새 행: 24시간에 WEB_NEW_PER_DAY개까지. 넘으면 새 오류는 버린다 (이미 있는 오류의 count는 계속 오른다)
//     - 알림 메일: 1시간에 새 화면 오류가 WEB_ALERTS_PER_HOUR개를 넘으면 그 시간에는 더 보내지 않는다 (관리자 화면 '오류'에서 본다)
//   세는 기준은 error_reports의 first_at이라 서버가 여러 대여도 같은 값을 본다 ([source, first_at] 인덱스)
// [상황 정보]  화면 오류는 context(JSON)에 브라우저 밖 상황(오류 이름·직전 화면·화면 크기 등)을 함께 받는다.
//   같은 오류가 되풀이되면 마지막에 난 때의 값으로 바꾼다: 운영자가 지금도 나는지·어떤 화면에서 나는지 보는 데 최신 값이 낫다.
//   fingerprint에는 넣지 않는다 (같은 버그가 화면 크기마다 다른 행으로 갈라지지 않게)
// [기록 실패는 삼킨다]  오류를 기록하다 또 오류가 나면(DB 장애) 원래 응답을 망치지 않게 경고 로그만 남긴다.
//
// shortcut: 관리 화면·묶음 해제·알림 규칙이 없다. Sentry로 바꾸려면 recordServer 안에서 Sentry.captureException을
//   부르고(서버), 화면은 /client-errors 대신 Sentry SDK로 보내면 된다. 테이블·API는 그때 지운다.
import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Queue } from 'bullmq';
import { Request } from 'express';
import { AuthUser } from '../../core/common/types/auth-user';
import { Env } from '../../core/config/env.validation';
import { PrismaService } from '../../core/infra/prisma/prisma.service';
import {
  ERROR_ALERT_JOB_OPTIONS,
  ERROR_ALERT_QUEUE,
  ErrorAlertJobData,
} from '../../core/infra/queue/queues';
import { cleanContext, clip, ERROR_LIMITS, fingerprintOf, scrub, stripQuery } from './error-scrub';

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

const WEB_NEW_PER_DAY = 500;
const WEB_ALERTS_PER_HOUR = 10;

/** 기록할 오류 하나 (가리기·자르기 전 원래 값) */
export interface ErrorInput {
  source: 'web' | 'server';
  message: string;
  stack?: string | null;
  url?: string | null;
  userId?: bigint | null;
  userAgent?: string | null;
  release?: string | null;
  /** 화면 오류의 상황 정보 (다듬기 전 원래 값, error-scrub.ts cleanContext) */
  context?: unknown;
}

@Injectable()
export class ErrorReportService {
  private readonly logger = new Logger(ErrorReportService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService<Env, true>,
    @InjectQueue(ERROR_ALERT_QUEUE) private readonly alerts: Queue<ErrorAlertJobData>,
  ) {}

  /**
   * 오류 하나를 기록한다 (같은 오류면 count + 1). 새 오류였는지를 돌려준다.
   * 가리기(scrub)를 자르기보다 먼저 한다: 잘린 이메일·토큰 조각은 모양이 망가져 가려지지 않기 때문이다.
   */
  async record(input: ErrorInput): Promise<boolean> {
    const clean = (v: string | null | undefined, max: number) => (v ? clip(scrub(v), max) : null);
    const message = clean(input.message, ERROR_LIMITS.message) ?? '(메시지 없음)';
    const stack = clean(input.stack, ERROR_LIMITS.stack);
    const url = clean(input.url && stripQuery(input.url), ERROR_LIMITS.url);
    const userAgent = input.userAgent ? clip(input.userAgent, ERROR_LIMITS.userAgent) : null;
    const release = clean(input.release, ERROR_LIMITS.release);
    const ctx = cleanContext(input.context);
    const context = ctx ? JSON.stringify(ctx) : null;
    const fingerprint = fingerprintOf(input.source, message, stack);
    const now = new Date();
    const webSince = (ms: number) =>
      this.prisma.errorReport.count({
        where: { source: 'web', firstAt: { gte: new Date(now.getTime() - ms) } },
      });
    if (input.source === 'web' && (await webSince(DAY_MS)) >= WEB_NEW_PER_DAY) {
      // 상한을 넘었다: 이미 있는 오류면 count만 올리고, 새 오류는 버린다 (파일 상단 [화면 오류 상한])
      await this.prisma.errorReport.updateMany({
        where: { fingerprint },
        data: { count: { increment: 1 }, lastAt: now, ...(ctx ? { context: ctx } : {}) },
      });
      return false;
    }
    // release는 MySQL 예약어라 따옴표(`)로 감싼다. 시각은 앱에서 정해 넣는다 (다른 정리 작업과 같은 기준 시계)
    // 되풀이될 때 context·user_agent·release는 마지막 값으로 바꾼다(파일 상단 [상황 정보]). 새 값이 비면(서버 오류 등) 예전 값을 둔다
    const affected = await this.prisma.$executeRaw`
      INSERT INTO error_reports
        (fingerprint, source, message, stack, url, user_id, user_agent, \`release\`, context, count, first_at, last_at)
      VALUES
        (${fingerprint}, ${input.source}, ${message}, ${stack}, ${url}, ${input.userId ?? null},
         ${userAgent}, ${release}, CAST(${context} AS JSON), 1, ${now}, ${now})
      ON DUPLICATE KEY UPDATE count = count + 1, last_at = ${now},
        context = COALESCE(CAST(${context} AS JSON), context),
        user_agent = COALESCE(${userAgent}, user_agent), \`release\` = COALESCE(${release}, \`release\`)`;
    const isNew = affected === 1;
    const quiet =
      input.source === 'web' && isNew && (await webSince(HOUR_MS)) > WEB_ALERTS_PER_HOUR;
    if (isNew && !quiet) await this.alert({ fingerprint, source: input.source, message, url });
    return isNew;
  }

  /**
   * 서버의 예상 못한 오류(500)를 기록한다. 전역 오류 필터가 응답을 보낸 뒤 부르고 기다리지 않는다 (app.setup.ts).
   * url은 "메서드 경로"로 남긴다 (쿼리는 뺀다). 로그인된 요청이면 누가 겪었는지(userId)도 남긴다.
   */
  recordServer(exception: unknown, req: Request | undefined): void {
    const e = exception instanceof Error ? exception : null;
    const user = (req as (Request & { user?: AuthUser }) | undefined)?.user;
    this.record({
      source: 'server',
      message: e ? `${e.name}: ${e.message}` : String(exception),
      stack: e?.stack ?? null,
      url: req ? `${req.method} ${req.originalUrl ?? req.url}` : null,
      userId: user?.id ?? null,
      userAgent: req?.get('user-agent') ?? null,
    }).catch((err) => this.logger.warn(`서버 오류를 기록하지 못했습니다: ${String(err)}`));
  }

  /** 새 오류 알림 메일을 큐에 넣는다. 주소가 없으면 넣지 않는다. 큐 실패는 경고만 (기록은 이미 됐다) */
  private async alert(data: ErrorAlertJobData): Promise<void> {
    if (!this.config.get('ERROR_ALERT_EMAIL', { infer: true })) return;
    try {
      await this.alerts.add('new-error', data, {
        ...ERROR_ALERT_JOB_OPTIONS,
        jobId: `error-${data.fingerprint}`,
      });
    } catch (e) {
      this.logger.warn(`새 오류 알림을 큐에 넣지 못했습니다 (${data.fingerprint}): ${String(e)}`);
    }
  }
}
