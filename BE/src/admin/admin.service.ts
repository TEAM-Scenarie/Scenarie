// 로컬 관리자 API의 조회·운영 동작. (src/admin, 관리자 서버에만 등록된다)
//
// [로직을 어디에 두나]
//   이미 도메인 서비스에 있는 운영자 동작(주문 견적·입금·취소·환불, 사용량 단가, 세션 폐기)은 그 함수를 그대로 부른다.
//   운영자 CLI(src/cli/admin.ts)와 같은 검증·메일·잠금 순서를 거치게 하려고서다 (같은 일을 두 벌로 만들면 한쪽만 고쳐지기 쉽다).
//   여기 새로 두는 것은 관리자 화면에만 필요한 목록·집계 조회와, 도메인에 아직 없던 계정 정지·해제뿐이다.
//
// [감사 기록]  관리자 쓰기는 감사 기록 표(admin_audit_logs)와 서버 로그('Admin') 한 줄로 남긴다 (admin.controller.ts의 audit, admin-audit.service.ts).
//
// [응답의 id]  내부 숫자 id(BigInt)는 내보내지 않고 public_id(26자 ULID)를 id로 쓴다. 공개 API와 같은 규칙이라
//   운영자가 고객 문의의 id를 그대로 붙여 찾을 수 있다. 오류 보고(error_reports)만 public_id가 없어 숫자 id를 문자열로 준다.
import { iconDataUrl } from '../domains/workspaces/workspace-icon';
import { openPii, piiIndex } from '../core/common/utils/pii';
import { NotificationService } from '../domains/notifications/notification.service';
import { SystemSettingsService } from '../domains/system-settings/system-settings.service';
import { applyCredit, creditSummary } from '../domains/credits/credit.ledger';
import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Env } from '../core/config/env.validation';
import { SessionService } from '../domains/users/session.service';
import { AdminRole, Prisma, UserStatus } from '../generated/prisma/client';
import { canDo } from './admin-policy';
import { Paginated } from '../core/common/response.interceptor';
import { escapeLike } from '../core/common/utils/like-pattern';
import { currentKstMonth, kstMonthRange } from '../core/common/utils/month';
import { AppException } from '../core/errors';
import { Db, PrismaService } from '../core/infra/prisma/prisma.service';
import { AuthService } from '../domains/auth/auth.service';
import { BillingService } from '../domains/billing/billing.service';
import { SESSION_TX_OPTIONS, TokenService } from '../domains/auth/token.service';
import { RedeemCodeService } from '../domains/redeem-codes/redeem-code.service';
import { OperatorUsagePlan, UsageService } from '../domains/usage/usage.service';
import { planSourceLabel } from '../domains/plans/plan.rules';
import { maskEmail } from '../core/common/utils/mask-email';
import { AdminAuditService, AuditWho } from './admin-audit.service';
import {
  AdminListShareLinksQuery,
  AdminListUsersQuery,
  AdminListWorkspacesQuery,
  AdminPageQuery,
  AdminUsagePlanDto,
  AdminCreditDto,
  AdminUserStatus,
} from './admin.schema';

const DAY_MS = 24 * 60 * 60 * 1000;
const KST_OFFSET_MS = 9 * 60 * 60 * 1000; // 한국 시간 = UTC+9 (서머타임 없음). 감사 기록의 "오늘"은 한국 날짜
const iso = (d: Date | null | undefined) => d?.toISOString() ?? null;
const skipTake = (q: AdminPageQuery) => ({ skip: (q.page - 1) * q.size, take: q.size });
const toStatus = (s: UserStatus) => s.toLowerCase() as AdminUserStatus;

// "진행 중인 프로젝트": 휴지통·보관함에 있지 않고 끝나지(CLOSED) 않은 것
const ACTIVE_PROJECT = {
  deletedAt: null,
  archivedAt: null,
  status: { not: 'CLOSED' },
} satisfies Prisma.ProjectWhereInput;

const USER_LIST_SELECT = {
  id: true,
  publicId: true,
  uid: true,
  email: true,
  name: true,
  nickname: true,
  status: true,
  createdAt: true,
  emailVerifiedAt: true,
  lastLoginAt: true,
  avatar: true, // 프로필 사진: 전역 omit이라 select로 직접 고른다 (iconDataUrl이 빠짐을 잡는다)
  _count: { select: { workspaceMembers: { where: { workspace: { deletedAt: null } } } } },
} satisfies Prisma.UserSelect;

const WORKSPACE_LIST_SELECT = {
  id: true,
  publicId: true,
  name: true,
  createdAt: true,
  deletedAt: true,
  // OWNER는 보통 한 명이다. 여러 명이면 가장 먼저 OWNER가 된 사람을 대표로 보여 준다
  members: {
    where: { role: 'OWNER' },
    orderBy: { createdAt: 'asc' },
    take: 1,
    select: { user: { select: { publicId: true, email: true, name: true } } },
  },
  _count: {
    select: {
      members: true,
      projects: { where: { deletedAt: null } },
    },
  },
} satisfies Prisma.WorkspaceSelect;

type UserRow = Prisma.UserGetPayload<{ select: typeof USER_LIST_SELECT }>;
type WorkspaceRow = Prisma.WorkspaceGetPayload<{ select: typeof WORKSPACE_LIST_SELECT }>;

