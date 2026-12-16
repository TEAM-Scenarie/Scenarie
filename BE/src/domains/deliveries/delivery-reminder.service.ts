// 납품 수령 확인 리마인더와 자동 수령 확정. (주기 점검: delivery-reminder-sweeper.ts, 메일 워커: delivery-notice.worker.ts)
// 납품 알림(광고주)과 광고주의 수령 확인·수정 요청 알림(제작자)도 이 서비스가 큐에 넣고 보낸다 (아래 [납품·결정 알림]).
//
// [왜 필요한가?]
//   납품(SENT)한 회차는 광고주가 수령 확인·수정 요청을 할 때까지 계속 열려 있고, 그동안 새 회차도 만들 수 없다
//   (delivery.service.ts OPEN_STATUSES). 광고주가 잊어버리면 납품 흐름이 멈춘다.
//     1) 납품 후 DELIVERY_REMINDER_DAYS(기본 3·7일)에 광고주에게 리마인더 메일
//     2) 납품할 때 정한 기한(auto_accept_at = 납품 + DELIVERY_AUTO_ACCEPT_DAYS, 기본 14일)이 지나면 시스템이 ACCEPTED로 확정
//
// [BullMQ 지연 작업이 아니라 주기 점검인 이유]
//   지연 작업은 Redis에만 있어서, Redis 데이터가 사라지거나 넣기에 실패하면 그 회차는 영영 확정되지 않는다.
//   또 광고주가 응답하면 지연 작업을 찾아 지워야 하고, 정책 값을 바꿔도 이미 넣은 작업에는 반영되지 않는다.
//   주기 점검은 DB(납품 시각·기한·보낸 단계)만 보고 판단하므로 재시작·Redis 초기화에도 빠짐없이 이어진다.
//   메일 발송만 큐로 넘겨 재시도를 맡긴다 (core/infra/queue/queues.ts DELIVERY_NOTICE_QUEUE).
//
// [한 번만, 그리고 그 사이 바뀌었으면 아무것도 하지 않기]  모두 "지금 상태가 X일 때만" 바꾸는 조건부 update
//   리마인더  : status = SENT 이고 reminder_count가 읽은 값 그대로일 때만 다음 단계로 올린다 → 성공한 쪽만 메일을 넣는다.
//              서버가 여러 대이거나 점검이 겹쳐도 같은 단계는 한 번만 보낸다. (알림 대기열 행도 성공한 쪽만 쓴다)
//   자동 확정 : status = SENT 이고 auto_accept_at이 지났을 때만 ACCEPTED로 바꾼다.
//              광고주가 그 사이 수령 확인·수정 요청을 했으면(SENT가 아님) 0건이 바뀌고 아무것도 하지 않는다.
//              광고주의 수령 확인·수정 요청도 status = SENT 조건부라, 동시에 일어나도 한쪽만 성공한다.
//   회차가 바뀌는 경우(다음 회차)는 SENT가 끝난 뒤에만 생기므로 위 조건에 함께 걸린다.
//   메일 워커는 보내기 직전에 회차가 아직 그 상태인지(리마인더면 SENT이고 그 단계가 최신) 다시 확인한다.
//
// [자동 확정 기한을 납품할 때 정하는 이유] (deliveries.auto_accept_at)
//   광고주에게 납품 메일·리마인더로 "언제까지 응답이 없으면 자동 확정"을 미리 알린다. 정책 값을 나중에 바꿔도
//   이미 알린 기한은 바뀌지 않고, 이 기능 이전에 납품한 회차(기한 없음)는 알린 적이 없으므로 자동 확정하지 않는다.
//   DELIVERY_AUTO_ACCEPT_DAYS=0이면 새 회차에 기한을 정하지 않고, 이미 정해진 기한이 지나도 확정하지 않는다 (끄는 스위치).
//
// [활동 기록]  delivery.auto_accepted (광고주에게도 보임). 사람이 한 동작이 아니라는 것을 action 이름과
//   payload.system: true로 구분한다. activity_logs.actor_id는 사용자를 가리켜야 해서 회차를 만든 제작자를 넣는다
//   (생성 완료 draft_version.ready처럼 관련된 사람을 actor로 둔다).
//   리마인더 발송은 활동 기록에 남기지 않는다 (메일 안내일 뿐 회차 상태가 바뀌지 않는다).
//
// [결정할 광고주가 남지 않은 회차]  광고주가 모두 제외·탈퇴했고 자동 확정이 꺼져 있으면(기한 없음) 이 점검으로는 끝나지 않는다.
//   그런 회차는 MANAGER가 닫는다 (delivery.service.ts close). "응답할 수 있는 광고주"의 기준은 알림 받는 사람과 같다 (eligibleClientWhere).
//
// [보관된 프로젝트]  광고주의 수령 확인이 보관 중에도 되므로(access.service.ts) 리마인더·자동 확정도 그대로 한다.
//   삭제된 프로젝트·워크스페이스의 회차는 건드리지 않는다.
//
// [납품·결정 알림]  delivery.service.ts의 send(납품)·decide(광고주의 수령 확인·수정 요청)
//   요청 안에서 커밋 뒤에 받는 사람마다 메일을 바로 보내면
//     1) 메일 서버가 느리거나 응답하지 않으면 API 응답이 받는 사람 수만큼 늦어지고, 그 사이 프록시가 끊어 다시 보낸
//        요청은 이미 SENT가 된 회차를 보고 409("이미 납품한 회차입니다")로 실패한다
//     2) 메일 서버가 잠깐 안 되면 그 메일은 다시 보내지 않는다. 납품 알림은 자동 확정 기한을 처음 알리는 메일이라 중요하다
//     3) 메일 문구를 트랜잭션 전에 읽은 회차로 만들면, 그 사이 커밋된 제목 수정이 메일에만 빠질 수 있다
//     4) 받는 사람 기준이 리마인더(정상 계정·탈퇴하지 않음·이메일 인증)와 따로 놀 수 있다
//   그래서 리마인더와 같은 방식으로 보낸다: 상태를 바꾸는 트랜잭션 안에서 받는 사람마다 알림 대기열에 쓰고(sentNoticeJobs·
//   decisionNoticeJobs → record), 커밋된 뒤 큐에 넣는다(relay). 워커가 보내기 직전에 받는 사람 자격(deliver)과
//   회차 상태를 다시 확인한 뒤 그때의 회차 행으로 문구를 만든다.
//
// [알림 대기열(outbox)을 거치는 이유]  (core/infra/queue/notice-outbox.service.ts 상단 주석)
//   트랜잭션 안에서, 커밋 전에 (회차·종류·사람)으로 고정한 작업 ID로 큐에 넣고 지연시키면, 큐에 넣은 뒤 커밋이
//   실패한 시도의 작업이 남아, 곧바로 다시 시도한 요청의 작업과 합쳐지고(같은 작업 ID) 그 요청이 커밋되기 전에 실행돼
//   "아직 납품되지 않음"을 보고 끝나 버린다. 뒤이어 커밋된 납품에는 보낼 작업이 없어 알림이 빠진다 (결정·리마인더·자동 확정도 같다).
//   그래서 알림을 보낸다는 사실(대기열 행)을 상태 변경과 같은 커밋으로 남기고, 커밋된 뒤에만 큐에 넣는다. 롤백된 시도는 아무것도
//   남기지 않고, 작업 ID가 행마다 달라 다른 시도와 합쳐지지 않는다. 큐에 넣지 못해도(Redis 장애) 행이 남아 점검이 다시 넣는다.
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '../../generated/prisma/client';
import { webUrl } from '../../core/common/utils/web-url';
import { Env } from '../../core/config/env.validation';
import { MailService } from '../../core/infra/mail/mail.service';
import { PrismaService } from '../../core/infra/prisma/prisma.service';
import { NoticeOutboxService, OutboxRecord } from '../../core/infra/queue/notice-outbox.service';
import { DELIVERY_NOTICE_QUEUE, DeliveryNoticeJobData } from '../../core/infra/queue/queues';
import { ActivityLogService } from '../activities/activity-log.service';
import { AccessService } from '../workspaces/access.service';
import {
  buildAutoAcceptedMail,
  buildDecisionMail,
  buildReminderMail,
  buildSentMail,
  DAY_MS,
  reachedReminderStage,
} from './delivery-reminder';
import { wantsEmail } from '../users/preferences';

