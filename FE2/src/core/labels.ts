import type { Role, Status } from './api';
import { daysBetween, todayKST } from './kstDate';
import { getPrefs } from './prefs';

/** 프로젝트가 지나가는 여덟 단계. 어린이도 읽을 수 있는 말로 */
// short·clientShort: 목록 한 줄(작업실 홈 '지금 할 일')에 쓰는 짧은 할 일. 긴 문장(todo·clientTodo)은 도움말·프로젝트 화면 단계 상자가 쓴다
export const STEPS: { status: Status; name: string; todo: string; clientTodo: string; short: string; clientShort: string }[] = [
  { status: 'DRAFT', name: '준비', todo: '무엇을 찍을지 정하는 단계예요. 브리프를 쓰고 브리프 단계로 넘겨 주세요.', clientTodo: '제작팀이 준비하고 있어요.', short: '브리프를 써 주세요', clientShort: '제작팀이 준비하고 있어요' },
  { status: 'BRIEFING', name: '브리프', todo: '제품, 분위기, 받을 결과물을 브리프에 적어 주세요.', clientTodo: '제작팀이 브리프를 쓰고 있어요. 다 되면 읽고 확인해 주세요.', short: '브리프를 채워 주세요', clientShort: '브리프를 확인해 주세요' },
  { status: 'DRAFTING', name: '시안 만들기', todo: 'AI로 시안 사진을 만들어 보고, 좋은 것을 광고주에게 보여 주세요.', clientTodo: '제작팀이 시안을 만들고 있어요.', short: '시안을 만들어 주세요', clientShort: '시안을 만드는 중이에요' },
  { status: 'REVIEW', name: '광고주 검토', todo: '광고주가 시안을 보고 있어요. 답을 기다려요.', clientTodo: '시안을 보고 승인하거나 고칠 점을 알려 주세요.', short: '광고주 답을 기다려요', clientShort: '시안을 골라 주세요' },
  { status: 'APPROVED', name: '승인', todo: '광고주가 시안을 골랐어요. 촬영을 시작하세요.', clientTodo: '승인해 주셨어요. 이제 촬영을 시작해요.', short: '촬영을 시작해 주세요', clientShort: '촬영을 시작해요' },
  { status: 'PRODUCTION', name: '촬영·제작', todo: '찍은 결과물을 납품 탭에 올리고 보내 주세요.', clientTodo: '제작팀이 촬영하고 있어요.', short: '결과물을 납품해 주세요', clientShort: '촬영하고 있어요' },
  // 납품 단계의 실제 할 일은 마지막 회차 상태에 따라 갈린다 (프로젝트 화면 Journey가 회차 목록으로 바꿔 쓴다). 여기 문장은 회차를 모를 때(도움말·불러오는 중)의 일반 안내
  { status: 'DELIVERED', name: '납품', todo: '결과물을 광고주에게 보냈어요. 광고주의 답을 기다려요.', clientTodo: '결과물을 보고 받을지 고칠지 알려 주세요.', short: '광고주 확인을 기다려요', clientShort: '결과물을 확인해 주세요' },
  { status: 'CLOSED', name: '끝', todo: '프로젝트가 끝났어요. 이제 읽기만 할 수 있어요.', clientTodo: '프로젝트가 끝났어요. 함께해 주셔서 고마워요.', short: '끝난 프로젝트예요', clientShort: '끝난 프로젝트예요' },
];

export const stepOf = (s: Status) => STEPS.findIndex((x) => x.status === s);

/** 단계 묶음별 색: 금색 곁의 따뜻한 네 톤 (준비·브리프 꿀, 시안·검토 점토, 승인·촬영 올리브, 납품·끝 돌) */
export type Tint = 'honey' | 'clay' | 'olive' | 'stone';
export const tintOf = (s: Status): Tint => (['honey', 'clay', 'olive', 'stone'] as const)[Math.floor(Math.max(0, stepOf(s)) / 2)];
export const stepName = (s: Status) => STEPS[stepOf(s)]?.name ?? s;

