// 관리자 계정 관리 (OWNER만, 화면 '관리자'): 만들기·이름/역할 바꾸기·막기/풀기·2단계 인증 초기화·세션 끊기.
// 바꾸기와 감사 기록은 같은 트랜잭션에서 한다 (admin-audit.service.ts).
//
// [마지막 OWNER 지키기]  살아 있는 OWNER가 한 명뿐이면 그 사람을 막거나 다른 역할로 바꿀 수 없다 (아무도 계정을 관리할 수 없게 되므로).
//   두 OWNER가 동시에 서로를 내리는 경우도 막도록, 살아 있는 OWNER 행을 잠그고(FOR UPDATE) 센다.
// [임시 비밀번호]  만들 때 서버가 무작위로 만들어 응답에 한 번만 준다 (OWNER가 직접 정하면 약하거나 다른 곳과 같은 비밀번호가 되기 쉽다).
//   받은 사람은 첫 로그인에서 비밀번호부터 바꾸고(must_change_password) 2단계 인증을 등록해야 다른 일을 할 수 있다.
// [2단계 인증 초기화]  휴대폰을 잃어버린 관리자용. 비밀값을 지우고 세션을 끊는다 → 다음 로그인에서 다시 등록한다.
//   OWNER 자신이 휴대폰을 잃었고 다른 OWNER가 없으면 서버에서 npm run admin:reset-owner-2fa (src/cli/admin.ts)
import { Injectable } from '@nestjs/common';
import { AdminRole, AdminUser, Prisma } from '../generated/prisma/client';
import { newPublicId, randomToken } from '../core/common/utils/crypto';
import { hashPassword } from '../core/common/utils/password';
import { AppException } from '../core/errors';
import { PrismaService } from '../core/infra/prisma/prisma.service';
import { AdminAuditService } from './admin-audit.service';
import type { AdminActor } from './admin-auth.service';
import { SESSION_IDLE_MS } from './admin-policy';

type Tx = Prisma.TransactionClient;

/** 살아 있는 세션 조건 (12시간 전이고 1시간 안에 쓴 것). admin-policy.ts sessionAlive와 같은 뜻을 DB 조건으로 */
const liveSessions = (now: Date): Prisma.AdminSessionWhereInput => ({
  revokedAt: null,
  expiresAt: { gt: now },
  lastSeenAt: { gt: new Date(now.getTime() - SESSION_IDLE_MS) },
});

const view = (a: AdminUser & { _count?: { sessions: number } }, now = new Date()) => ({
  id: a.publicId,
  username: a.username,
  email: a.email,
  name: a.name,
  role: a.role,
  totpEnabled: !!a.totpEnabledAt,
  mustChangePassword: a.mustChangePassword,
  disabledAt: a.disabledAt?.toISOString() ?? null,
  lastLoginAt: a.lastLoginAt?.toISOString() ?? null,
  lastLoginIp: a.lastLoginIp,
  lockedUntil: a.lockedUntil && a.lockedUntil > now ? a.lockedUntil.toISOString() : null,
  createdAt: a.createdAt.toISOString(),
  sessions: a._count?.sessions ?? 0,
});
export type AdminAccountView = ReturnType<typeof view>;