// 한 번에 확인할 회차 수 (나머지는 다음 점검에서)
const SWEEP_BATCH = 100;

const CANDIDATE_SELECT = {
  id: true,
  publicId: true,
  round: true,
  sentAt: true,
  autoAcceptAt: true,
  reminderCount: true,
  createdById: true,
  sentById: true,
  projectId: true,
  project: { select: { id: true, workspaceId: true } },
} satisfies Prisma.DeliverySelect;

type Candidate = Prisma.DeliveryGetPayload<{ select: typeof CANDIDATE_SELECT }>;

/** 제작자 팀의 알림 받는 사람을 고르는 데 필요한 회차 값 (teamRecipientIds) */
export interface TeamRecipientSource {
  publicId: string;
  projectId: bigint;
  createdById: bigint; // 회차를 만든 사람
  sentById: bigint | null; // 납품한 사람 (납품 전이면 null)
  project: { id: bigint; workspaceId: bigint };
}

/** 점검 1회의 결과 (로그·테스트용) */
export interface SweepResult {
  reminded: number; // 리마인더 단계를 올린 회차 수
  autoAccepted: number; // 자동 확정한 회차 수
}

// 작업 종류별 BullMQ 작업 이름 (Redis·로그에서 구분하기 위한 이름. 처리는 data.kind로 한다)
const JOB_NAMES: Record<DeliveryNoticeJobData['kind'], string> = {
  SENT: 'delivery-sent',
  DECIDED: 'delivery-decided',
  REMINDER: 'delivery-reminder',
  AUTO_ACCEPTED: 'delivery-auto-accepted',
};