// 광고주가 움직일 차례인 단계 (시안 승인). status만으로 알 수 있어 목록 줄(프로젝트 목록·왼쪽 목록)에서 바로 '내 차례'를 단다.
// 브리프 단계는 넣지 않는다: 팀이 아직 브리프를 안 썼거나 광고주가 이미 확인했어도 같은 BRIEFING이라, 할 일 없는 '내 차례'가 뜬다
// (목록 응답에는 브리프 확인 여부가 없다). 납품(DELIVERED)도 같은 까닭으로 뺀다: 광고주가 이미 받거나 고쳐 달라고 답했어도 단계는 그대로라
// 거짓 '내 차례'가 남는다. shortcut: 목록 응답에 SENT 회차 여부(awaitingClient)가 없어 납품 차례는 목록에 못 단다, BE가 그 값을 주면 다시 넣는다
export const CLIENT_TURN: Status[] = ['REVIEW'];

export const ROLE: Record<Role | 'CLIENT' | 'ASSIGNEE', string> = {
  OWNER: '대표',
  MANAGER: '관리자',
  MEMBER: '팀원',
  CLIENT: '광고주',
  ASSIGNEE: '담당자',
};

export const ROLE_HELP: Record<'MANAGER' | 'MEMBER', string> = {
  MANAGER: '프로젝트를 만들고 사람을 초대할 수 있어요.',
  MEMBER: '맡은 프로젝트만 보고 일할 수 있어요.',
};

/** "2026-11-08" → "11월 8일" (올해가 아니면 연도도) */
export function day(iso: string | null | undefined): string {
  if (!iso) return '정하지 않음';
  const d = new Date(iso.length === 10 ? `${iso}T00:00:00` : iso);
  const sameYear = d.getFullYear() === new Date().getFullYear();
  return `${sameYear ? '' : `${d.getFullYear()}년 `}${d.getMonth() + 1}월 ${d.getDate()}일`;
}

/** 날짜와 시각. 시각은 설정의 시간 표시(15:05 / 오후 3:05)를 따른다 */
export function dayTime(iso: string): string {
  const d = new Date(iso);
  const h = d.getHours();
  const m = String(d.getMinutes()).padStart(2, '0');
  const time = getPrefs().clock === '12' ? `${h < 12 ? '오전' : '오후'} ${h % 12 || 12}:${m}` : `${String(h).padStart(2, '0')}:${m}`;
  return `${day(iso)} ${time}`;
}

/** 마감(날짜만, "2026-11-08")까지 남은 날 수. 지났으면 음수 */
export function daysLeft(iso: string): number {
  // 한국 날짜 기준 (서버 overdue·홈 띠와 같은 날짜, core/kstDate.ts)
  return daysBetween(todayKST(), iso);
}

/** 마감까지 남은 날 ("3일 남음", "오늘 마감", "2일 지남") */
export function dueIn(iso: string | null): string | null {
  if (!iso) return null;
  const diff = daysLeft(iso);
  if (diff === 0) return '오늘 마감';
  return diff > 0 ? `${diff}일 남음` : `${-diff}일 지남`;
}

export const won = (n: number) => `${n.toLocaleString('ko-KR')}원`;
/** 크레딧 금액: 소수점 아래(장당 단가가 소수라 생기는 0.94원 같은 끝수)는 반올림해 원 단위로만 보인다 */
export const wonWhole = (n: number) => won(Math.round(n));

/** 이번 주 기본 제공 크레딧 (BE WeeklyCredit). 매주 수요일 12시(한국 시간)에 limitKrw로 처음부터 */
export type WeeklyCredit = { limitKrw: number; remainingKrw: number; resetsAt: string };
export const weeklyLine = (w: WeeklyCredit) => `이번 주 무료 크레딧 ${wonWhole(w.remainingKrw)} 남음 · 수요일 12시 초기화`;


export const bytes = (n: number) =>
  // 숫자와 단위 사이는 줄바꿈 안 되는 빈칸: 좁은 칸에서 '16 / KB'처럼 둘로 쪼개지지 않게
  n < 1024 * 1024 ? `${Math.max(1, Math.round(n / 1024))}\u00a0KB` : `${(n / 1024 / 1024).toFixed(1)}\u00a0MB`;

/**
 * 코드 혜택 (BE domains/redeem-codes/benefit.rules.ts와 같은 규칙). 코드 하나에 혜택 1~3개(같은 종류는 하나), 숫자는 운영자가 정한다.
 * label은 BE가 같이 보내지만, 관리자 화면의 만들기 미리보기처럼 아직 서버에 없는 혜택도 같은 문장으로 보이려고 여기서도 만든다
 */