@Injectable()
export class AdminService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tokens: TokenService,
    private readonly auth: AuthService,
    private readonly usage: UsageService,
    private readonly codes: RedeemCodeService,
    private readonly billing: BillingService,
    private readonly audit: AdminAuditService,
    private readonly sessionsSvc: SessionService,
    private readonly config: ConfigService<Env, true>,
    private readonly settings: SystemSettingsService,
    private readonly notifications: NotificationService,
  ) {}

  // ---------- 개요 ----------

  async overview(role: AdminRole = 'OWNER', now = new Date()) {
    const weekAgo = new Date(now.getTime() - 7 * DAY_MS);
    // 이번 달은 한국 시간 기준 (사용량 정산·고객 화면의 "이번 달"과 같은 경계)
    const { start, end } = kstMonthRange(currentKstMonth(now));
    const p = this.prisma;
    const codesActive = p.redeemCode.fields.maxUses;
    const [
      usersTotal,
      usersNew7d,
      usersSuspended,
      wsTotal,
      wsDeleted,
      projTotal,
      projActive,
      images,
      codes,
      redemptions7d,
      errors24h,
      licenses,
    ] = await Promise.all([
      p.user.count({ where: { status: { not: 'WITHDRAWN' } } }),
      p.user.count({ where: { status: { not: 'WITHDRAWN' }, createdAt: { gte: weekAgo } } }),
      p.user.count({ where: { status: 'SUSPENDED' } }),
      p.workspace.count({ where: { deletedAt: null } }),
      p.workspace.count({ where: { deletedAt: { not: null } } }),
      p.project.count({ where: { deletedAt: null } }),
      p.project.count({ where: ACTIVE_PROJECT }),
      // 이번 달 확정(청구 대상)된 AI 시안 이미지 장수 = 사용량 원장 CONFIRM 합계
      p.usageEntry.aggregate({
        where: { type: 'CONFIRM', createdAt: { gte: start, lt: end } },
        _sum: { quantity: true, costKrw: true, amountKrw: true, creditKrw: true },
      }),
      // 지금 등록할 수 있는 코드 (redeem-code.service.ts의 active 조건과 같다)
      p.redeemCode.count({
        where: {
          disabledAt: null,
          AND: [
            { OR: [{ maxUses: null }, { usedCount: { lt: codesActive } }] },
            { OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] },
          ],
        },
      }),
      p.codeRedemption.count({ where: { createdAt: { gte: weekAgo } } }),
      // 오류 보고는 같은 오류를 한 행에 묶어 count를 올리므로, "최근 24시간에 난 서로 다른 오류 수"다
      p.errorReport.count({ where: { lastAt: { gte: new Date(now.getTime() - DAY_MS) } } }),
      // 지금 효과 있는 라이선스가 있는 계정 수 (판별). 같은 판 연장은 행이 겹치므로 행이 아니라 계정을 센다
      p.accountLicense.groupBy({
        by: ['edition', 'userId'],
        where: {
          revokedAt: null,
          startsAt: { lte: now },
          endsAt: { gt: now },
          user: { deletedAt: null },
        },
      }),
    ]);
    const licensed = (e: string) => licenses.filter((l) => l.edition === e).length;
    return {
      users: { total: usersTotal, new7d: usersNew7d, suspended: usersSuspended },
      workspaces: { total: wsTotal, deleted: wsDeleted },
      projects: { total: projTotal, active: projActive },
      drafts: {
        imagesThisMonth: images._sum.quantity ?? 0,
        // 이번 달 AI 원가(공급사)·청구 금액·그중 크레딧으로 낸 금액. 돈 숫자라 재무·소유자만 (아래 billing과 같은 규칙)
        ...(canDo(role, 'money')
          ? {
              costThisMonthKrw: Number(images._sum.costKrw ?? 0),
              billedThisMonthKrw: Number(images._sum.amountKrw ?? 0),
              creditThisMonthKrw: Number(images._sum.creditKrw ?? 0),
            }
          : { costThisMonthKrw: null, billedThisMonthKrw: null, creditThisMonthKrw: null }),
      },
      // 운영 스위치 (관리자 '긴급 설정'). 개요 머리에 켜진 것만 표시한다
      switches: await this.settings.switches(),
      // 서버 설정 요약: 소유자만 (어떤 외부 서비스·드라이버로 도는지도 알려 줄 필요가 없는 정보다). 비밀값은 넣지 않는다
      settings: role === 'OWNER' ? await this.settingsView() : null,
      codes: { active: codes, redemptions7d },
      licenses: {
        pro: licensed('PRO'),
        max: licensed('MAX'),
        enterprise: licensed('ENTERPRISE'),
      },
      errors: { last24h: errors24h },
      // 감사 기록 머리의 요약 칸 (감사 기록은 소유자만 본다 → 숫자도 소유자만)
      audit: role === 'OWNER' ? await this.auditToday(now) : null,
      // 돈 숫자: 재무·소유자만 (admin-policy.ts ADMIN_ACTIONS.money). 다른 역할에는 칸마다 null → 화면은 '-'
      billing: canDo(role, 'money')
        ? await this.billingNumbers(now)
        : { mrrKrw: null, pastDue: null, licensesEnding7d: null },
    };
  }

  /**
   * GET /api/overview/series?days=  개요 그래프: 최근 days일(한국 날짜)의 하루별 숫자. 맨 끝이 오늘이다.
   *   signups·workspaces·projects = 그날 만든 수, images = 그날 확정된 AI 시안 장수, errors = 그날 처음 난 서로 다른 오류 수,
   *   costKrw·billedKrw = 그날 확정된 AI 원가·청구 금액 (돈 숫자라 재무·소유자만, 다른 역할에는 null)
   * 날짜 묶기는 DB에서 한다 (DATE(created_at + 9시간) = 한국 날짜). 기록이 쌓여도 행을 읽어 오지 않게
   */
  async series(days: number, role: AdminRole, now = new Date()) {
    const KST = 9 * 60 * 60 * 1000;
    const today = Math.floor((now.getTime() + KST) / DAY_MS);
    const from = new Date((today - days + 1) * DAY_MS - KST);
    const keys = Array.from({ length: days }, (_, i) =>
      new Date((today - days + 1 + i) * DAY_MS).toISOString().slice(0, 10),
    );
    type Row = { d: Date | string; n: unknown; c?: unknown; a?: unknown };
    const day = (r: Row) => (r.d instanceof Date ? r.d.toISOString() : String(r.d)).slice(0, 10);
    const fill = (rows: Row[], pick: (r: Row) => unknown) => {
      const m = new Map(rows.map((r) => [day(r), Number(pick(r) ?? 0)]));
      return keys.map((k) => m.get(k) ?? 0);
    };
    const p = this.prisma;
    const [signups, workspaces, projects, usage, errors] = await Promise.all([
      p.$queryRaw<
        Row[]
      >`SELECT DATE(created_at + INTERVAL 9 HOUR) d, COUNT(*) n FROM users WHERE created_at >= ${from} GROUP BY d`,
      p.$queryRaw<
        Row[]
      >`SELECT DATE(created_at + INTERVAL 9 HOUR) d, COUNT(*) n FROM workspaces WHERE created_at >= ${from} GROUP BY d`,
      p.$queryRaw<
        Row[]
      >`SELECT DATE(created_at + INTERVAL 9 HOUR) d, COUNT(*) n FROM projects WHERE created_at >= ${from} GROUP BY d`,
      p.$queryRaw<
        Row[]
      >`SELECT DATE(created_at + INTERVAL 9 HOUR) d, SUM(quantity) n, SUM(cost_krw) c, SUM(amount_krw) a FROM usage_ledger WHERE type = 'CONFIRM' AND created_at >= ${from} GROUP BY d`,
      p.$queryRaw<
        Row[]
      >`SELECT DATE(first_at + INTERVAL 9 HOUR) d, COUNT(*) n FROM error_reports WHERE first_at >= ${from} GROUP BY d`,
    ]);
    const money = canDo(role, 'money');
    return {
      days: keys,
      signups: fill(signups, (r) => r.n),
      workspaces: fill(workspaces, (r) => r.n),
      projects: fill(projects, (r) => r.n),
      images: fill(usage, (r) => r.n),
      errors: fill(errors, (r) => r.n),
      costKrw: money ? fill(usage, (r) => r.c) : null,
      billedKrw: money ? fill(usage, (r) => r.a) : null,
    };
  }

  /**
   * 개요의 결제 숫자.
   *   mrrKrw            = ACTIVE 구독의 월 금액 합 (구독마다 시작할 때의 가격 price_krw. 해지 예약도 기간 끝까지는 센다, 흔한 MRR 정의)
   *   pastDue           = 결제가 밀려 다시 시도 중인 구독 수
   *   licensesEnding7d  = 지금 효과 있는 라이선스가 7일 안에 끝나는 (탈퇴하지 않은) 계정 수. 다음 달 자동결제로 이어질 구독
   *                       (ACTIVE이고 해지 예약 없음)은 뺀다: 끝나도 바로 이어 붙는다
   */
  private async billingNumbers(now: Date) {
    const p = this.prisma;
    const soon = new Date(now.getTime() + 7 * DAY_MS);
    const [mrr, pastDue, ends] = await Promise.all([
      p.subscription.aggregate({ where: { status: 'ACTIVE' }, _sum: { priceKrw: true } }),
      p.subscription.count({ where: { status: 'PAST_DUE' } }),
      // 같은 판 연장은 행이 겹치므로 계정마다 가장 늦은 끝을 본다
      p.accountLicense.groupBy({
        by: ['userId'],
        where: {
          revokedAt: null,
          startsAt: { lte: now },
          endsAt: { gt: now },
          user: { deletedAt: null },
        },
        _max: { endsAt: true },
      }),
    ]);
    const ending = ends.filter((e) => e._max.endsAt && e._max.endsAt <= soon).map((e) => e.userId);
    const renewing = ending.length
      ? await p.subscription.count({
          where: { userId: { in: ending }, status: 'ACTIVE', cancelAtPeriodEnd: false },
        })
      : 0;
    return {
      mrrKrw: mrr._sum.priceKrw ?? 0,
      pastDue,
      licensesEnding7d: ending.length - renewing,
    };
  }

  // ---------- 사용자 ----------

  async listUsers(q: AdminListUsersQuery): Promise<Paginated<ReturnType<typeof userView>>> {
    const and: Prisma.UserWhereInput[] = [];
    if (q.status) and.push({ status: q.status.toUpperCase() as UserStatus });
    if (q.q) {
      const like = escapeLike(q.q);
      and.push({
        OR: [
          { email: { contains: like } },
          { name: { contains: like } },
          { nickname: { contains: like } },
          { uid: q.q },
          { publicId: q.q.toUpperCase() },
        ],
      });
    }
    const where = { AND: and };
    const [rows, total] = await Promise.all([
      this.prisma.user.findMany({
        where,
        select: USER_LIST_SELECT,
        orderBy: { id: 'desc' }, // 최근 가입 순 (id는 가입 순서대로 늘어난다)
        ...skipTake(q),
      }),
      this.prisma.user.count({ where }),
    ]);
    // 목록에서는 이메일을 가린다 (최소 표시). 전체 주소는 상세에서만 보이고, 상세 조회는 조회 기록에 남는다
    return {
      items: rows.map((r) => ({ ...userView(r), email: maskEmail(r.email) })),
      page: q.page,
      size: q.size,
      total,
    };
  }

  async userDetail(publicId: string, role: AdminRole) {
    const u = await this.prisma.user.findUnique({
      where: { publicId },
      select: {
        ...USER_LIST_SELECT,
        passwordHash: true,
        suspendedReason: true,
        authProviders: { select: { provider: true } },
        workspaceMembers: {
          where: { workspace: { deletedAt: null } },
          orderBy: { createdAt: 'asc' },
          select: { role: true, workspace: { select: { publicId: true, name: true } } },
        },
        _count: {
          select: {
            ...USER_LIST_SELECT._count.select,
            // 광고주로 초대받아 들어간 프로젝트 수 (휴지통에 있는 프로젝트는 빼고)
            projectMembers: { where: { role: 'CLIENT', project: { deletedAt: null } } },
          },
        },
      },
    });
    if (!u) throw new AppException('USER_NOT_FOUND', '사용자를 찾을 수 없어요.');
    // 요금제는 계정 단위라 사용량·라이선스·결제를 사용자 상세에서 본다 (서로 기대지 않는 읽기라 한꺼번에 보낸다)
    const [sessions, usage, license, billing, ai] = await Promise.all([
      // 살아 있는 기기 목록 (사용자의 '로그인된 기기'와 같은 계산). 관리자 요청이라 '지금 기기'는 없다
      this.sessionsSvc.list(u.id, ''),
      this.usage.operatorPlan(publicId),
      this.codes.licenseOf(u.id, true),
      // 구독·청구서는 재무·소유자만 (admin-policy.ts 표 '구독·청구서 보기'). 다른 역할은 null → 화면이 BillingBox를 숨긴다
      canDo(role, 'money') ? this.billing.adminAccountBilling(u.id) : null,
      this.aiThisMonth(u.id),
    ]);
    return {
      ...userView(u),
      // 정지 중이면 정지할 때 적은 사유 (정지를 풀면 지운다. 지난 사유는 감사 기록 user.suspend)
      suspendedReason: u.suspendedReason,
      workspaces: u.workspaceMembers.map((m) => ({
        id: m.workspace.publicId,
        name: m.workspace.name,
        role: m.role,
      })),
      clientProjects: u._count.projectMembers,
      sessions: sessions.length,
      // 기기마다 기기 이름·IP·로그인 시각·마지막 사용 시각 (끊기는 POST /api/users/:id/sessions/revoke로 한꺼번에)
      sessionList: sessions.map((x) => ({
        id: x.id,
        device: x.device,
        ip: x.ip,
        createdAt: x.createdAt,
        lastUsedAt: x.lastUsedAt,
      })),
      // 이번 달 AI 시안: 확정 장수·공급사 원가·청구 금액·크레딧으로 낸 금액 (원가는 내부용)
      aiThisMonth: ai,
      // 로그인 방법: 비밀번호가 있으면 'password', 연결된 소셜 로그인은 'google' 등 (소문자)
      providers: [
        ...(u.passwordHash ? ['password'] : []),
        ...u.authProviders.map((a) => a.provider.toLowerCase()),
      ],
      usage: usageView(usage),
      // 지금 라이선스 + 기록 (제품 키·운영자 켜기·구독). 켜기는 POST /api/users/:id/license, 끝내기는 …/license/revoke
      license,
      // 자동결제 구독(첫 결제 실패 INCOMPLETE 포함) + 최근 청구서 12건. 환불은 POST /api/billing/invoices/:id/refund (FINANCE)
      billing,
    };
  }

  /**
   * 계정 정지 (ACTIVE → SUSPENDED) + 모든 기기 로그아웃.
   *
   * [정지만 하면 되는 이유]  로그인 확인(jwt-auth.guard.ts)·토큰 재발급(token.service.ts rotate)·로그인(auth.service.ts)이 모두
   *   status = ACTIVE인 계정만 받으므로, 상태를 바꾸면 그 순간부터 어떤 요청도 통과하지 못한다.
   *   그래도 세션(refresh 토큰)을 같이 폐기하는 이유: 정지를 풀었을 때 정지 전 기기(잃어버린 기기 등)가 그대로 다시 살아나지 않게.
   * [잠금·트랜잭션]  세션 폐기와 같은 규칙(token.service.ts lockUser: 사용자 행 먼저 잠금, SESSION_TX_OPTIONS)을 지킨다.
   *   진행 중인 로그인·재발급이 끝난 뒤에 상태를 바꾸고 그 사이 만들어진 토큰까지 함께 폐기한다.
   *   쓰지 않은 이메일 변경 링크도 무효로 한다(기기 로그아웃과 같은 정리, auth.service.ts cancelEmailChange).
   * [사유]  users.suspended_reason과 감사 기록(user.suspend)을 정지와 같은 트랜잭션에서 쓴다:
   *   감사 기록을 따로 남기다 실패하면 '왜 정지했는지'가 어디에도 남지 않는다. 기록이 실패하면 정지도 되돌린다.
   * 실패: 404 USER_NOT_FOUND, 409 INVALID_STATUS_TRANSITION (이미 정지됨·탈퇴함)
   */
  async suspend(
    who: AuditWho,
    publicId: string,
    reason: string,
  ): Promise<{ status: AdminUserStatus; revokedSessions: number }> {
    const user = await this.findUser(publicId);
    return this.prisma.$transaction(async (tx) => {
      await this.tokens.lockUser(tx, user.id);
      const { count } = await tx.user.updateMany({
        where: { id: user.id, status: 'ACTIVE' },
        data: { status: 'SUSPENDED', suspendedReason: reason },
      });
      if (count === 0) throw await this.statusConflict(tx, user.id, '활성 계정만 정지할 수 있어요');
      const revokedSessions = (await this.tokens.activeFamilyIds(user.id, new Date(), tx)).length;
      await this.tokens.revokeAllForUser(user.id, tx);
      await this.auth.cancelEmailChange(tx, user.id);
      await this.audit.write(tx, who, {
        action: 'user.suspend',
        target: { type: 'user', id: publicId },
        summary: { reason, revokedSessions },
      });
      return { status: 'suspended' as const, revokedSessions };
    }, SESSION_TX_OPTIONS);
  }

  /** 정지 해제 (SUSPENDED → ACTIVE). 세션은 정지 때 모두 끊겼으므로 다시 로그인해야 한다. 실패: 404, 409 */
  async unsuspend(publicId: string): Promise<{ status: AdminUserStatus }> {
    const user = await this.findUser(publicId);
    const { count } = await this.prisma.user.updateMany({
      where: { id: user.id, status: 'SUSPENDED' },
      data: { status: 'ACTIVE', suspendedReason: null },
    });
    if (count === 0) {
      throw await this.statusConflict(this.prisma, user.id, '정지된 계정만 해제할 수 있어요');
    }
    return { status: 'active' };
  }

  /**
   * 모든 기기 로그아웃. 사용자가 "다른 기기 모두 로그아웃"을 누른 것과 같은 함수(token.service.ts revokeSessions)를 쓴다:
   * 사용자 행 잠금, 살아 있는 세션만 폐기, 같은 트랜잭션에서 쓰지 않은 이메일 변경 링크 무효화 (session.service.ts 주석).
   * exceptFamilyId에 어떤 세션 ID와도 같을 수 없는 빈 문자열을 넘겨 "빼 둘 기기 없이 전부"로 쓴다.
   */
  async revokeSessions(publicId: string): Promise<{ revoked: number }> {
    const user = await this.findUser(publicId);
    const revoked = await this.tokens.revokeSessions(user.id, { exceptFamilyId: '' }, (tx) =>
      this.auth.cancelEmailChange(tx, user.id),
    );
    return { revoked };
  }

  // ---------- 작업실 ----------

  async listWorkspaces(q: AdminListWorkspacesQuery) {
    const and: Prisma.WorkspaceWhereInput[] = [
      { deletedAt: q.deleted === '1' ? { not: null } : null },
    ];
    if (q.q)
      and.push({ OR: [{ name: { contains: escapeLike(q.q) } }, { publicId: q.q.toUpperCase() }] });
    // 요금제 거르기: 요금제는 계정 단위라 대표(OWNER)의 지금 라이선스로 본다. FREE = 효과 있는 라이선스가 없다
    if (q.plan) {
      const now = new Date();
      const live = { revokedAt: null, startsAt: { lte: now }, endsAt: { gt: now } };
      and.push({
        members: {
          some: {
            role: 'OWNER',
            user: {
              licenses: q.plan === 'FREE' ? { none: live } : { some: { ...live, edition: q.plan } },
            },
          },
        },
      });
    }
    const where = { AND: and };
    const orderBy: Prisma.WorkspaceOrderByWithRelationInput[] =
      q.sort === 'members'
        ? [{ members: { _count: 'desc' } }, { id: 'desc' }]
        : q.sort === 'projects'
          ? [{ projects: { _count: 'desc' } }, { id: 'desc' }]
          : [{ id: 'desc' }];
    const [rows, total] = await Promise.all([
      this.prisma.workspace.findMany({
        where,
        select: WORKSPACE_LIST_SELECT,
        orderBy,
        ...skipTake(q),
      }),
      this.prisma.workspace.count({ where }),
    ]);
    const active = await this.activeProjectCounts(rows.map((r) => r.id));
    const editions = await this.ownerEditions(
      rows.flatMap((r) => (r.members[0] ? [r.members[0].user.publicId] : [])),
    );
    return {
      // 목록의 대표 이메일은 가린다 (상세에서는 전체, 위 listUsers와 같은 이유)
      items: rows.map((r) => {
        const w = workspaceView(r, active.get(r.id) ?? 0);
        const edition = (w.owner && editions.get(w.owner.id)) || 'FREE';
        return w.owner
          ? { ...w, edition, owner: { ...w.owner, email: maskEmail(w.owner.email) } }
          : { ...w, edition };
      }),
      page: q.page,
      size: q.size,
      total,
    };
  }

  async workspaceDetail(publicId: string) {
    const ws = await this.prisma.workspace.findUnique({
      where: { publicId },
      select: {
        ...WORKSPACE_LIST_SELECT,
        // 목록의 members(OWNER 한 명) 대신 전체 멤버. 키 이름이 같아 아래에서 따로 받아 둔다
        members: {
          orderBy: { createdAt: 'asc' },
          select: { role: true, user: { select: { publicId: true, email: true, name: true } } },
        },
      },
    });
    if (!ws) throw new AppException('NOT_FOUND', '작업실을 찾을 수 없어요.');
    const owner = ws.members.find((m) => m.role === 'OWNER');
    // 작업실의 판 = 대표 계정의 라이선스 (요금제는 계정 단위, 자세한 것은 대표의 사용자 상세)
    const [active, license] = await Promise.all([
      this.activeProjectCounts([ws.id]),
      owner
        ? this.prisma.user
            .findUniqueOrThrow({ where: { publicId: owner.user.publicId }, select: { id: true } })
            .then((u) => this.codes.licenseOf(u.id, false))
        : null,
    ]);
    return {
      ...workspaceView({ ...ws, members: owner ? [owner] : [] }, active.get(ws.id) ?? 0),
      members: ws.members.map((m) => ({
        userId: m.user.publicId,
        email: m.user.email,
        name: m.user.name,
        role: m.role,
      })),
      // 이 작업실에 적용되는 판 = 대표의 계정 라이선스 (기록·켜기·끝내기는 대표의 사용자 상세에서)
      plan: license?.current ?? null,
    };
  }

  /** 라이선스 끝내기: 계정의 효과 있는 라이선스를 지금 끝낸다 (revoked_at). 탈퇴한 계정도 끝낼 수 있다 (기록 정리용) */
  async revokeLicense(publicId: string) {
    const u = await this.findUser(publicId);
    return this.codes.adminRevokeLicense(u.id);
  }

  /** 계정의 장당 단가 바꾸기. CLI usage:price와 같은 서비스 함수(검증·탈퇴한 계정 거절 포함)를 그대로 부른다 */
  async setUsagePlan(publicId: string, dto: AdminUsagePlanDto) {
    return usageView(
      dto.unitPriceKrw !== undefined
        ? await this.usage.setUnitPrice(publicId, dto.unitPriceKrw)
        : await this.usage.operatorPlan(publicId),
    );
  }

  // ---------- 크레딧 (credits/credit.ledger.ts) ----------

  /** 계정 크레딧 잔액·최근 내역 (탈퇴한 계정도 본다: 정산 확인용) */
  async credits(publicId: string) {
    const u = await this.prisma.user.findUnique({ where: { publicId }, select: { id: true } });
    if (!u) throw new AppException('USER_NOT_FOUND', '사용자를 찾을 수 없어요.');
    return this.creditView(u.id);
  }

  /** 잔액·내역 + 주간 무료 크레딧 + 이 계정만의 한 주 금액(weeklyOverrideKrw, null = 지금 판 값) */
  private async creditView(userId: bigint) {
    const u = await this.prisma.user.findUniqueOrThrow({
      where: { id: userId },
      select: { weeklyCreditKrw: true },
    });
    return {
      ...(await creditSummary(this.prisma, userId)),
      weekly: await this.usage.weeklyCreditOf(userId),
      weeklyOverrideKrw: u.weeklyCreditKrw,
    };
  }

  /**
   * 이 계정만의 한 주 무료 크레딧 (null = 지금 판의 값을 따름). @returns 바꾸기 전 값(감사 기록)과 크레딧 화면.
   * 판과 상관없이 쓰인다 (계약·보상으로 한 사람에게만 더 줄 때)
   */
  async setWeeklyCredit(publicId: string, weeklyCreditKrw: number | null) {
    const u = await this.prisma.user.findFirst({
      where: { publicId, deletedAt: null },
      select: { id: true, weeklyCreditKrw: true },
    });
    if (!u) throw new AppException('USER_NOT_FOUND', '사용자를 찾을 수 없어요.');
    await this.prisma.user.update({ where: { id: u.id }, data: { weeklyCreditKrw } });
    return { from: u.weeklyCreditKrw, view: await this.creditView(u.id) };
  }

  /**
   * 크레딧 넣기·빼기. 빼기가 잔액보다 크면 409 (0 아래로 내리지 않는다, applyCredit).
   * 계정 행 잠금은 applyCredit의 UPDATE가 잡는다 (예약·확정과 같은 행이라 하나씩 처리된다)
   */
  async adjustCredit(publicId: string, dto: AdminCreditDto, actor: string) {
    if (dto.amountKrw === 0)
      throw new AppException('VALIDATION_FAILED', '0원은 넣거나 뺄 수 없어요.');
    const u = await this.prisma.user.findFirst({
      where: { publicId, deletedAt: null },
      select: { id: true },
    });
    if (!u) throw new AppException('USER_NOT_FOUND', '사용자를 찾을 수 없어요.');
    const after = await this.prisma.$transaction((tx) =>
      applyCredit(tx, u.id, dto.amountKrw, { source: 'ADMIN', reason: dto.reason, actor }),
    );
    if (after === null) {
      throw new AppException('VALIDATION_FAILED', '잔액보다 많이 뺄 수 없어요.');
    }
    return this.creditView(u.id);
  }

  // ---------- 감사 기록 요약 (오늘, 한국 시간) ----------

  /**
   * 감사 기록 화면 머리의 숫자: 오늘 바꾼 일(로그인 성공·실패 제외), 로그인 실패, 실패한 IP 수, 오늘 실패가 많은 IP 5개.
   * created_at 인덱스로 오늘 행만 읽는다 (하루치라 groupBy도 가볍다)
   */
  private async auditToday(now: Date) {
    const kstMidnight = new Date(
      Math.floor((now.getTime() + KST_OFFSET_MS) / DAY_MS) * DAY_MS - KST_OFFSET_MS,
    );
    const today = { createdAt: { gte: kstMidnight } };
    const p = this.prisma;
    const [changes, loginFails, failIps] = await Promise.all([
      p.adminAuditLog.count({
        where: { ...today, action: { notIn: ['auth.login', 'auth.login.fail'] } },
      }),
      p.adminAuditLog.count({ where: { ...today, action: 'auth.login.fail' } }),
      p.adminAuditLog.groupBy({
        by: ['ip'],
        where: { ...today, action: 'auth.login.fail', ip: { not: null } },
        _count: { _all: true },
        orderBy: { _count: { ip: 'desc' } },
      }),
    ]);
    return {
      changesToday: changes,
      loginFailsToday: loginFails,
      failIpsToday: failIps.length,
      topFailIps: failIps.slice(0, 5).map((r) => ({ ip: r.ip as string, count: r._count._all })),
    };
  }

  // ---------- 서버 설정 (보기만) ----------

  /** 운영 판단에 필요한 .env 값 (드라이버·기본값·기한). 키·비밀번호·주소 같은 비밀은 넣지 않는다 (오류 알림 메일은 켜짐 여부만) */
  private async settingsView() {
    const c = <K extends keyof Env>(k: K) => this.config.get(k, { infer: true });
    // FREE 주간 크레딧은 요금제 화면에서 정한 값(plan_entitlements FREE)이 먼저다. 비어 있을 때만 .env 기본값.
    // 예전엔 .env 값만 보여 줘서, 요금제에서 2,000원으로 바꿔도 개요에는 5,000원이 남았다
    const free = await this.prisma.planEntitlement.findUnique({
      where: { edition: 'FREE' },
      select: { weeklyCreditKrw: true },
    });
    return {
      aiProvider: c('AI_PROVIDER'),
      aiImageModel: c('AI_IMAGE_MODEL') ?? null,
      mailDriver: c('MAIL_DRIVER'),
      storageDriver: c('STORAGE_DRIVER'),
      errorAlertEmail: !!c('ERROR_ALERT_EMAIL'),
      deliveryAutoAcceptDays: c('DELIVERY_AUTO_ACCEPT_DAYS'),
      deliveryReminderDays: c('DELIVERY_REMINDER_DAYS'),
      freeCreditOnly: c('FREE_CREDIT_ONLY') === 'true',
      freeWeeklyCreditKrw:
        free?.weeklyCreditKrw != null ? Number(free.weeklyCreditKrw) : c('FREE_WEEKLY_CREDIT_KRW'),
    };
  }

  // ---------- 계정 AI 사용 (이번 달) ----------

  /** 계정의 이번 달 확정 장수·공급사 원가·청구 금액·크레딧으로 낸 금액 (사용량 원장 CONFIRM 합계, 한국 시간 달) */
  private async aiThisMonth(userId: bigint, now = new Date()) {
    const { start, end } = kstMonthRange(currentKstMonth(now));
    const a = await this.prisma.usageEntry.aggregate({
      where: { userId, type: 'CONFIRM', createdAt: { gte: start, lt: end } },
      _sum: { quantity: true, costKrw: true, amountKrw: true, creditKrw: true },
    });
    return {
      images: a._sum.quantity ?? 0,
      costKrw: Number(a._sum.costKrw ?? 0),
      billedKrw: Number(a._sum.amountKrw ?? 0),
      creditKrw: Number(a._sum.creditKrw ?? 0),
    };
  }

  // ---------- 탈퇴한 사람의 결제 기록 ----------

  /**
   * 탈퇴할 때 남긴 결제 기록 (withdrawn_billing_records, 전자상거래법 보관). 재무·소유자가 세금·환불 문의를 확인할 때 본다.
   * q: 이메일·이름 일부, 또는 사용자 ID(26자) 정확히. 보관 기한이 지난 행은 record-retention.sweeper가 지운다.
   * 본 일은 조회 기록(admin_access_logs)에 남는다 (전역 인터셉터)
   */
  async withdrawnRecords(q: AdminPageQuery) {
    const where: Prisma.WithdrawnBillingRecordWhereInput = q.q
      ? {
          OR: [
            // 이메일·이름은 암호화돼 있어 일부 글자로는 못 찾는다: 이메일 전체(색인) 또는 사용자 ID로만 찾는다
            { emailIndex: piiIndex(q.q) },
            { userPublicId: q.q.toUpperCase() },
          ],
        }
      : {};
    const [rows, total] = await Promise.all([
      this.prisma.withdrawnBillingRecord.findMany({
        where,
        orderBy: { withdrawnAt: 'desc' },
        ...skipTake(q),
      }),
      this.prisma.withdrawnBillingRecord.count({ where }),
    ]);
    return {
      items: rows.map((r) => ({
        id: String(r.id),
        userId: r.userPublicId,
        email: openPii(r.email),
        name: openPii(r.name),
        invoiceIds: Array.isArray(r.invoiceIds) ? (r.invoiceIds as string[]) : [],
        withdrawnAt: r.withdrawnAt.toISOString(),
      })),
      page: q.page,
      size: q.size,
      total,
    };
  }

  // ---------- 공유 링크 ----------

  /** 공유 링크 목록 (최근 순). active=1이면 지금 열리는 것만 (취소·만료 아님). q는 프로젝트 이름 일부. 토큰·비밀번호는 돌려주지 않는다 */
  async listShareLinks(q: AdminListShareLinksQuery, now = new Date()) {
    const and: Prisma.ShareLinkWhereInput[] = [];
    if (q.active === '1') and.push({ revokedAt: null, expiresAt: { gt: now } });
    if (q.q) and.push({ project: { title: { contains: escapeLike(q.q) } } });
    const where = { AND: and };
    const [rows, total] = await Promise.all([
      this.prisma.shareLink.findMany({
        where,
        orderBy: { id: 'desc' },
        ...skipTake(q),
        select: {
          publicId: true,
          expiresAt: true,
          revokedAt: true,
          revokedReason: true,
          passwordHash: true,
          viewCount: true,
          lastViewedAt: true,
          createdAt: true,
          deliveryId: true,
          project: { select: { publicId: true, title: true } },
          createdBy: { select: { publicId: true, name: true, email: true } },
        },
      }),
      this.prisma.shareLink.count({ where }),
    ]);
    return {
      items: rows.map((l) => ({
        id: l.publicId,
        project: { id: l.project.publicId, title: l.project.title },
        target: l.deliveryId ? 'delivery' : 'draft',
        owner: {
          id: l.createdBy.publicId,
          name: l.createdBy.name,
          email: maskEmail(l.createdBy.email),
        },
        active: l.revokedAt === null && l.expiresAt > now,
        hasPassword: l.passwordHash !== null,
        viewCount: l.viewCount,
        lastViewedAt: iso(l.lastViewedAt),
        expiresAt: l.expiresAt.toISOString(),
        revokedAt: iso(l.revokedAt),
        revokedReason: l.revokedReason,
        createdAt: l.createdAt.toISOString(),
      })),
      page: q.page,
      size: q.size,
      total,
    };
  }

  /**
   * 운영자가 공유 링크를 거둔다 (새어 나간 링크·신고). 이미 거둔 링크면 그대로 성공 (revoked: false).
   * 팀 화면의 취소(share-link.service.ts revoke)와 달리 프로젝트 활동 기록을 남기지 않는다: 활동 기록은 팀원이 한 일이고,
   * 운영자의 일은 감사 기록(share_link.revoke)에 남는다. 거둔 주체는 revoked_reason 'ADMIN_REVOKED'로 구분한다.
   * 잠금 순서(워크스페이스 → 프로젝트 → 링크)를 따로 잡지 않는 이유: 링크 행 하나만 조건부로 바꾸고 다른 행을 건드리지 않는다
   */
  async revokeShareLink(publicId: string, now = new Date()) {
    const link = await this.prisma.shareLink.findUnique({
      where: { publicId },
      select: { id: true },
    });
    if (!link) throw new AppException('NOT_FOUND', '공유 링크를 찾을 수 없어요.');
    const { count } = await this.prisma.shareLink.updateMany({
      where: { id: link.id, revokedAt: null },
      data: { revokedAt: now, revokedReason: 'ADMIN_REVOKED' },
    });
    return { revoked: count > 0 };
  }

  // ---------- 오류 보고 ----------

  /** 수집된 오류 (최근에 다시 난 순). 같은 오류는 한 행에 묶여 count가 올라간다 (error-report.service.ts) */
  async listErrors(q: AdminPageQuery) {
    const [rows, total] = await Promise.all([
      this.prisma.errorReport.findMany({ orderBy: { lastAt: 'desc' }, ...skipTake(q) }),
      this.prisma.errorReport.count(),
    ]);
    // user_id에는 외래 키가 없어(내부 숫자 id) 화면에 보여 줄 public_id로 한 번에 바꾼다
    const ids = [...new Set(rows.flatMap((r) => (r.userId === null ? [] : [r.userId])))];
    const users = ids.length
      ? await this.prisma.user.findMany({
          where: { id: { in: ids } },
          select: { id: true, publicId: true, email: true },
        })
      : [];
    const pub = new Map(users.map((u) => [u.id, u.publicId]));
    // 겪은 사람은 가린 이메일로만 보인다 (오류 목록은 지원 역할도 본다: 전체 이메일은 사용자 상세에서)
    const mail = new Map(users.map((u) => [u.id, maskEmail(u.email)]));
    return {
      items: rows.map((r) => ({
        id: String(r.id),
        createdAt: r.firstAt.toISOString(), // 처음 난 시각
        lastAt: r.lastAt.toISOString(),
        source: r.source,
        message: r.message,
        url: r.url,
        userId: r.userId === null ? null : (pub.get(r.userId) ?? null),
        release: r.release,
        count: r.count,
        // 자세히 보기·복사용 (관리자 '오류' 창): 스택(앞 4,000자), 브라우저, 마지막에 난 때의 상황 정보
        stack: r.stack,
        userAgent: r.userAgent,
        context: r.context,
        userEmail: r.userId === null ? null : (mail.get(r.userId) ?? null),
      })),
      page: q.page,
      size: q.size,
      total,
    };
  }

  // ---------- 내부 ----------

  private async findUser(publicId: string) {
    const user = await this.prisma.user.findUnique({ where: { publicId }, select: { id: true } });
    if (!user) throw new AppException('USER_NOT_FOUND', '사용자를 찾을 수 없어요.');
    return user;
  }

  /** 조건부 update가 0행이었을 때: 지금 상태를 다시 읽어 안내에 넣는다 (주문 상태 오류와 같은 방식, order.service.ts) */
  private async statusConflict(db: Db, userId: bigint, message: string) {
    const now = await db.user.findUnique({ where: { id: userId }, select: { status: true } });
    return new AppException(
      'INVALID_STATUS_TRANSITION',
      `${message}. 지금 상태: ${now ? toStatus(now.status) : '없음'}`,
    );
  }

  /** 대표 계정마다 지금 가장 높은 판 (PRO < MAX < ENTERPRISE). 라이선스가 없으면 맵에 없다 → FREE */
  private async ownerEditions(publicIds: string[]): Promise<Map<string, string>> {
    if (publicIds.length === 0) return new Map();
    const now = new Date();
    const rows = await this.prisma.accountLicense.findMany({
      where: {
        revokedAt: null,
        startsAt: { lte: now },
        endsAt: { gt: now },
        user: { publicId: { in: publicIds } },
      },
      select: { edition: true, user: { select: { publicId: true } } },
    });
    const rank = ['PRO', 'MAX', 'ENTERPRISE'];
    const out = new Map<string, string>();
    for (const r of rows) {
      const had = out.get(r.user.publicId);
      if (!had || rank.indexOf(r.edition) > rank.indexOf(had)) out.set(r.user.publicId, r.edition);
    }
    return out;
  }

  // ---------- 쪽지 ----------

  /**
   * POST /api/users/:id/message  운영팀 쪽지: 그 사용자의 알림(벨)으로 간다. 알림 type 'admin.message', payload { title, body }.
   * 메일은 보내지 않는다 (급한 안내는 메일·전화로 따로). 탈퇴한 계정에는 보내지 않는다
   */
  async sendMessage(publicId: string, title: string, body: string) {
    const user = await this.prisma.user.findUnique({
      where: { publicId },
      select: { id: true, status: true },
    });
    if (!user) throw new AppException('USER_NOT_FOUND', '사용자를 찾을 수 없어요.');
    if (user.status === 'WITHDRAWN')
      throw new AppException('INVALID_STATUS_TRANSITION', '탈퇴한 계정에는 쪽지를 보낼 수 없어요.');
    await this.prisma.$transaction((tx) =>
      this.notifications.notifyAccount(tx, user.id, 'admin.message', { title, body }),
    );
    return { sent: true };
  }

  /** 작업실별 진행 중인 프로젝트 수. _count는 관계마다 조건을 하나만 걸 수 있어 groupBy로 따로 센다 */
  private async activeProjectCounts(workspaceIds: bigint[]): Promise<Map<bigint, number>> {
    if (workspaceIds.length === 0) return new Map();
    const rows = await this.prisma.project.groupBy({
      by: ['workspaceId'],
      where: { workspaceId: { in: workspaceIds }, ...ACTIVE_PROJECT },
      _count: { _all: true },
    });
    return new Map(rows.map((r) => [r.workspaceId, r._count._all]));
  }
}