// 살아 있는 프로젝트·워크스페이스의 회차만
const LIVE_DELIVERY = {
  project: { deletedAt: null, workspace: { deletedAt: null } },
} satisfies Prisma.DeliveryWhereInput;

/**
 * 이 프로젝트의 납품 회차에 응답(수령 확인·수정 요청)할 수 있는 광고주 = 정상 계정(ACTIVE)이고 탈퇴하지 않았고
 * 이메일 인증을 마쳤으며, 지금도 이 프로젝트의 광고주(CLIENT)인 사용자.
 *
 * [한 곳에 두는 이유]
 *   납품 알림·리마인더·자동 확정 안내를 받을 광고주(clientIds)와, "결정할 광고주가 남지 않은 회차"를 제작자 팀이 닫을 수 있는지
 *   (delivery.service.ts close)가 같은 기준이어야 한다. 두 기준이 어긋나면
 *     - 알림은 가는(응답할 수 있는) 광고주가 있는데 팀이 회차를 닫아 광고주의 결정을 건너뛰거나,
 *     - 아무에게도 알림이 가지 않는(응답할 사람이 없는) 회차를 팀도 닫지 못해 다음 회차·프로젝트 종료가 계속 막힌다.
 * [로그인 조건과 같은 이유]
 *   광고주의 결정 API는 로그인한 CLIENT만 부를 수 있다. 정지(SUSPENDED)·탈퇴한 계정은 로그인 확인(jwt-auth.guard.ts)을
 *   통과하지 못한다. 이메일 인증을 마치지 않은 계정은 이메일 로그인을 할 수 없고 광고주 초대도 수락할 수 없어서
 *   (invitation.service.ts) 실제로 광고주로 남아 응답할 수 있는 사람은 이 조건에 모두 들어간다.
 */
export const eligibleClientWhere = (projectId: bigint): Prisma.UserWhereInput => ({
  status: 'ACTIVE',
  deletedAt: null,
  emailVerifiedAt: { not: null },
  projectMembers: { some: { projectId, role: 'CLIENT' } },
});

