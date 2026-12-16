// 관리자 서버의 규칙 모음 (상태 없는 순수 함수·데코레이터): 역할, 세션 수명, 감사 기록 요약 거르기.
// 가드(admin-auth.guard.ts)·서비스(admin-auth.service.ts, admin-audit.service.ts)가 쓰고, 단위 테스트(admin-policy.spec.ts)가 본다.
import { SetMetadata } from '@nestjs/common';
import { AdminRole } from '../generated/prisma/client';

// ---------- 역할 ----------
//
// [표] 엔드포인트마다 @Roles(...)로 OWNER 말고 누가 더 쓸 수 있는지 적는다. OWNER는 늘 된다.
//   @Roles가 없는 엔드포인트는 OWNER만 (기본은 막기: 새 엔드포인트를 만들고 깜빡해도 넓게 열리지 않게)
//
//   화면·동작                          OWNER  OPS  SUPPORT  FINANCE
//   개요                                 O     O      O        O     (숫자 요약뿐이라 모두. OPS는 명세에 없지만 첫 화면이라 넣었다)
//   사용자 보기                           O     O      O        O     (재무도: 요금제·구독·청구서가 계정 단위라 사용자 상세에 있다)
//   사용자 세션 끊기                       O     O      O
//   사용자 정지·해제                       O     O
//   작업실 보기                           O     O      O        O
//   작업실 사용량·라이선스 켜기·끝내기        O     O
//   요금제 보기                           O     O               O
//   요금제 단가 바꾸기                      O     O
//   요금제 월 가격 바꾸기                    O                     O     (돈이라 재무. 운영은 보기만)
//   구독·청구서 보기, 환불                   O                     O     (관리자 화면 '결제', admin-billing.controller.ts)
//   코드·등록 기록 보기 (CSV 포함)          O     O      O
//   코드 만들기·막기, 혜택 거두기            O     O
//   오류 보기                             O     O      O
//   공유 링크 보기                         O     O      O
//   공유 링크 거두기                        O     O
//   사용자에게 쪽지 보내기                   O     O      O
//   관리자 공지 쓰기                        O     O
//   긴급 설정(운영 스위치) 켜고 끄기          O                           (보기는 모두: 개요 머리 표시)
//   탈퇴한 사람의 결제 기록 보기             O                     O
//   관리자 계정 관리·감사 기록·조회 기록       O
export const ADMIN_ROLES = [
  'OWNER',
  'OPS',
  'SUPPORT',
  'FINANCE',
] as const satisfies readonly AdminRole[];
export const ROLES_KEY = 'adminRoles';
export const PUBLIC_KEY = 'adminPublic';
export const PENDING_KEY = 'adminPending';

/** OWNER 말고 이 엔드포인트를 쓸 수 있는 역할 (위 표) */
export const Roles = (...roles: AdminRole[]) => SetMetadata(ROLES_KEY, roles);
/** 로그인 없이 부르는 엔드포인트 (로그인·코드 확인·첫 관리자 만들기). 접속 주소 확인과 x-requested-with는 그대로 */
export const AdminPublic = () => SetMetadata(PUBLIC_KEY, true);
/** 비밀번호 바꾸기·2단계 인증 등록 전에도 부를 수 있는 엔드포인트 (내 정보·로그아웃·비밀번호·2단계 인증 등록) */
export const AllowPending = () => SetMetadata(PENDING_KEY, true);

/**
 * 쓰기 동작(과 돈 숫자)마다 OWNER 말고 할 수 있는 역할 (위 표의 쓰기 줄). 서버는 @Can(동작)으로 막고,
 * 화면(FE2 src/admin/roles.ts ADMIN_ACTIONS)은 같은 값으로 할 수 없는 단추를 숨긴다.
 * [한곳에서 정하기]  두 저장소 칸이라 import로 나눌 수 없어 FE에 같은 값을 옮겨 두고, admin-policy.spec.ts가 두 파일의 값이 같은지 본다
 *   (여기만 고치면 테스트가 실패해 FE도 고치게 된다). 화면에서 숨기는 것은 편의이고 막는 것은 늘 서버다.
 *   credits: 계정 크레딧(원) 넣기·빼기. 돈과 같아 재무·소유자만 (admin.service.ts adjustCredit)
 *   money: 개요의 돈 숫자(MRR·결제 밀림·곧 끝나는 라이선스·이번 달 결제 합계). 다른 역할에는 null로 보낸다 (admin.service.ts overview)
 */
