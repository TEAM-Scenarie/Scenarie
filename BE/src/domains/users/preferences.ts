// 개인화 설정 (users.preferences JSON 열). GET·PATCH /me/preferences와, 알림 메일을 보내기 전 확인(wantsEmail)이 이 파일을 쓴다.
//
// [왜 서버에 두나]
//   브라우저에만 두면 웹·데스크톱 앱·폰이 저마다 다른 설정이 된다. 계정에 두면 어디서 들어와도 같다.
//   이메일 알림 설정은 서버가 메일을 보낼 때 읽어야 하므로 처음부터 서버에 있어야 한다.
//
// [저장 모양]
//   키 하나에 값 하나인 평평한 객체. 보낸 키만 바뀌고(PATCH), 저장하지 않은 키는 기본값이다.
//   읽을 때마다 readPreferences로 모르는 키·잘못된 값을 걸러 기본값으로 채운다. DB의 값이 예전 모양이거나 손으로 고쳐졌어도
//   API는 늘 아래 모양만 돌려주고, 새 키를 더해도 마이그레이션 없이 기본값으로 시작한다.
//
// [끌 수 있는 메일과 끌 수 없는 메일]
//   끌 수 있음: 시안 검토 요청·승인 취소(광고주), 광고주의 수령 결정(제작팀), 수령 확인 리마인더(광고주), AI 사용량 경고(관리자),
//               라이선스가 끝나 감·끝남 (대표, emailPlanReminders)
//   끌 수 없음: 가입 인증·비밀번호 재설정·이메일 변경·보안 알림(계정을 지키는 메일), 초대(받는 사람이 아직 계정이 없을 수 있다),
//               납품 도착·자동 수령 확정 안내(수령 기한이 걸린 계약성 안내), 주문 취소·환불(돈이 오가는 안내),
//               구독 결제 예정(정기결제 사전 고지)·결제됨(영수증)·결제 실패·구독 만료·해지 (돈이 나가거나 나가지 않은 사실과 증빙,
//               billing/billing-notice.rules.ts [끌 수 있는 메일])

export const PREFERENCE_CHOICES = {
  theme: ['system', 'light', 'dark'], // system = 기기 설정을 따른다
  text: ['sm', 'md', 'lg', 'xl'], // 글자 크기
  motion: ['system', 'reduce'], // reduce = 기기 설정과 상관없이 움직임을 줄인다
  clock: ['24', '12'], // 시간 표시: 15:05 / 오후 3:05
  weekStart: ['mon', 'sun'], // 달력이 시작하는 요일
  start: ['home', 'projects'], // 앱을 열면 처음 보일 화면
} as const;

type Choice<K extends keyof typeof PREFERENCE_CHOICES> = (typeof PREFERENCE_CHOICES)[K][number];

export interface UserPreferences {
  theme: Choice<'theme'>;
  text: Choice<'text'>;
  motion: Choice<'motion'>;
  /** 링크에 늘 밑줄 */
  underline: boolean;
  clock: Choice<'clock'>;
  weekStart: Choice<'weekStart'>;
  start: Choice<'start'>;
  /** 넓은 화면 오른쪽 정보 칸(한눈에 보기·마감·최근 소식) */
  wing: boolean;
  /** 메일: 새 시안 검토 요청·시안 승인 취소 (광고주가 받는다) */
  emailReviewRequests: boolean;
  /** 메일: 광고주의 수령 확인·수정 요청 (제작팀이 받는다) */
  emailDeliveryDecisions: boolean;
  /** 메일: 수령 확인 리마인더 (광고주가 받는다) */
  emailDeliveryReminders: boolean;
  /** 메일: 라이선스가 곧 끝나요·끝났어요 (대표가 받는다. 결제·구독 메일은 끌 수 없다) */
  emailPlanReminders: boolean;
  /**
   * 알림을 끈 프로젝트(public id). 프로젝트 설정 > 알림에서 켜고 끈다 (PUT /me/project-mutes/:pid).
   * 끄면 그 프로젝트 활동의 벨 알림을 만들지 않는다(notification.service.ts onActivity). 끌 수 없는 메일은 그대로 간다.
   * [왜 PATCH /me/preferences로 받지 않나] 배열을 통째로 보내면 두 기기에서 다른 프로젝트를 끌 때 한쪽이 지워진다:
   *   하나씩 더하고 빼는 주소를 따로 두고, 읽는 모양만 여기서 함께 준다
   */
  mutedProjects: string[];
  /**
   * 작업실별 알림 단계 (작업실 public id → MENTIONS | MUTE). 없는 작업실은 ALL. PUT /workspaces/:wid/notification-setting.
   * ALL = 모두, MENTIONS = 나를 콕 집은 알림만(notification-audience.ts passesWorkspaceLevel), MUTE = 벨 알림 없음.
   * [왜 ALL은 저장하지 않나] 기본값이라 저장하면 JSON 열만 커진다. 바꿀 때 지운다
   * mutedProjects와 같은 이유로 PATCH /me/preferences로는 받지 않는다 (하나씩 바꾸는 주소를 따로 둔다)
   */
  workspaceNotify: Record<string, WorkspaceNotifyLevel>;
}