@Injectable()
export class DeliveryReminderService {
  private readonly logger = new Logger(DeliveryReminderService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly activity: ActivityLogService,
    private readonly access: AccessService,
    private readonly mail: MailService,
    private readonly config: ConfigService<Env, true>,
    private readonly outbox: NoticeOutboxService, // 알림 대기열 (record → 커밋 → relay)
  ) {}

  /** 자동 수령 확정이 켜져 있는지 (DELIVERY_AUTO_ACCEPT_DAYS > 0) */
  get autoAcceptEnabled(): boolean {
    return this.config.get('DELIVERY_AUTO_ACCEPT_DAYS', { infer: true }) > 0;
  }

  /**
   * 점검 1회: 기한이 지난 회차는 자동 확정, 리마인더 날짜가 된 회차는 리마인더.
   * @param now 기준 시각 (기본: 지금. 테스트에서 미래 시각을 넣어 확인한다)
   */
  async sweep(now: Date = new Date()): Promise<SweepResult> {
    const days = this.config.get('DELIVERY_REMINDER_DAYS', { infer: true });
    // 할 일이 있는 회차만 정확히 고른다. (할 일 없는 회차가 한 번에 확인할 수를 채워 다른 회차가 밀리지 않게)
    const due: Prisma.DeliveryWhereInput[] = days.map((d, i) => ({
      reminderCount: { lt: i + 1 },
      sentAt: { lte: new Date(now.getTime() - d * DAY_MS) },
    }));
    const autoAcceptEnabled = this.autoAcceptEnabled;
    if (autoAcceptEnabled) due.push({ autoAcceptAt: { lte: now } });
    if (due.length === 0) return { reminded: 0, autoAccepted: 0 };

    const candidates = await this.prisma.delivery.findMany({
      where: { status: 'SENT', OR: due, ...LIVE_DELIVERY },
      select: CANDIDATE_SELECT,
      orderBy: { sentAt: 'asc' },
      take: SWEEP_BATCH,
    });
    const result: SweepResult = { reminded: 0, autoAccepted: 0 };
    for (const c of candidates) {
      try {
        if (autoAcceptEnabled && c.autoAcceptAt && c.autoAcceptAt <= now) {
          // 기한이 지났으면 리마인더 대신 확정만 한다
          if (await this.autoAccept(c, now)) result.autoAccepted++;
          continue;
        }
        const stage = c.sentAt ? reachedReminderStage(c.sentAt, now, days) : 0;
        if (stage > c.reminderCount && (await this.remind(c, stage))) result.reminded++;
      } catch (e) {
        // 한 회차의 실패가 나머지 회차의 처리를 막지 않게 한다 (다음 점검에서 다시 시도된다)
        this.logger.error(`납품 회차 ${c.publicId} 점검 실패: ${String(e)}`);
      }
    }
    if (result.autoAccepted > 0) {
      this.logger.log(`응답이 없는 납품 회차 ${result.autoAccepted}건을 자동으로 수령 확정했어요.`);
    }
    return result;
  }

