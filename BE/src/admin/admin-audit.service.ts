// 관리자 감사 기록 (admin_audit_logs) 남기기·보기. 관리자 서버의 모든 쓰기와 로그인 성공·실패가 여기를 거친다.
//
// [표 + 서버 로그 한 줄]  표는 화면 '감사 기록'에서 사람·동작·대상으로 거르려고, 서버 로그 한 줄('Admin')은 예전과 같이
//   서버를 보는 사람이 바로 읽으려고 둘 다 남긴다. 로그 줄은 JSON 문자열로 찍어 줄바꿈이 섞여도 한 줄이 둘로 갈라지지 않게 한다
//   (사유에 가짜 로그 줄을 끼워 넣을 수 없게).
//
// [같은 트랜잭션에서 남기는 경우와 바로 뒤에 남기는 경우]
//   관리자 계정 관리·로그인처럼 이 폴더가 직접 DB를 바꾸는 일은 같은 트랜잭션(tx)에서 남긴다: 바뀌었는데 기록이 없는 일이 없게.
//   주문·코드·작업실처럼 도메인 서비스(OrderService 등)가 자기 트랜잭션을 여는 일은 그 서비스가 끝난 바로 뒤에 남긴다.
//   그 서비스들은 사용자 API·CLI도 같이 쓰므로 관리자 기록 때문에 트랜잭션 모양을 바꾸지 않는다.
//   바로 뒤에 남기다 실패하면(DB가 잠깐 끊김 등) 일은 이미 끝났으므로 요청은 성공으로 두고 서버 로그에 오류를 크게 남긴다.
//   shortcut: 도메인 서비스 쓰기와 감사 행이 한 트랜잭션이 아니다. 감사가 법적 근거가 되어야 하면 서비스에 tx를 받게 바꾼다.
import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '../generated/prisma/client';
import { PrismaService } from '../core/infra/prisma/prisma.service';
import { escapeLike } from '../core/common/utils/like-pattern';
import { AppException } from '../core/errors';
import type { AdminActor } from './admin-auth.service';
import { auditSummary } from './admin-policy';
import { auditContext } from './audit-context';
import { maskEmail } from '../core/common/utils/mask-email';

/** 한국 날짜 from~to(포함) → UTC 시각 범위. 둘 다 없으면 undefined */
function kstRange(from?: string, to?: string): Prisma.DateTimeFilter | undefined {
  if (!from && !to) return undefined;
  const at = (d: string, plusDays = 0) =>
    new Date(Date.parse(`${d}T00:00:00+09:00`) + plusDays * 24 * 60 * 60 * 1000);
  return { ...(from ? { gte: at(from) } : {}), ...(to ? { lt: at(to, 1) } : {}) };
}

/** 누가: 로그인한 관리자, 또는 누구인지 모르는 시도(없는 아이디, 가려서)·서버 명령(CLI) */
export type AuditWho =
  Pick<AdminActor, 'id' | 'username' | 'ip'> | { id: null; username: string; ip: string | null };

export interface AuditEntry {
  action: string;
  target?: { type: string; id: string } | null;
  /** 대상의 사람이 읽는 이름. 비우면 대상 종류로 찾아 붙인다 (labelOf) */
  label?: string;
  /** 바꾸기 전·후 (changesOf). summary.changes로 남는다: 화면이 '무엇이 어떻게 바뀌었나' 표를 그린다 */
  changes?: Record<string, { from: unknown; to: unknown }>;
  /** 관리자가 적은 사유. summary.reason으로 남는다 */
  reason?: string;
  summary?: Record<string, unknown>;
}

type Tx = Prisma.TransactionClient;

export interface AuditQuery {
  adminId?: string;
  action?: string;
  target?: string;
  from?: string;
  to?: string;
  result?: 'ok' | 'fail';
  ip?: string;
  q?: string;
  page: number;
  size: number;
}

@Injectable()
export class AdminAuditService {
  private readonly log = new Logger('Admin');

  constructor(private readonly prisma: PrismaService) {}

