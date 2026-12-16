// 관리자 조회 기록 (admin_access_logs). 관리자 서버의 로그인한 요청마다 한 행을 남긴다 (admin.module.ts 전역 인터셉터).
//
// [왜]  개인정보의 안전성 확보조치 기준 제8조: 개인정보처리시스템에 접속한 기록(누가·언제·어디서·누구의 정보를·무슨 일로)을 보관한다.
//   쓰기는 감사 기록(admin_audit_logs)에도 남지만, 사용자 목록·상세·결제 계정을 "본" 일은 여기에만 남는다.
// [무엇을 남기나]
//   admin_id·ip·시각, method·path(수행업무), target_id(경로의 :id), query(검색어·거르기), status(응답 상태),
//   subjects = 응답에 담긴 사용자 공개 ID (처리한 정보주체). 응답 JSON을 훑어 사용자를 가리키는 칸만 모은다 (collectSubjects).
//   action: CSV 같은 내려받기는 'download', GET이 아니면 'write', 나머지는 'read'.
// [기록이 실패하면]  요청은 그대로 끝내고 서버 로그에 오류를 크게 남긴다: 조회까지 막으면 DB가 잠깐 끊긴 동안 운영자가 아무것도 못 본다.
//   로그인 전 요청(@AdminPublic: 로그인·첫 관리자 만들기)은 누구인지 몰라 남기지 않는다 (로그인 성공·실패는 감사 기록에 남는다).
import { CallHandler, ExecutionContext, Injectable, Logger, NestInterceptor } from '@nestjs/common';
import { Prisma } from '../generated/prisma/client';
import { Observable, catchError, from, map, mergeMap, throwError } from 'rxjs';
import { PrismaService } from '../core/infra/prisma/prisma.service';
import type { AdminRequest } from './admin-auth.guard';

// 응답 하나에서 모으는 사용자 수의 상한 (목록 한 페이지는 100행이 넘지 않는다)
const MAX_SUBJECTS = 500;
// 공개 ID 모양 (대문자·숫자 26자). 다른 문자열(이름·이메일 등)을 사용자로 잘못 세지 않게
const PUBLIC_ID = /^[0-9A-Z]{26}$/;
// 값이 사용자 하나를 가리키는 칸 ({ id, name, email } 모양). 관리자 자신(admin)은 정보주체가 아니라 뺀다
const USER_REF_KEYS = new Set([
  'owner',
  'account',
  'user',
  'payer',
  'requestedBy',
  'confirmedBy',
  'approvedBy',
  'author',
  'invitee',
  'redeemedBy',
]);

/**
 * 응답에 담긴 사용자 공개 ID를 모은다.
 *   - 'userId' 칸의 값
 *   - USER_REF_KEYS 칸의 { id }
 *   - 사용자 목록·상세(/api/users…)는 바깥 행 자체가 사용자라 그 id
 */
export function collectSubjects(path: string, body: unknown): string[] {
  const found = new Set<string>();
  const add = (v: unknown) => {
    if (typeof v === 'string' && PUBLIC_ID.test(v) && found.size < MAX_SUBJECTS) found.add(v);
  };
  const walk = (node: unknown, depth: number): void => {
    if (depth > 8 || found.size >= MAX_SUBJECTS || node === null || typeof node !== 'object')
      return;
    if (Array.isArray(node)) {
      for (const x of node) walk(x, depth + 1);
      return;
    }
    for (const [k, v] of Object.entries(node)) {
      if (k === 'userId') add(v);
      else if (USER_REF_KEYS.has(k) && v && typeof v === 'object' && !Array.isArray(v)) {
        add((v as { id?: unknown }).id);
      }
      walk(v, depth + 1);
    }
  };
  // 응답 감싸기({ data, meta }, response.interceptor.ts)가 이 인터셉터 안쪽에서 돌 수도 있어 둘 다 받는다
  const payload = body && typeof body === 'object' && 'data' in body ? body.data : body;
  if (/^\/api\/users(\/|$)/.test(path) && payload && typeof payload === 'object') {
    // 목록이면({ items } 또는 감싼 배열) 각 행, 상세면 바깥 객체가 사용자다
    const items = Array.isArray(payload) ? payload : (payload as { items?: unknown }).items;
    for (const r of Array.isArray(items) ? items : [payload]) {
      add((r as { id?: unknown } | null)?.id);
    }
  }
  walk(body, 0);
  return [...found];
}

/** 수행업무 종류 */
export function accessAction(method: string, path: string): 'read' | 'download' | 'write' {
  if (/\.(csv|zip)$/i.test(path)) return 'download';
  return method === 'GET' || method === 'HEAD' ? 'read' : 'write';
}

@Injectable()
export class AdminAccessLogInterceptor implements NestInterceptor {
  private readonly logger = new Logger('AdminAccess');

  constructor(private readonly prisma: PrismaService) {}

  intercept(ctx: ExecutionContext, next: CallHandler): Observable<unknown> {
    const req = ctx.switchToHttp().getRequest<AdminRequest>();
    if (!req.admin) return next.handle();
    const record = (status: number, body: unknown) => this.record(req, status, body);
    return next.handle().pipe(
      // 기록을 남긴 뒤에 응답을 내보낸다 (기록 실패는 record 안에서 로그만 남긴다)
      mergeMap((body: unknown) => {
        const status = ctx.switchToHttp().getResponse<{ statusCode: number }>().statusCode;
        return from(record(status, body)).pipe(map(() => body));
      }),
      catchError((err: unknown) => {
        const status =
          typeof (err as { getStatus?: () => number }).getStatus === 'function'
            ? (err as { getStatus: () => number }).getStatus()
            : 500;
        return from(record(status, null)).pipe(mergeMap(() => throwError(() => err)));
      }),
    );
  }

  // 가드가 거절한 요청도 여기로 남긴다 (admin-auth.guard.ts). DB 오류는 안에서 잡아 던지지 않는다
  async record(req: AdminRequest, status: number, body: unknown): Promise<void> {
    const admin = req.admin!;
    const path = req.path.slice(0, 300);
    const params = Object.values(req.params ?? {});
    // 검색어가 아주 길어도 한 행이 커지지 않게, 2000자가 넘으면 앞부분만 글자로 남긴다
    const rawQuery = req.query && Object.keys(req.query).length ? JSON.stringify(req.query) : null;
    const query = rawQuery
      ? rawQuery.length <= 2000
        ? (JSON.parse(rawQuery) as Prisma.InputJsonValue)
        : { truncated: rawQuery.slice(0, 2000) }
      : undefined;
    const subjects = body ? collectSubjects(path, body) : [];
    try {
      await this.prisma.adminAccessLog.create({
        data: {
          adminId: admin.id,
          action: accessAction(req.method, path),
          method: req.method.slice(0, 8),
          path,
          targetId: typeof params[0] === 'string' ? params[0].slice(0, 100) : null,
          query,
          subjects: subjects.length ? subjects : undefined,
          status,
          ip: admin.ip?.slice(0, 45) ?? null,
        },
      });
    } catch (err) {
      this.logger.error(
        `관리자 조회 기록을 남기지 못했어요: ${admin.username} ${req.method} ${path} (${String(err)})`,
      );
    }
  }
}