@Injectable()
export class AdminAccountsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AdminAuditService,
  ) {}

  async list(): Promise<AdminAccountView[]> {
    const now = new Date();
    const rows = await this.prisma.adminUser.findMany({
      orderBy: [{ disabledAt: 'asc' }, { createdAt: 'asc' }],
      include: { _count: { select: { sessions: { where: liveSessions(now) } } } },
    });
    return rows.map((r) => view(r, now));
  }

  async create(
    actor: AdminActor,
    dto: { username: string; email?: string | null; name: string; role: AdminRole },
  ) {
    // 16자 무작위(base64url, 약 96비트). 흔한 비밀번호 목록에 걸릴 일이 없다
    const tempPassword = randomToken(12);
    const passwordHash = await hashPassword(tempPassword);
    try {
      const made = await this.prisma.$transaction(async (tx) => {
        const a = await tx.adminUser.create({
          data: {
            publicId: newPublicId(),
            username: dto.username,
            email: dto.email ?? null,
            name: dto.name,
            role: dto.role,
            passwordHash,
            mustChangePassword: true,
          },
        });
        await this.audit.write(tx, actor, {
          action: 'admin.create',
          target: { type: 'admin', id: a.publicId },
          summary: { username: a.username, email: a.email, name: a.name, role: a.role },
        });
        return a;
      });
      return { admin: view(made), tempPassword };
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
        throw new AppException('USERNAME_TAKEN', '이미 다른 관리자가 쓰는 아이디나 이메일이에요.');
      }
      throw e;
    }
  }

  async update(actor: AdminActor, id: string, dto: { name?: string; role?: AdminRole }) {
    return this.change(actor, id, 'admin.update', async (tx, a) => {
      if (dto.role && dto.role !== a.role && a.role === 'OWNER') await this.keepAnOwner(tx, a);
      const after = await tx.adminUser.update({
        where: { id: a.id },
        data: { name: dto.name, role: dto.role },
      });
      return {
        after,
        summary: {
          ...(dto.name !== undefined &&
            dto.name !== a.name && { name: { from: a.name, to: after.name } }),
          ...(dto.role !== undefined &&
            dto.role !== a.role && { role: { from: a.role, to: after.role } }),
        },
      };
    });
  }

  async disable(actor: AdminActor, id: string) {
    return this.change(actor, id, 'admin.disable', async (tx, a) => {
      if (a.id === actor.id) throw new AppException('FORBIDDEN', '내 계정은 막을 수 없어요.');
      if (a.role === 'OWNER') await this.keepAnOwner(tx, a);
      const after = await tx.adminUser.update({
        where: { id: a.id },
        data: { disabledAt: a.disabledAt ?? new Date() },
      });
      return { after, summary: { revokedSessions: await this.revokeAll(tx, a.id) } };
    });
  }

  /** 다시 쓰게 하기. 잠금(틀린 횟수)도 같이 푼다 */
  async enable(actor: AdminActor, id: string) {
    return this.change(actor, id, 'admin.enable', async (tx, a) => {
      const after = await tx.adminUser.update({
        where: { id: a.id },
        data: { disabledAt: null, failedCount: 0, lockedUntil: null },
      });
      return { after, summary: {} };
    });
  }

  async resetTotp(actor: AdminActor, id: string) {
    return this.change(actor, id, 'admin.totp.reset', async (tx, a) => {
      const after = await tx.adminUser.update({
        where: { id: a.id },
        data: { totpSecret: null, totpEnabledAt: null, totpLastStep: null },
      });
      return { after, summary: { revokedSessions: await this.revokeAll(tx, a.id) } };
    });
  }

  async revokeSessions(actor: AdminActor, id: string) {
    return this.change(actor, id, 'admin.sessions.revoke', async (tx, a) => ({
      after: a,
      summary: { revokedSessions: await this.revokeAll(tx, a.id) },
    }));
  }

  // ---------- 도우미 ----------

  /** 대상 하나를 찾아 바꾸고, 같은 트랜잭션에서 감사 기록을 남긴다 */
  private async change(
    actor: AdminActor,
    id: string,
    action: string,
    fn: (tx: Tx, a: AdminUser) => Promise<{ after: AdminUser; summary: Record<string, unknown> }>,
  ): Promise<AdminAccountView> {
    const after = await this.prisma.$transaction(async (tx) => {
      const a = await tx.adminUser.findUnique({ where: { publicId: id } });
      if (!a) throw new AppException('NOT_FOUND', '관리자 계정을 찾을 수 없어요.');
      const done = await fn(tx, a);
      await this.audit.write(tx, actor, {
        action,
        target: { type: 'admin', id: a.publicId },
        summary: { username: a.username, ...done.summary },
      });
      return done.after;
    });
    const now = new Date();
    const sessions = await this.prisma.adminSession.count({
      where: { adminId: after.id, ...liveSessions(now) },
    });
    return view({ ...after, _count: { sessions } }, now);
  }

  /** 이 OWNER가 빠져도 살아 있는 OWNER가 남는지 (위 [마지막 OWNER 지키기]) */
  private async keepAnOwner(tx: Tx, target: AdminUser): Promise<void> {
    const owners = await tx.$queryRaw<{ id: bigint }[]>`
      SELECT id FROM admin_users WHERE role = 'OWNER' AND disabled_at IS NULL FOR UPDATE`;
    if (!owners.some((o) => o.id !== target.id)) {
      throw new AppException(
        'LAST_OWNER',
        '살아 있는 OWNER가 이 계정뿐이에요. 다른 OWNER를 먼저 만들어 주세요.',
      );
    }
  }

  private async revokeAll(tx: Tx, adminId: bigint): Promise<number> {
    const { count } = await tx.adminSession.updateMany({
      where: { adminId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    return count;
  }
}