  /**
   * 알림 메일 한 통 보내기. 워커(delivery-notice.worker.ts)가 호출한다.
   * 그 사이 상태가 바뀌었거나(리마인더인데 이미 응답함, 더 늦은 단계가 나감), 받는 사람이 더 이상 그 프로젝트의
   * 광고주가 아니거나(제작자 팀이라면 워크스페이스를 나갔거나 담당자에서 해제돼 이 프로젝트를 다룰 수 없거나),
   * 계정이 정상이 아니면 보내지 않는다.
   * 메일 발송에 실패하면 예외를 그대로 던져 워커가 다시 시도하게 한다.
   */
  async deliver(job: DeliveryNoticeJobData): Promise<void> {
    const delivery = await this.prisma.delivery.findFirst({
      where: { publicId: job.deliveryId, ...LIVE_DELIVERY },
      include: { project: true },
    });
    if (!delivery?.sentAt) return;
    const user = await this.prisma.user.findFirst({
      where: {
        publicId: job.userId,
        status: 'ACTIVE',
        deletedAt: null,
        emailVerifiedAt: { not: null },
      },
    });
    if (!user) return;
    // 받는 사람이 설정에서 끈 메일은 보내지 않는다 (users/preferences.ts). 납품 도착(SENT)과 자동 수령 확정 안내는
    // 수령 기한이 걸린 안내라 끌 수 없다. 리마인더를 건너뛰어도 회차 단계(reminderCount)는 넣을 때 이미 올라가 있어 다음 단계가 밀리지 않는다
    if (job.kind === 'DECIDED' && !wantsEmail(user.preferences, 'emailDeliveryDecisions')) return;
    if (job.kind === 'REMINDER' && !wantsEmail(user.preferences, 'emailDeliveryReminders')) return;

    // 광고주에게 가는 알림: 납품·리마인더 / 제작자 팀에게 가는 알림: 광고주의 결정 / 자동 확정 안내는 작업에 적힌 쪽
    const audience =
      job.kind === 'SENT' || job.kind === 'REMINDER'
        ? 'CLIENT'
        : job.kind === 'DECIDED'
          ? 'TEAM'
          : job.audience;
    if (audience === 'CLIENT') {
      const client = await this.prisma.projectMember.findFirst({
        where: { projectId: delivery.projectId, userId: user.id, role: 'CLIENT' },
      });
      if (!client) return;
    } else {
      // 지금도 이 프로젝트를 다룰 수 있을 때만 보낸다 (MANAGER 이상 또는 담당자, access.service.ts canEditProject).
      // 받는 사람은 작업을 넣을 때 정했다 (teamRecipientIds: 회차를 만든 사람·납품한 사람·담당자, 없으면 OWNER·MANAGER).
      // 그 뒤 워크스페이스를 나갔거나 담당자에서 해제됐으면 이 프로젝트를 볼 수 없으므로 내용이 담긴 안내를 보내지 않는다
      // (광고주의 수령 확인·수정 요청 알림 DECIDED와 자동 확정 안내가 같은 기준을 쓴다)
      if (!(await this.access.canEditProject(user.id, delivery.project))) return;
    }

    const ctx = {
      projectTitle: delivery.project.title,
      deliveryTitle: delivery.title,
      round: delivery.round,
      sentAt: delivery.sentAt,
      autoAcceptAt: this.autoAcceptEnabled ? delivery.autoAcceptAt : null,
      link: webUrl(
        this.config.get('APP_WEB_URL', { infer: true }),
        `/projects/${delivery.project.publicId}`,
        { delivery: delivery.publicId },
      ),
    };
    let mail: { subject: string; text: string };
    if (job.kind === 'SENT') {
      // 작업은 납품이 커밋된 뒤에만 들어온다(알림 대기열). 위의 sentAt 확인은 그 전부터 있던 방어선으로 남겨 둔다.
      // 그 사이 다른 광고주가 먼저 응답했어도 보낸다: 납품됐다는 안내는 광고주마다 받아야 한다.
      // 다만 자동 확정 기한은 아직 확인을 기다릴 때만 적는다 (이미 응답한 회차에는 의미가 없다)
      mail = buildSentMail({
        ...ctx,
        autoAcceptAt: delivery.status === 'SENT' ? ctx.autoAcceptAt : null,
      });
    } else if (job.kind === 'DECIDED') {
      // 광고주가 결정한 회차만 (자동 확정은 AUTO_ACCEPTED 안내가 따로 간다). 수령 확인인지 수정 요청인지와 광고주가 쓴 내용은
      // 작업에 담지 않고 회차 행에서 읽는다: 회차의 결정은 한 번뿐이라(SENT일 때만 바뀐다) 행의 값이 곧 그 결정이다.
      // (보낼 때의 행으로 만들므로, 대기열 전에 큐에 들어가 결정과 어긋난 작업이 남아 있더라도 커밋된 결정으로 보낸다)
      if (delivery.status !== 'ACCEPTED' && delivery.status !== 'REVISION_REQUESTED') return;
      // 광고주가 아닌 쪽이 끝낸 회차(자동 확정, 결정할 광고주가 없어 제작자 팀이 닫음)에는 결정 알림을 보내지 않는다.
      // 광고주의 결정은 늘 decidedBy를 남기므로(delivery.service.ts decide) decidedBy가 비어 있으면 광고주가 결정한 것이 아니다.
      // 예) 대기열 전에 큐에 들어간 결정 작업이 남아 있는데 그 회차를 팀이 닫았으면 "광고주가 수령 확인함" 메일을 보낼 수 있다
      if (delivery.autoAccepted || delivery.decidedById === null) return;
      mail = buildDecisionMail(ctx, delivery.status, delivery.decisionNote);
    } else if (job.kind === 'REMINDER') {
      // 이미 응답했거나(SENT가 아님) 이 작업보다 늦은 단계가 나갔으면 보내지 않는다
      if (delivery.status !== 'SENT' || delivery.reminderCount !== job.stage) return;
      mail = buildReminderMail(ctx);
    } else {
      if (delivery.status !== 'ACCEPTED' || !delivery.autoAccepted) return;
      mail = buildAutoAcceptedMail(ctx, job.audience);
    }
    await this.mail.send({ to: user.email, ...mail });
  }

