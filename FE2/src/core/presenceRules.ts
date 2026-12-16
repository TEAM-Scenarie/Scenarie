// 접속 상태의 순수 판정·표시 함수와 고르기 목록 (presence.test.ts). 브라우저 API를 쓰지 않아 node --test로 바로 시험한다.
// 신호 보내기·읽기는 presence.ts (이 파일을 그대로 다시 내보낸다)
export type PresenceState = 'active' | 'away' | 'offline';
export type PresenceStatus = { emoji: string | null; text: string | null; clearAt: string | null } | null;
// dndUntil = 알림 일시 중지가 끝나는 시각 (켜져 있을 때만, POST /me/presence/lookup). 프로필 카드처럼 없는 곳도 있다
export type PresenceView = { state: PresenceState; status: PresenceStatus; dnd: boolean; dndUntil?: string | null };
export type MyPresence = { state: PresenceState; away: boolean; hidden: boolean; status: PresenceStatus; dndUntil: string | null };

export const PING_MS = 60_000;
export const IDLE_MS = 10 * 60_000;

/** 이 탭이 지금 '안 움직임'인지: 가려졌거나 마지막 입력에서 10분이 지났다 */
export const isIdle = (hidden: boolean, lastInput: number, now: number) => hidden || now - lastInput > IDLE_MS;

/** 점 옆에 읽어 줄 말 (화면 읽기·말풍선) */
export function presenceLabel(v: Pick<PresenceView, 'state' | 'dnd'> | undefined): string {
  if (!v) return '';
  const base = v.state === 'active' ? '활동 중' : v.state === 'away' ? '자리 비움' : '오프라인';
  return v.dnd ? `${base} · 알림 일시 중지` : base;
}

/** 상태 글 한 줄 ('🎬 촬영 중') */
export const statusLine = (s: PresenceStatus) => (s ? [s.emoji, s.text].filter(Boolean).join(' ') : '');

/** 상태 글 지우는 시각 고르기 (BE presence.rules.ts StatusClear) */
export const STATUS_CLEAR = [
  ['30m', '30분'],
  ['1h', '1시간'],
  ['today', '오늘'],
  ['week', '이번 주'],
  ['never', '지우지 않음'],
] as const;
export type StatusClear = (typeof STATUS_CLEAR)[number][0] | 'custom';

/** 알림 일시 중지 시간 (BE DndFor) */
export const DND_FOR = [
  ['30m', '30분'],
  ['1h', '1시간'],
  ['2h', '2시간'],
  ['tomorrow', '내일 오전 9시까지'],
] as const;
export type DndFor = (typeof DND_FOR)[number][0] | 'custom' | 'off';

/** 슬랙처럼 자주 쓰는 상태 (누르면 바로 채워진다) */
export const STATUS_PRESETS: { emoji: string; text: string; clear: StatusClear }[] = [
  { emoji: '🎬', text: '촬영 중', clear: 'today' },
  { emoji: '📅', text: '회의 중', clear: '1h' },
  { emoji: '🚗', text: '이동 중', clear: '30m' },
  { emoji: '🤒', text: '아파요', clear: 'today' },
  { emoji: '🌴', text: '휴가 중', clear: 'week' },
];

/** 알림 일시 중지가 지금 켜져 있는지 */
export const dndOn = (until: string | null, now = Date.now()) => !!until && Date.parse(until) > now;


/**
 * 받은 상태들 중 가장 먼저 끝나는 상태 글(clearAt)·알림 일시 중지(dndUntil)까지 남은 ms (R8). 없으면 null.
 * usePresence가 그 시각에 맞춰 한 번 더 묻는다: 1분 주기만으로는 '회의 중'이 끝난 뒤 최대 1분 동안 남아 보였다
 */
export function nextExpiry(map: Record<string, Pick<PresenceView, 'status' | 'dndUntil'>>, now = Date.now()): number | null {
  let soonest = Infinity;
  for (const v of Object.values(map))
    for (const at of [v.status?.clearAt, v.dndUntil]) {
      const t = at ? Date.parse(at) : NaN;
      if (t > now && t < soonest) soonest = t;
    }
  return soonest === Infinity ? null : soonest - now;
}