export const WORKSPACE_NOTIFY_LEVELS = ['ALL', 'MENTIONS', 'MUTE'] as const;
export type WorkspaceNotifyLevel = (typeof WORKSPACE_NOTIFY_LEVELS)[number];
/** 알림 단계를 따로 둘 수 있는 작업실 수 (mutedProjects와 같은 이유로 상한을 둔다) */
export const WORKSPACE_NOTIFY_MAX = 200;

export const DEFAULT_PREFERENCES: UserPreferences = {
  theme: 'system',
  text: 'md',
  motion: 'system',
  underline: false,
  clock: '24',
  weekStart: 'mon',
  start: 'home',
  wing: true,
  emailReviewRequests: true,
  emailDeliveryDecisions: true,
  emailDeliveryReminders: true,
  emailPlanReminders: true,
  mutedProjects: [],
  workspaceNotify: {},
};

/** 알림을 끌 수 있는 프로젝트 수 (JSON 열이 끝없이 커지지 않게. 사람이 손으로 끄는 수로는 넉넉하다) */
export const MUTED_PROJECTS_MAX = 200;
const PUBLIC_ID = /^[0-9A-Z]{26}$/;

export type EmailPreference =
  | 'emailReviewRequests'
  | 'emailDeliveryDecisions'
  | 'emailDeliveryReminders'
  | 'emailPlanReminders';

const BOOLEAN_KEYS = [
  'underline',
  'wing',
  'emailReviewRequests',
  'emailDeliveryDecisions',
  'emailDeliveryReminders',
  'emailPlanReminders',
] as const satisfies readonly (keyof UserPreferences)[];

/** 저장된 값(JSON 열, 무엇이든 올 수 있다)을 정해진 모양으로. 모르는 키는 버리고, 없거나 잘못된 값은 기본값 */
export function readPreferences(stored: unknown): UserPreferences {
  const raw =
    stored !== null && typeof stored === 'object' && !Array.isArray(stored)
      ? (stored as Record<string, unknown>)
      : {};
  const out: UserPreferences = { ...DEFAULT_PREFERENCES };
  for (const key of Object.keys(PREFERENCE_CHOICES) as (keyof typeof PREFERENCE_CHOICES)[]) {
    const value = raw[key];
    if ((PREFERENCE_CHOICES[key] as readonly unknown[]).includes(value))
      (out as unknown as Record<string, unknown>)[key] = value;
  }
  for (const key of BOOLEAN_KEYS) {
    if (typeof raw[key] === 'boolean') out[key] = raw[key];
  }
  const muted = raw.mutedProjects;
  out.mutedProjects = Array.isArray(muted)
    ? [
        ...new Set(muted.filter((v): v is string => typeof v === 'string' && PUBLIC_ID.test(v))),
      ].slice(0, MUTED_PROJECTS_MAX)
    : [];
  // ALL은 기본값이라 담지 않는다. 모양이 틀린 키·값은 버린다
  const ws = raw.workspaceNotify;
  out.workspaceNotify = {};
  if (ws !== null && typeof ws === 'object' && !Array.isArray(ws)) {
    for (const [id, level] of Object.entries(ws as Record<string, unknown>).slice(
      0,
      WORKSPACE_NOTIFY_MAX,
    ))
      if (PUBLIC_ID.test(id) && (level === 'MENTIONS' || level === 'MUTE'))
        out.workspaceNotify[id] = level;
  }
  return out;
}

/** 이 사람이 이 알림 메일을 받겠다고 했는가 (설정이 없으면 받는다) */
/** 이 작업실의 내 알림 단계 (없으면 ALL) */
export const workspaceNotifyLevel = (stored: unknown, workspaceId: string): WorkspaceNotifyLevel =>
  readPreferences(stored).workspaceNotify[workspaceId] ?? 'ALL';

export const wantsEmail = (stored: unknown, key: EmailPreference): boolean =>
  readPreferences(stored)[key];
