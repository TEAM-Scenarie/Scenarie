// 요금제·결제 안내 보내기: 한 번만 정하고(billing_notices UNIQUE), 앱 안 알림과 메일을 요금제를 가진 계정 주인에게 함께 남긴다.
// 언제·무엇을·한 번만의 규칙과 문구는 billing-notice.rules.ts 상단 주석.
//
// [흐름]
//   1) emit(tx, ...): 안내를 정하는 트랜잭션 안에서 billing_notices에 INSERT IGNORE → 처음일 때만
//      앱 안 알림 행(notification.service.ts notifyAccount) + 알림 대기열 행(notice_outbox)을 같은 커밋으로 쓴다
//   2) 커밋 뒤 대기열 행을 큐에 넣는다 (넣지 못해도 대기열 점검이 1분마다 다시 넣는다, notice-outbox.service.ts)
//   3) 워커(billing-notice.worker.ts)가 deliver: 받는 사람이 정상 계정인지, 끌 수 있는 안내면 설정을 보고 보낸다
//   결제 일(결제됨·실패·만료·해지)은 billing.service.ts가 그 상태를 쓰는 트랜잭션에서 emit을 부르고,
//   날짜 안내(라이선스·정기결제 사전 고지)는 sweep이 10분마다 본다 (billing.sweeper.ts).
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AccountLicense, Prisma } from '../../generated/prisma/client';
import { webUrl } from '../../core/common/utils/web-url';
import { Env } from '../../core/config/env.validation';
import { MailService } from '../../core/infra/mail/mail.service';
import { PrismaService } from '../../core/infra/prisma/prisma.service';
import { NoticeOutboxService } from '../../core/infra/queue/notice-outbox.service';
import { BILLING_NOTICE_QUEUE, BillingNoticeJobData } from '../../core/infra/queue/queues';
import { NotificationService } from '../notifications/notification.service';
import { currentLicense, licenseLive } from '../redeem-codes/license.rules';
import { wantsEmail } from '../users/preferences';
import {
  buildNoticeMail,
  ENDED_NOTICE_MS,
  LICENSE_LOOKAHEAD_MS,
  licenseNotice,
  NoticeKind,
  OPTIONAL_EMAIL_KINDS,
  RENEWAL_NOTICE_MS,
  renewalNotice,
} from './billing-notice.rules';
import { RENEW_LEAD_MS } from './billing.rules';

type Tx = Prisma.TransactionClient;
/** 안내에 담는 값 (앱 안 알림 payload이자 메일 작업 값. 이메일 주소 같은 개인정보는 넣지 않는다) */
export type NoticeData = Omit<BillingNoticeJobData, 'kind' | 'userId'>;

// 점검 한 번에 보는 계정 수 (한 쪽, 남은 것은 다음 쪽·다음 점검에서)
const PAGE = 200;
const MAX_PAGES = 10;

@Injectable()
export class BillingNoticeService {
  private readonly logger = new Logger('BillingNotice');

  constructor(
    private readonly prisma: PrismaService,
    private readonly outbox: NoticeOutboxService,
    private readonly notifications: NotificationService,
    private readonly mail: MailService,
    private readonly config: ConfigService<Env, true>,
  ) {}

  /**
   * 안내 하나 (받는 사람 = 요금제를 가진 계정). 안내를 정하는 트랜잭션 안에서 부른다. 같은 (계정, 종류, ref)가 이미 있으면 아무것도 하지 않고 false.
   * billing_notices INSERT는 계정 행에 외래 키 공유 잠금을 건다: 결제 쪽은 이미 그 행을 FOR UPDATE로 잡고 있어 순서가 바뀌지 않는다.
   */
  async emit(
    tx: Tx,
    userId: bigint,
    kind: NoticeKind,
    ref: string,
    data: NoticeData,
  ): Promise<boolean> {
    const { count } = await tx.billingNotice.createMany({
      data: [{ userId, kind, ref: ref.slice(0, 64) }],
      skipDuplicates: true,
    });
    if (count === 0) return false;
    await this.notifications.notifyAccount(tx, userId, `billing.${kind}`, { kind, ...data });
    const u = await tx.user.findUniqueOrThrow({
      where: { id: userId },
      select: { publicId: true },
    });
    const records = await this.outbox.record(tx, [
      {
        queue: BILLING_NOTICE_QUEUE,
        name: 'billing-notice',
        data: { kind, userId: u.publicId, ...data },
      },
    ]);
    this.prisma.afterCommit(() => this.outbox.relay(records));
    return true;
  }

