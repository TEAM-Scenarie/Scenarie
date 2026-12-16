import { AdminRole } from '../generated/prisma/client';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  ADMIN_ACTIONS,
  auditSummary,
  canDo,
  roleAllowed,
  sessionAlive,
  SESSION_ABSOLUTE_MS,
  SESSION_IDLE_MS,
} from './admin-policy';

describe('역할 표', () => {
  // 컨트롤러에 붙인 @Roles 값과 같은 묶음 (admin-policy.ts 표)
  const R: Record<string, AdminRole[] | undefined> = {
    overview: ['OPS', 'SUPPORT', 'FINANCE'],
    usersRead: ['OPS', 'SUPPORT', 'FINANCE'],
    userSessions: ['OPS', 'SUPPORT'],
    userSuspend: ['OPS'],
    workspacesRead: ['OPS', 'SUPPORT', 'FINANCE'],
    plansRead: ['OPS', 'FINANCE'],
    admins: undefined, // @Roles 없음 → OWNER만
  };
  const table: [AdminRole, string, boolean][] = [
    ['OWNER', 'admins', true],
    ['OPS', 'admins', false],
    ['SUPPORT', 'admins', false],
    ['FINANCE', 'admins', false],
    ['SUPPORT', 'userSessions', true],
    ['SUPPORT', 'userSuspend', false],
    ['OPS', 'userSuspend', true],
    ['FINANCE', 'usersRead', true],
    ['FINANCE', 'workspacesRead', true],
    ['FINANCE', 'plansRead', true],
    ['SUPPORT', 'plansRead', false],
    ['SUPPORT', 'overview', true],
  ];
  it.each(table)('%s → %s = %s', (role, key, ok) => {
    expect(roleAllowed(role, R[key])).toBe(ok);
  });
});

describe('쓰기 동작 표 (ADMIN_ACTIONS)', () => {
  it('SUPPORT는 세션 끊기·쪽지·신고 처리만, FINANCE는 환불·월 가격·돈 숫자만, OPS는 돈 말고 쓰기', () => {
    const can = (role: AdminRole) =>
      (Object.keys(ADMIN_ACTIONS) as (keyof typeof ADMIN_ACTIONS)[]).filter((a) => canDo(role, a));
    expect(can('SUPPORT')).toEqual(['userSessions', 'messages', 'reports']);
    expect(can('FINANCE')).toEqual(['planPrice', 'refunds', 'money', 'credits']);
    expect(can('OPS')).toEqual([
      'userSuspend',
      'userSessions',
      'workspaceUsage',
      'licenseGrant',
      'licenseRevoke',
      'planLimits',
      'codesWrite',
      'grantsRevoke',
      'shareLinksRevoke',
      'messages',
      'notices',
      'reports',
    ]);
    expect(can('OWNER')).toHaveLength(Object.keys(ADMIN_ACTIONS).length);
  });

  // 화면(FE2)이 단추를 숨기는 표와 같은지. 저장소에 FE2가 없으면(BE만 따로 받은 경우) 건너뛴다
  const fe = join(__dirname, '../../../FE2/src/admin/roles.ts');
  (existsSync(fe) ? it : it.skip)('FE2 src/admin/roles.ts의 표와 같다', () => {
    const text = readFileSync(fe, 'utf8');
    const body = /ADMIN_ACTIONS = (\{[\s\S]*?\}) as const/.exec(text)?.[1];
    expect(body).toBeDefined();
    expect(JSON.parse(body!)).toEqual(ADMIN_ACTIONS);
  });
});

describe('세션 수명', () => {
  const t0 = Date.UTC(2026, 10, 14, 0, 0, 0);
  const s = (lastSeenAgo: number, revoked = false) => ({
    expiresAt: new Date(t0 + SESSION_ABSOLUTE_MS),
    lastSeenAt: new Date(t0 - lastSeenAgo),
    revokedAt: revoked ? new Date(t0) : null,
  });
  it('1시간 안에 요청이 있었으면 살아 있다', () => {
    expect(sessionAlive(s(SESSION_IDLE_MS - 1000), t0)).toBe(true);
  });
  it('1시간 동안 요청이 없으면 끝난다', () => {
    expect(sessionAlive(s(SESSION_IDLE_MS), t0)).toBe(false);
  });
  it('계속 쓰고 있어도 12시간이 지나면 끝난다', () => {
    const late = t0 + SESSION_ABSOLUTE_MS;
    expect(sessionAlive({ ...s(0), lastSeenAt: new Date(late - 1000) }, late)).toBe(false);
    expect(sessionAlive({ ...s(0), lastSeenAt: new Date(late - 2000) }, late - 1)).toBe(true);
  });
  it('끊은 세션은 끝난다', () => {
    expect(sessionAlive(s(0, true), t0)).toBe(false);
  });
});

describe('감사 기록 요약', () => {
  it('비밀번호·2단계 인증·토큰·코드·키 칸은 깊이와 관계없이 뺀다', () => {
    const out = auditSummary({
      email: 'a@b.c',
      password: 'p',
      newPassword: 'p2',
      passwordHash: 'h',
      totpSecret: 's',
      otp: '123456',
      code: '654321',
      token: 't',
      challenge: 'c',
      nested: { sessionToken: 'x', role: 'OPS', keys: ['ABCDE'] },
      list: [{ secret: 'y', count: 2 }],
      id: 10n,
    });
    expect(out).toEqual({
      email: 'a@b.c',
      nested: { role: 'OPS' },
      list: [{ count: 2 }],
      id: '10',
    });
    const text = JSON.stringify(out);
    for (const s of ['"p"', 'p2', '123456', '654321', 'ABCDE', '"s"', '"t"', '"x"', '"y"']) {
      expect(text).not.toContain(s);
    }
  });
});