  /** 같은 트랜잭션에서 남긴다 (실패하면 트랜잭션 전체가 되돌아간다) */
  async write(tx: Tx, who: AuditWho, e: AuditEntry): Promise<void> {
    const merged = {
      ...e.summary,
      ...(e.changes && Object.keys(e.changes).length > 0 ? { changes: e.changes } : {}),
      ...(e.reason ? { reason: e.reason } : {}),
    };
    const summary =
      Object.keys(merged).length > 0 ? (auditSummary(merged) as Prisma.InputJsonObject) : undefined;
    const ctx = auditContext.getStore();
    const targetLabel = (e.label ?? (await this.labelOf(tx, e.target)))?.slice(0, 200) ?? null;
    await tx.adminAuditLog.create({
      data: {
        adminId: who.id,
        action: e.action,
        targetType: e.target?.type ?? null,
        targetId: e.target?.id.slice(0, 100) ?? null,
        targetLabel,
        summary,
        ip: who.ip?.slice(0, 45) ?? null,
        requestId: ctx?.requestId ?? null,
        userAgent: ctx?.userAgent ?? null,
      },
    });
    this.log.log(
      `admin ${who.username} ${e.action} ${JSON.stringify(e.target?.id ?? '')}${summary ? ` ${JSON.stringify(summary)}` : ''}`,
    );
  }

  /**
   * 대상 id → 사람이 읽는 이름. 기록을 남길 때 한 번 찾아 두면 대상이 나중에 지워지거나 이름이 바뀌어도 기록은 그대로 읽힌다.
   * 이메일은 마스킹한다 (감사 기록을 보는 사람에게 전체 이메일까지 보일 필요는 없다). 사진 칸은 읽지 않게 select로만 읽는다.
   * 못 찾으면(이미 지워짐·형식이 다른 id) null: 기록 자체를 막지 않는다
   */
  private async labelOf(tx: Tx, target: AuditEntry['target']): Promise<string | null> {
    if (!target) return null;
    const id = target.id;
    try {
      switch (target.type) {
        case 'user': {
          const u = await tx.user.findUnique({
            where: { publicId: id },
            select: { name: true, email: true },
          });
          return u ? `${u.name} (${maskEmail(u.email)})` : null;
        }
        case 'workspace':
          return (
            (await tx.workspace.findUnique({ where: { publicId: id }, select: { name: true } }))
              ?.name ?? null
          );
        case 'notice':
          return (
            (await tx.siteNotice.findUnique({ where: { publicId: id }, select: { title: true } }))
              ?.title ?? null
          );
        case 'ai_model':
          return (
            (await tx.aiModel.findUnique({ where: { publicId: id }, select: { label: true } }))
              ?.label ?? null
          );
        case 'admin': {
          // 로그인 실패는 없는 계정이면 가린 아이디(ab***)가 대상 id로 온다: 그대로 보인다
          if (id.length !== 26) return id;
          const a = await tx.adminUser.findUnique({
            where: { publicId: id },
            select: { name: true, username: true },
          });
          return a ? `${a.name} (${a.username})` : null;
        }
        default:
          return null;
      }
    } catch {
      return null;
    }
  }

  /** 도메인 서비스가 끝난 바로 뒤에 남긴다 (위 [같은 트랜잭션…]). 실패해도 요청은 성공으로 둔다 */
  async record(who: AuditWho, e: AuditEntry): Promise<void> {
    try {
      await this.write(this.prisma, who, e);
    } catch (err) {
      this.log.error(
        `감사 기록을 남기지 못했어요: ${who.username} ${e.action} ${JSON.stringify(e.target?.id ?? '')} (${String(err)})`,
      );
    }
  }

  /**
   * GET /api/audit/access  관리자 조회 기록 (admin-access-log.interceptor.ts) 최근 순.
   * adminId = 관리자 id(public), action = read·download·write 정확히, target = 경로의 :id이거나 응답에 그 사용자가 담긴 행
   */
  async accessList(q: AuditQuery) {
    const adminId = q.adminId ? await this.adminIdOf(q.adminId) : undefined;
    const where: Prisma.AdminAccessLogWhereInput = {
      adminId,
      action: q.action || undefined,
      ip: q.ip ? { startsWith: escapeLike(q.ip) } : undefined,
      createdAt: kstRange(q.from, q.to),
      ...(q.target
        ? { OR: [{ targetId: q.target }, { subjects: { array_contains: [q.target] } }] }
        : {}),
    };
    const [rows, total] = await Promise.all([
      this.prisma.adminAccessLog.findMany({
        where,
        orderBy: { id: 'desc' },
        skip: (q.page - 1) * q.size,
        take: q.size,
        include: { admin: { select: { publicId: true, username: true, name: true } } },
      }),
      this.prisma.adminAccessLog.count({ where }),
    ]);
    return {
      items: rows.map((r) => ({
        id: r.id.toString(),
        createdAt: r.createdAt.toISOString(),
        admin: { id: r.admin.publicId, username: r.admin.username, name: r.admin.name },
        action: r.action,
        method: r.method,
        path: r.path,
        targetId: r.targetId,
        query: r.query,
        subjects: (r.subjects as string[] | null) ?? [],
        status: r.status,
        ip: r.ip,
      })),
      page: q.page,
      size: q.size,
      total,
    };
  }