export const ADMIN_ACTIONS = {
  userSuspend: ['OPS'],
  userSessions: ['OPS', 'SUPPORT'],
  workspaceUsage: ['OPS'],
  licenseGrant: ['OPS'],
  licenseRevoke: ['OPS'],
  planLimits: ['OPS'],
  planPrice: ['FINANCE'],
  codesWrite: ['OPS'],
  grantsRevoke: ['OPS'],
  refunds: ['FINANCE'],
  money: ['FINANCE'],
  credits: ['FINANCE'],
  shareLinksRevoke: ['OPS'],
  messages: ['OPS', 'SUPPORT'],
  notices: ['OPS'],
  // 쪽지 신고 처리 (처리됨·기각·쪽지 숨기기). 신고 보기는 지원(SUPPORT)도 한다 (admin-reports.controller.ts)
  reports: ['OPS', 'SUPPORT'],
} as const satisfies Record<string, readonly AdminRole[]>;
export type AdminAction = keyof typeof ADMIN_ACTIONS;
/** 이 쓰기 동작을 할 수 있는 역할만 (ADMIN_ACTIONS) */
export const Can = (action: AdminAction) => Roles(...ADMIN_ACTIONS[action]);
/** 그 역할이 이 동작을 할 수 있는지 (화면 숨김과 같은 계산) */
export const canDo = (role: AdminRole, action: AdminAction): boolean =>
  roleAllowed(role, ADMIN_ACTIONS[action]);

/** 그 역할이 이 엔드포인트를 쓸 수 있는지. roles = @Roles 값 (없으면 undefined → OWNER만) */
export const roleAllowed = (role: AdminRole, roles: readonly AdminRole[] | undefined): boolean =>
  role === 'OWNER' || !!roles?.includes(role);

// ---------- 세션 ----------
//
// [12시간 / 1시간인 이유]  관리자 화면은 고객 데이터 전체를 다룬다. 사용자 앱(14일)과 달리 하루 근무 안에서만 이어지게(12시간),
//   자리를 비운 채 열어 둔 화면은 1시간 뒤 닫히게 한다. 마지막 접속 시각은 1분에 한 번만 DB에 적는다(요청마다 쓰기를 줄이려고),
//   그래서 실제 유휴 한도는 1시간에서 최대 1분까지 짧아질 수 있다.
export const ADMIN_COOKIE = 'scn_admin';
export const SESSION_ABSOLUTE_MS = 12 * 60 * 60 * 1000;
export const SESSION_IDLE_MS = 60 * 60 * 1000;
export const SESSION_TOUCH_MS = 60 * 1000;

export interface SessionTimes {
  expiresAt: Date;
  lastSeenAt: Date;
  revokedAt: Date | null;
}

/** 세션이 아직 살아 있는지: 끊기지 않았고, 12시간 전이고, 마지막 요청에서 1시간이 지나지 않았다 */
export const sessionAlive = (s: SessionTimes, now: number): boolean =>
  !s.revokedAt && now < s.expiresAt.getTime() && now - s.lastSeenAt.getTime() < SESSION_IDLE_MS;

// ---------- 감사 기록 요약 ----------
//
// 요약(summary)에는 바꾼 값만 짧게 남긴다. 비밀번호·2단계 인증 비밀값·코드·토큰·제품 키 글자는 절대 넣지 않는다:
// 감사 기록은 여러 운영자가 읽고 오래 남으므로, 여기에 비밀이 들어가면 그 비밀을 읽을 수 있는 사람이 늘어난다.
// 부르는 쪽이 애초에 넣지 않지만, 실수로 넣어도 걸러지도록 이름이 비밀처럼 생긴 칸은 통째로 뺀다 (깊이와 관계없이).
const SECRET_FIELD = /pass|secret|totp|otp|token|challenge|cookie|^code$|^key$|^codes$|^keys$/i;

export function auditSummary(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(auditSummary);
  if (value && typeof value === 'object' && !(value instanceof Date)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (SECRET_FIELD.test(k) || v === undefined) continue;
      out[k] = typeof v === 'bigint' ? v.toString() : auditSummary(v);
    }
    return out;
  }
  return typeof value === 'bigint' ? value.toString() : value;
}