  /**
   * 납품 알림 (광고주마다 하나). delivery.service.ts send가 트랜잭션 전에 만들고, 트랜잭션 안에서 record로 대기열에 쓴다.
   * 받는 사람 기준은 리마인더와 같다 (clientIds: 정상 계정·탈퇴하지 않음·이메일 인증). 워커가 보내기 직전에 다시 확인한다.
   */
  async sentNoticeJobs(d: {
    publicId: string;
    projectId: bigint;
  }): Promise<DeliveryNoticeJobData[]> {
    const clients = await this.clientIds(d.projectId);
    return clients.map((userId) => ({ kind: 'SENT' as const, deliveryId: d.publicId, userId }));
  }

  /**
   * 광고주의 수령 확인·수정 요청 알림 (제작자 팀의 받는 사람마다 하나, teamRecipientIds). delivery.service.ts decide가 트랜잭션 전에 만든다.
   * 지금 이 프로젝트를 다룰 수 있는지·계정 상태·이메일 인증은 워커가 보내기 직전에 다시 확인한다 (deliver의 TEAM 쪽,
   * 자동 확정 안내와 같은 기준). 작업에 결정 종류를 넣지 않는 이유는 deliver의 DECIDED 주석.
   */
  async decisionNoticeJobs(d: TeamRecipientSource): Promise<DeliveryNoticeJobData[]> {
    const recipients = await this.teamRecipientIds(d);
    return recipients.map((userId) => ({
      kind: 'DECIDED' as const,
      deliveryId: d.publicId,
      userId,
    }));
  }