  private async adminIdOf(publicId: string): Promise<bigint> {
    const a = await this.prisma.adminUser.findUnique({ where: { publicId } });
    if (!a) throw new AppException('NOT_FOUND', '관리자 계정을 찾을 수 없어요.');
    return a.id;
  }

  /** GET /api/audit  최근 순. adminId = 관리자 id(public), action = 앞부분 일치(예: 'order.'), target = 대상 id 정확히 */
  async list(q: AuditQuery) {
    let adminId: bigint | undefined;
    if (q.adminId) {
      const a = await this.prisma.adminUser.findUnique({ where: { publicId: q.adminId } });
      if (!a) throw new AppException('NOT_FOUND', '관리자 계정을 찾을 수 없어요.');
      adminId = a.id;
    }
    const and: Prisma.AdminAuditLogWhereInput[] = [
      {
        adminId,
        // %·_를 글자 그대로 (like-pattern.ts): 'user_'가 'users…'까지 찾지 않게
        action: q.action ? { startsWith: escapeLike(q.action) } : undefined,
        targetId: q.target || undefined,
        ip: q.ip ? { startsWith: escapeLike(q.ip) } : undefined,
        createdAt: kstRange(q.from, q.to),
      },
    ];
    if (q.result === 'fail') and.push({ action: { endsWith: '.fail' } });
    if (q.result === 'ok') and.push({ NOT: { action: { endsWith: '.fail' } } });
    // 요약(JSON) 글자 검색: Prisma는 JSON 칸 전체 부분 일치가 없어 DB에서 맞는 id만 먼저 고른다 (최근 1,000건까지).
    //   shortcut: 1,000건을 넘는 옛 기록은 내용 검색에 안 걸린다, 기록이 많이 쌓이면 전문 검색 색인을 둔다
    if (q.q) {
      const like = `%${escapeLike(q.q)}%`;
      const ids = await this.prisma.$queryRaw<{ id: bigint }[]>`
        SELECT id FROM admin_audit_logs
        WHERE CAST(summary AS CHAR) LIKE ${like} OR target_id LIKE ${like}
        ORDER BY id DESC LIMIT 1000`;
      and.push({ id: { in: ids.map((r) => r.id) } });
    }
    const where: Prisma.AdminAuditLogWhereInput = { AND: and };
    const [rows, total] = await Promise.all([
      this.prisma.adminAuditLog.findMany({
        where,
        orderBy: { id: 'desc' },
        skip: (q.page - 1) * q.size,
        take: q.size,
        include: { admin: { select: { publicId: true, username: true, name: true } } },
      }),
      this.prisma.adminAuditLog.count({ where }),
    ]);
    // 이름을 남기기 전에 쌓인 옛 기록은 targetLabel이 비어 있다. 이 표는 쌓기만 하므로(UPDATE 없음) 행을 고치지 않고
    // 보여 줄 때 지금 이름을 찾아 붙인다 (한 쪽 크기만큼이라 가볍다). 대상이 이미 지워졌으면 그대로 비어 id만 보인다.
    const labels = await Promise.all(
      rows.map((r) =>
        r.targetLabel || !r.targetType || !r.targetId
          ? Promise.resolve(r.targetLabel)
          : this.labelOf(this.prisma, {
              type: r.targetType,
              id: r.targetId,
            }),
      ),
    );
    return {
      items: rows.map((r, i) => ({
        id: r.id.toString(),
        createdAt: r.createdAt.toISOString(),
        admin: r.admin
          ? { id: r.admin.publicId, username: r.admin.username, name: r.admin.name }
          : null,
        action: r.action,
        targetType: r.targetType,
        targetId: r.targetId,
        targetLabel: labels[i],
        summary: r.summary,
        ip: r.ip,
        requestId: r.requestId,
        userAgent: r.userAgent,
      })),
      page: q.page,
      size: q.size,
      total,
    };
  }
}
