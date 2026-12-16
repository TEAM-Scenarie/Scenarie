// 쓰기 단추를 내 역할로 숨기는 표. BE src/admin/admin-policy.ts ADMIN_ACTIONS를 그대로 옮긴 것이다
// (두 폴더라 import할 수 없어 옮겨 두고, BE admin-policy.spec.ts가 두 값이 같은지 본다: BE만 고치면 그 테스트가 실패한다).
// 아래 객체는 JSON 모양 그대로 둔다(키·값 모두 큰따옴표, 마지막 쉼표 없음): BE 테스트가 글자로 읽어 비교한다.
// 숨기는 것은 편의일 뿐이고 막는 것은 서버다 (session.ts와 같은 원칙).
import type { Role } from './session';

export const ADMIN_ACTIONS = {
  "userSuspend": ["OPS"],
  "userSessions": ["OPS", "SUPPORT"],
  "workspaceUsage": ["OPS"],
  "licenseGrant": ["OPS"],
  "licenseRevoke": ["OPS"],
  "planLimits": ["OPS"],
  "planPrice": ["FINANCE"],
  "codesWrite": ["OPS"],
  "grantsRevoke": ["OPS"],
  "refunds": ["FINANCE"],
  "money": ["FINANCE"],
  "credits": ["FINANCE"],
  "shareLinksRevoke": ["OPS"],
  "messages": ["OPS", "SUPPORT"],
  "notices": ["OPS"],
  "reports": ["OPS", "SUPPORT"]
} as const;

export type AdminAction = keyof typeof ADMIN_ACTIONS;

/** 이 역할이 이 동작을 할 수 있는지 (OWNER는 늘) */
export const can = (role: Role, action: AdminAction) => role === 'OWNER' || (ADMIN_ACTIONS[action] as readonly string[]).includes(role);