  /**
   * 광고주의 결정·자동 확정을 알릴 제작자 팀의 받는 사람 (users.public_id, 중복 없음).
   *
   * [누구에게 보내나]
   *   1) 회차를 만든 사람, 납품한 사람, 지금 이 프로젝트의 담당자 중 지금도 이 프로젝트를 다룰 수 있는 사람
   *      (MANAGER 이상 또는 담당자, access.service.ts canEditProject) — 이 회차를 직접 맡은 사람들
   *   2) 1)이 한 명도 없으면 워크스페이스의 OWNER·MANAGER — 책임질 사람이 반드시 한 명은 받게
   *   모두 정상 계정(ACTIVE)·탈퇴하지 않음·이메일 인증을 마친 사람만 (광고주 알림과 같은 기준, eligibleClientWhere)
   *
   * [회차를 만든 사람에게만 보내지 않는 이유]
   *   만든 사람이 담당자에서 해제됐거나 워크스페이스를 나갔으면 아무도 광고주의 수정 요청을 알지 못해, 다음 회차가 늦어진다.
   *   만든 사람과 납품한 사람이 다를 수도 있다 (한 사람이 준비하고 다른 사람이 납품).
   * [워크스페이스 전원에게 보내지 않는 이유]
   *   OWNER·MANAGER는 프로젝트가 많아질수록 모든 회차의 결정 메일을 받게 된다. 맡은 사람이 있으면 그 사람들에게만 보내고,
   *   아무도 없을 때만 책임자에게 넓힌다.
   * 워커가 보내기 직전에 canEditProject를 다시 확인하므로, 그 사이 권한을 잃은 사람에게는 가지 않는다 (deliver).
   */
  async teamRecipientIds(d: TeamRecipientSource): Promise<string[]> {
    const eligible = { status: 'ACTIVE', deletedAt: null, emailVerifiedAt: { not: null } } as const;
    const assignees = await this.prisma.projectMember.findMany({
      where: { projectId: d.projectId, role: 'ASSIGNEE' },
      select: { userId: true },
    });
    const candidates = [
      ...new Set([d.createdById, d.sentById, ...assignees.map((a) => a.userId)]),
    ].filter((id): id is bigint => id !== null);
    const users = await this.prisma.user.findMany({
      where: { id: { in: candidates }, ...eligible },
      select: { id: true, publicId: true },
    });
    // 사람마다 확인하는 쿼리를 차례로 기다리지 않고 함께 보낸다 (후보는 만든 사람·납품한 사람·담당자뿐이라 몇 명이다)
    const editable = await Promise.all(
      users.map((u) => this.access.canEditProject(u.id, d.project)),
    );
    const responsible = users.filter((_, i) => editable[i]).map((u) => u.publicId);
    if (responsible.length > 0) return responsible;

    // 맡은 사람이 아무도 남지 않았다 → 워크스페이스 책임자 (OWNER·MANAGER)
    const managers = await this.prisma.user.findMany({
      where: {
        ...eligible,
        workspaceMembers: {
          some: { workspaceId: d.project.workspaceId, role: { in: ['OWNER', 'MANAGER'] } },
        },
      },
      select: { publicId: true },
    });
    return managers.map((u) => u.publicId);
  }

  /**
   * 알림을 대기열(notice_outbox)에 쓴다. 상태를 바꾸는 트랜잭션(납품·광고주의 결정·리마인더 단계·자동 확정) 안에서,
   * 그 상태 변경 뒤에 부른다. 돌려받은 값은 트랜잭션이 커밋된 뒤 relay에 넘긴다.
   *
   * [트랜잭션 안에서 쓰는 이유]
   *   상태 기록과 "알림을 보낸다"는 기록이 같은 커밋으로 남는다. 커밋되면 둘 다 있고(점검이 큐에 넣을 때까지 남는다),
   *   롤백되면 둘 다 없다. 그래서 상태만 바뀌고 알림이 영영 빠지는 일도, 롤백된 시도의 알림이 나가는 일도 없다.
   * [큐에는 커밋된 뒤에 넣는 이유]  (core/infra/queue/notice-outbox.service.ts 상단 [트랜잭션 안에서 바로 큐에 넣으면 생기는 문제])
   *   커밋 전에 넣으면 커밋이 실패한 시도의 작업이 남아, 다시 시도한 요청의 작업과 합쳐진 뒤 그 요청이 커밋되기 전에 실행돼
   *   알림이 빠질 수 있었다. 커밋된 뒤에 넣으면 워커는 늘 커밋된 상태를 보므로 지연시킬 필요도 없다.
   * [같은 메일이 두 번 나가지 않는 이유]
   *   어느 알림을 보낼지는 조건부 update가 정하고(한 번만 성공), 그 트랜잭션만 이 행을 쓴다. 작업 ID는 행마다 정해져,
   *   점검이 같은 행을 다시 넣어도 BullMQ가 합치고, 이미 끝난(지워진) 행의 작업은 워커가 아무것도 하지 않는다.
   */
  async record(
    tx: Prisma.TransactionClient,
    notices: DeliveryNoticeJobData[],
  ): Promise<OutboxRecord[]> {
    return this.outbox.record(
      tx,
      notices.map((data) => ({ queue: DELIVERY_NOTICE_QUEUE, name: JOB_NAMES[data.kind], data })),
    );
  }

  /**
   * 커밋된 알림을 큐에 넣는다 (record가 돌려준 값). 실패해도(Redis 장애) 오류를 던지지 않는다:
   * 상태 변경은 이미 커밋됐고, 대기열 행이 남아 있어 점검(notice-outbox.sweeper.ts)이 Redis가 돌아온 뒤 넣는다.
   */
  async relay(records: OutboxRecord[]): Promise<void> {
    await this.outbox.relay(records);
  }