export type BenefitType = 'FREE_IMAGES' | 'PRICE_DISCOUNT' | 'CREDIT';
export type Benefit = { type: BenefitType; amount: number; months: number | null; label: string };
export const benefitLabel = (b: { type: BenefitType; amount: number; months: number | null }) =>
  b.type === 'FREE_IMAGES' ? `무료 AI 시안 ${b.amount}장` : b.type === 'CREDIT' ? `크레딧 ${b.amount.toLocaleString('ko-KR')}원` : `단가 ${b.amount}% 할인 · ${b.months}개월`;
/** 계정 라이선스의 판 (프로모션 코드는 null). 순서는 PRO → MAX → ENTERPRISE, 라이선스가 없으면 FREE (BE license.rules.ts).
 *  판이 바꾸는 단가·기본 제공 크레딧은 운영자가 판별로 정한다 (BE plan_entitlements, 관리자 화면 '요금제') */
export type Edition = 'PRO' | 'MAX' | 'ENTERPRISE';
export const EDITION: Record<Edition, string> = { PRO: 'PRO', MAX: 'MAX', ENTERPRISE: 'ENTERPRISE' };
/** 판 이름 + 조사. 판 이름은 셋뿐이라 받침을 미리 적어 둔다 ('PRO를'·'MAX를'·'ENTERPRISE를') */
export const EDITION_OBJ: Record<Edition, string> = { PRO: 'PRO를', MAX: 'MAX를', ENTERPRISE: 'ENTERPRISE를' };
export const EDITION_SUBJ: Record<Edition, string> = { PRO: 'PRO가', MAX: 'MAX가', ENTERPRISE: 'ENTERPRISE가' };
/** 제품 키의 라이선스 기간 (BE license.rules.ts Period) */
export type Period = { value: number; unit: 'day' | 'month' };
export const periodLabel = (p: Period) => (p.unit === 'day' ? `${p.value}일` : `${p.value}개월`);
/** 작업실 라이선스 (GET /workspaces/:wid/license의 current). active: false = 마지막으로 끝난 것 */
export type License = { edition: Edition; startsAt: string; endsAt: string; active: boolean };
/** "2027년 11월 13일" (라이선스 끝처럼 해가 바뀌는 날짜는 늘 연도까지) */
export const fullDay = (iso: string) => {
  const d = new Date(iso);
  return `${d.getFullYear()}년 ${d.getMonth() + 1}월 ${d.getDate()}일`;
};
/** "2027.11.13" (배지처럼 좁은 곳) */
export const dotDay = (iso: string) => {
  const d = new Date(iso);
  return `${d.getFullYear()}.${String(d.getMonth() + 1).padStart(2, '0')}.${String(d.getDate()).padStart(2, '0')}`;
};
/** 라이선스 배지 글: 'PRO · 2027.11.13까지' / 'FREE' (라이선스가 없거나 끝났으면 FREE) */
export const licenseText = (l: License | null) => (!l?.active ? 'FREE' : `${EDITION[l.edition]} · ${dotDay(l.endsAt)}까지`);
/** 작업실이 받은 혜택 하나 (GET /workspaces/:wid/benefits, 관리자 등록 기록의 grants) */
export type Grant = Benefit & {
  id: string;
  edition: Edition | null; // 어느 판의 제품 키에서 왔는지
  remaining: number | null; // 무료 장수만: 남은 장수
  startsAt: string;
  endsAt: string | null; // 기간 혜택이 끝나는 순간 (이 시각부터 효과 없음)
  revokedAt: string | null;
  status: 'active' | 'used_up' | 'expired' | 'revoked';
  code: string;
  redeemedAt: string;
  redeemedBy: string;
};
export const GRANT_STATUS: Record<Grant['status'], string> = { active: '사용 중', used_up: '소진', expired: '만료', revoked: '회수됨' };
/** 기간 혜택의 마지막 날 (endsAt은 다음 달 1일 0시라 하루 앞을 보여 준다: '1월 31일까지') */
export const lastDay = (endsAt: string) => day(new Date(new Date(endsAt).getTime() - 1).toISOString());