  /**
   * 점검 한 번 (billing.sweeper.ts가 10분마다): 라이선스 날짜 안내 + 정기결제 사전 고지.
   * @param only 이 계정들만 본다 (e2e 테스트가 다른 파일의 계정을 건드리지 않게. 운영 점검은 넘기지 않는다)
   * @returns 새로 보낸 안내 수
   */
  async sweep(now = new Date(), only?: bigint[]): Promise<number> {
    const scope = only ? { userId: { in: only } } : {};
    let sent = 0;
    // 1) 라이선스: 끝이 [지금 - 3일, 지금 + 7일] 안인 행이 있는 계정. 계정 id 순으로 쪽을 넘긴다 (같은 계정을 두 번 보지 않게)
    let cursor = 0n;
    for (let page = 0; page < MAX_PAGES; page++) {
      // groupBy: 계정마다 한 줄을 DB가 묶는다 (findMany distinct는 받은 뒤에 거르므로 take와 함께 쓰면 한 쪽이 덜 차 다음 쪽을 놓칠 수 있다)
      const heads = await this.prisma.accountLicense.groupBy({
        by: ['userId'],
        where: {
          userId: { gt: cursor, ...(only ? { in: only } : {}) },
          endsAt: {
            gte: new Date(now.getTime() - ENDED_NOTICE_MS),
            lte: new Date(now.getTime() + LICENSE_LOOKAHEAD_MS),
          },
          user: { deletedAt: null },
        },
        orderBy: { userId: 'asc' },
        take: PAGE,
      });
      // 한 쪽의 라이선스 행을 한 번에 읽는다 (계정마다 따로 읽지 않게)
      const all = await this.prisma.accountLicense.findMany({
        where: { userId: { in: heads.map((h) => h.userId) } },
      });
      for (const { userId } of heads) {
        try {
          const rows = all.filter((l) => l.userId === userId);
          if (await this.licenseOne(userId, rows, now)) sent++;
        } catch (e) {
          // 한 계정의 실패가 다른 계정의 안내를 막지 않게 (다음 점검에서 다시 본다)
          this.logger.error(`라이선스 안내 실패 (user ${userId}): ${String(e)}`);
        }
      }
      if (heads.length < PAGE) break;
      cursor = heads[heads.length - 1].userId;
    }
    // 2) 정기결제 사전 고지: ACTIVE, 해지 예약 없음, 기간 끝이 7일 안
    const subs = await this.prisma.subscription.findMany({
      where: {
        ...scope,
        status: 'ACTIVE',
        cancelAtPeriodEnd: false,
        currentPeriodEnd: { gt: now, lte: new Date(now.getTime() + RENEWAL_NOTICE_MS) },
        user: { deletedAt: null },
      },
      take: PAGE * MAX_PAGES,
    });
    for (const s of subs) {
      const n = renewalNotice(s, now);
      if (!n || !s.currentPeriodEnd) continue;
      const end = s.currentPeriodEnd;
      try {
        const done = await this.prisma.$transaction((tx) =>
          this.emit(tx, s.userId, n.kind, n.ref, {
            amountKrw: s.priceKrw,
            // 갱신 결제는 기간 끝 1시간 전에 한다 (billing.rules.ts RENEW_LEAD_MS)
            chargeAt: new Date(end.getTime() - RENEW_LEAD_MS).toISOString(),
            endsAt: end.toISOString(),
            ...(s.cardCompany || s.cardLast4
              ? { card: `${s.cardCompany ?? '카드'} ····${s.cardLast4 ?? ''}` }
              : {}),
          }),
        );
        if (done) sent++;
      } catch (e) {
        this.logger.error(`정기결제 사전 고지 실패 (sub ${s.publicId}): ${String(e)}`);
      }
    }
    return sent;
  }

  /**
   * 안내 메일 한 통 (워커가 부른다). 받는 사람이 정상·인증된 계정일 때만.
   * 끌 수 있는 안내(라이선스 날짜)는 받는 사람 설정(emailPlanReminders)을 본다.
   * 정기결제 사전 고지는 그 사이 해지 예약·해지됐으면 보내지 않는다 ('결제될 거예요'가 거짓이 된다).
   * 메일 발송이 실패하면 예외를 그대로 던져 워커가 다시 시도하게 한다.
   */
  async deliver(job: BillingNoticeJobData): Promise<void> {
    const user = await this.prisma.user.findFirst({
      where: {
        publicId: job.userId,
        status: 'ACTIVE',
        deletedAt: null,
        emailVerifiedAt: { not: null },
      },
    });
    if (!user) return;
    if (
      (OPTIONAL_EMAIL_KINDS as readonly string[]).includes(job.kind) &&
      !wantsEmail(user.preferences, 'emailPlanReminders')
    ) {
      return;
    }
    if (job.kind === 'renewal_upcoming') {
      const sub = await this.prisma.subscription.findUnique({
        where: { userId: user.id },
        select: { status: true, cancelAtPeriodEnd: true },
      });
      if (sub?.status !== 'ACTIVE' || sub.cancelAtPeriodEnd) return;
    }
    const mail = buildNoticeMail({
      ...job,
      // 내 설정 > 요금제와 결제 (FE2 settingsUrl('billing'))
      link: webUrl(this.config.get('APP_WEB_URL', { infer: true }), '/', { settings: 'billing' }),
    });
    if (!mail) return;
    await this.mail.send({ to: user.email, ...mail });
  }

  /** 계정 하나의 라이선스 안내 (보냈으면 true) */
  private async licenseOne(userId: bigint, rows: AccountLicense[], now: Date): Promise<boolean> {
    const cur = currentLicense(rows, now);
    if (!cur) return false;
    // 지금(또는 마지막) 줄: 효과 있으면 가장 늦게 끝나는 효과 있는 행, 아니면 가장 늦게 끝난 행 (currentLicense와 같은 고르기)
    const live = rows.filter((l) => licenseLive(l, now));
    const endOf = (l: AccountLicense) =>
      l.revokedAt && l.revokedAt < l.endsAt ? l.revokedAt : l.endsAt;
    const last = (live.length ? live : rows).reduce((a, l) => (endOf(l) > endOf(a) ? l : a));
    const n = licenseNotice(
      {
        edition: cur.edition,
        source: last.source,
        endsAt: cur.endsAt,
        active: cur.active,
        revoked: !cur.active && !!last.revokedAt,
      },
      now,
    );
    if (!n) return false;
    return this.prisma.$transaction((tx) =>
      this.emit(tx, userId, n.kind, n.ref, {
        edition: cur.edition,
        endsAt: cur.endsAt.toISOString(),
      }),
    );
  }
}