  // ---------- 내부 함수 ----------

  /**
   * 리마인더 단계를 올리고, 이번에 올린 쪽만 광고주마다 메일 알림을 남긴다.
   * 알림은 단계를 올리는 트랜잭션 안에서 대기열에 쓰고, 커밋된 뒤 큐에 넣는다 (이유는 record 주석)
   */
  private async remind(c: Candidate, stage: number): Promise<boolean> {
    const clients = await this.clientIds(c.projectId);
    const queued = await this.prisma.$transaction(async (tx) => {
      const { count } = await tx.delivery.updateMany({
        where: { id: c.id, status: 'SENT', reminderCount: c.reminderCount },
        data: { reminderCount: stage },
      });
      if (count === 0) return null; // 그 사이 광고주가 응답했거나 다른 점검이 먼저 보냈다
      return this.record(
        tx,
        clients.map((userId) => ({
          kind: 'REMINDER' as const,
          deliveryId: c.publicId,
          userId,
          stage,
        })),
      );
    });
    if (!queued) return false;
    await this.relay(queued);
    return true;
  }

  /**
   * 자동 수령 확정 (SENT → ACCEPTED) + 활동 기록 + 광고주·제작자 팀(teamRecipientIds)에게 안내 메일.
   * 알림은 확정하는 트랜잭션 안에서 대기열에 쓰고, 커밋된 뒤 큐에 넣는다 (이유는 record 주석)
   */
  private async autoAccept(c: Candidate, now: Date): Promise<boolean> {
    // 받는 사람은 트랜잭션 전에 고른다 (잠금을 쥔 동안 하는 일을 줄이기 위해. 워커가 보내기 직전에 자격을 다시 확인한다)
    // 제작자 팀 쪽은 광고주의 결정 알림과 같은 사람들이다 (teamRecipientIds: 만든 사람·납품한 사람·담당자, 없으면 OWNER·MANAGER)
    const [clients, team] = await Promise.all([
      this.clientIds(c.projectId),
      this.teamRecipientIds(c),
    ]);
    const recipients: { userId: string; audience: 'CLIENT' | 'TEAM' }[] = [
      ...clients.map((userId) => ({ userId, audience: 'CLIENT' as const })),
      ...team.map((userId) => ({ userId, audience: 'TEAM' as const })),
    ];
    const queued = await this.prisma.$transaction(async (tx) => {
      const { count } = await tx.delivery.updateMany({
        where: { id: c.id, status: 'SENT', autoAcceptAt: { lte: now } },
        // decidedBy는 비워 둔다 (광고주가 결정하지 않았다). 응답의 autoAccepted로 구분한다
        data: {
          status: 'ACCEPTED',
          autoAccepted: true,
          decidedAt: now,
          decidedById: null,
          decisionNote: null,
        },
      });
      if (count === 0) return null;
      await this.activity.record(tx, {
        workspaceId: c.project.workspaceId,
        projectId: c.projectId,
        actorId: c.createdById,
        action: 'delivery.auto_accepted',
        targetType: 'delivery',
        targetId: c.id,
        payload: {
          deliveryId: c.publicId,
          round: c.round,
          autoAcceptAt: c.autoAcceptAt?.toISOString() ?? null,
          system: true,
        },
      });
      return this.record(
        tx,
        recipients.map(({ userId, audience }) => ({
          kind: 'AUTO_ACCEPTED' as const,
          deliveryId: c.publicId,
          userId,
          audience,
        })),
      );
    });
    if (!queued) return false;
    await this.relay(queued);
    return true;
  }

  /** 메일을 받을 광고주 (이 프로젝트의 CLIENT 중 정상 계정이고 이메일 인증을 마친 사람, eligibleClientWhere) */
  private async clientIds(projectId: bigint): Promise<string[]> {
    const users = await this.prisma.user.findMany({
      where: eligibleClientWhere(projectId),
      select: { publicId: true },
    });
    return users.map((u) => u.publicId);
  }
}
