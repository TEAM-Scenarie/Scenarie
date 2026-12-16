// 로그인한 관리자와 역할. 어느 화면을 보일지는 서버의 역할 표(BE src/admin/admin-policy.ts)와 같게 둔다.
// 화면에서 숨기는 것은 편의일 뿐이고 막는 것은 서버다: 메뉴를 숨겨도 주소로 들어가면 서버가 403 '권한이 없어요'를 보낸다.
import { createContext, useContext } from 'react';

export type Role = 'OWNER' | 'OPS' | 'SUPPORT' | 'FINANCE';
// username = 로그인 아이디, email = 연락용(선택). 관리자 웹은 메일을 보내지 않아 로그인은 아이디로 한다 (BE admin-auth.service.ts)
export type Me = { id: string; username: string; email: string | null; name: string; role: Role; totpEnabled: boolean; mustChangePassword: boolean };

export const ROLE_LABEL: Record<Role, string> = { OWNER: '소유자', OPS: '운영', SUPPORT: '지원', FINANCE: '재무' };
export const ROLES = Object.keys(ROLE_LABEL) as Role[];
/** 역할마다 할 수 있는 일 한 줄 (관리자 만들기 창의 도움말) */
export const ROLE_HELP: Record<Role, string> = {
  OWNER: '전체 기능 및 관리자 계정·감사 기록 관리',
  OPS: '사용자·작업실·라이선스·요금제·코드 관리, 오류 보기',
  SUPPORT: '사용자·작업실·코드·오류 보기, 사용자 세션 끊기',
  FINANCE: '결제(구독·환불), 요금제 월 가격, 사용자·작업실 보기',
};

/** 화면(메뉴)마다 OWNER 말고 볼 수 있는 역할. OWNER는 늘 본다 */
export const PAGE_ROLES: Record<string, Role[]> = {
  overview: ['OPS', 'SUPPORT', 'FINANCE'],
  users: ['OPS', 'SUPPORT', 'FINANCE'], // FINANCE: 계정 요금제(구독·청구서·라이선스)가 사용자 상세에 있다
  workspaces: ['OPS', 'SUPPORT', 'FINANCE'],
  codes: ['OPS', 'SUPPORT'],
  plans: ['OPS', 'FINANCE'],
  billing: ['FINANCE'],
  errors: ['OPS', 'SUPPORT'],
  shares: ['OPS', 'SUPPORT'],
  emergency: ['OPS', 'SUPPORT', 'FINANCE'], // 모두 상태를 본다 (켜고 끄기는 소유자만)
  notices: ['OPS'],
  admins: [],
  audit: [],
};

export const canSee = (role: Role, page: string) => role === 'OWNER' || (PAGE_ROLES[page] ?? []).includes(role);

export const MeContext = createContext<Me | null>(null);
export const useMe = () => useContext(MeContext)!;