function userView(u: UserRow) {
  return {
    id: u.publicId,
    uid: u.uid,
    email: u.email,
    name: u.name,
    nickname: u.nickname,
    avatar: iconDataUrl(u.avatar), // 관리자 목록·상세에서도 사용자 사진이 보이게 (없으면 null → 첫 글자)
    status: toStatus(u.status),
    createdAt: u.createdAt.toISOString(),
    emailVerified: u.emailVerifiedAt !== null,
    workspaces: u._count.workspaceMembers,
    // 마지막 로그인 시각. 토큰 재발급(앱을 계속 켜 둔 경우)으로는 바뀌지 않아 "마지막으로 본 시각"보다 이를 수 있다
    lastSeenAt: iso(u.lastLoginAt),
  };
}

function workspaceView(w: WorkspaceRow, activeProjects: number) {
  const owner = w.members[0]?.user;
  return {
    id: w.publicId,
    name: w.name,
    owner: owner ? { id: owner.publicId, email: owner.email, name: owner.name } : null,
    members: w._count.members,
    projects: w._count.projects,
    activeProjects,
    createdAt: w.createdAt.toISOString(),
    deletedAt: iso(w.deletedAt),
  };
}

/**
 * 단가는 실제로 적용되는 값과, 그 값이 어디서 왔는지(source: 계정 설정 · 판 기본값 · 서버 기본값)를 같이 준다.
 * 화면이 같은 문구를 쓰도록 사람이 읽는 출처(…SourceLabel, 예: '판 기본값(PRO)')도 준다 (plans/plan.rules.ts planSourceLabel)
 */
function usageView(p: OperatorUsagePlan) {
  return {
    month: p.quota.month,
    edition: p.plan.edition, // 지금 판 (라이선스가 없으면 FREE)
    unitPriceKrw: p.plan.unitPriceKrw,
    unitPriceSource: p.plan.unitPriceSource,
    unitPriceSourceLabel: planSourceLabel(p.plan.unitPriceSource, p.plan.edition),
    usedThisMonth: p.quota.used, // 이번 달 확정된 유료 장수
    reservedThisMonth: p.quota.reserved, // 생성 중 장수
    billedThisMonthKrw: p.confirmed.amountKrw,
  };
}
