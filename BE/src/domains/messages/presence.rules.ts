// 슬랙식 접속 상태 규칙 (순수 함수, presence.rules.spec.ts). 저장·전파는 presence.service.ts.
//
// [세 가지 상태]
//   active  = 앱을 열고 최근에 움직였다 (보이는 탭이 활동 신호를 보냈다)
//   away    = 앱은 켜져 있는데 한동안 안 움직였거나 탭이 모두 가려졌다, 또는 직접 '자리 비움으로 설정'
//   offline = 신호가 끊겼다(탭을 다 닫음) 또는 '내 접속 상태 숨기기'
// [어떻게 아나]  화면(FE2 core/presence.ts)이 1분마다 신호(ping)를 보낸다. 보이고 최근 10분 안에 움직인 탭이면 idle=false, 아니면 idle=true.
//   서버는 Redis에 두 열쇠를 둔다: seen(어떤 신호든) · active(idle=false 신호). 둘 다 PING_TTL_SEC 뒤 사라진다.
//   active가 있으면 활동, seen만 있으면 자리 비움, 둘 다 없으면 오프라인 — 탭 여러 개 중 하나만 보여도 활동으로 남는다
//   (마지막 신호 하나만 두면 가려진 탭의 idle 신호가 보이는 탭의 활동을 덮었다).
// [상태 글·알림 일시 중지]  사람이 정한 값이라 DB(users)에 두고, 끝나는 시각이 지났으면 읽을 때 없는 것으로 본다(따로 지우는 작업이 없다).
import { kstDayStart, currentKstDate } from '../../core/common/utils/month';
import { codePointLength } from '../../core/common/utils/max-code-points';

export type PresenceState = 'active' | 'away' | 'offline';

/** 화면이 신호를 보내는 간격(60초)보다 넉넉히: 신호 하나를 놓쳐도 바로 오프라인으로 바뀌지 않게 */
export const PING_TTL_SEC = 150;
export const STATUS_TEXT_MAX = 60;
export const STATUS_EMOJI_MAX = 8; // 코드포인트 (가족·국기처럼 여러 글자로 된 이모지 하나까지)

/** Redis 두 열쇠 + 직접 정한 값 → 남에게 보이는 상태 */
export function presenceOf(input: {
  seen: boolean;
  active: boolean;
  awayManual: boolean;
  hidden: boolean;
}): PresenceState {
  if (input.hidden || !input.seen) return 'offline';
  if (input.awayManual || !input.active) return 'away';
  return 'active';
}

/** 아직 살아 있는 상태 글 (끝나는 시각이 지났거나 비었으면 null) */
export function liveStatus(
  s: { statusEmoji: string | null; statusText: string | null; statusClearAt: Date | null },
  now: Date,
): { emoji: string | null; text: string | null; clearAt: string | null } | null {
  if (!s.statusEmoji && !s.statusText) return null;
  if (s.statusClearAt && s.statusClearAt <= now) return null;
  return {
    emoji: s.statusEmoji,
    text: s.statusText,
    clearAt: s.statusClearAt?.toISOString() ?? null,
  };
}

/** 알림 일시 중지가 지금 켜져 있는지 */
export const dndOn = (until: Date | null, now: Date): boolean => !!until && until > now;

export type StatusClear = '30m' | '1h' | 'today' | 'week' | 'never' | 'custom';
export type DndFor = '30m' | '1h' | '2h' | 'tomorrow' | 'custom' | 'off';

/** 한국 시간 기준 그날 자정 (내일 0시) */
const kstEndOfToday = (now: Date) => kstDayStart(currentKstDate(now), 1);

/**
 * 상태 글이 지워질 시각. today = 오늘 자정(한국 시간), week = 이번 주 일요일이 끝나는 순간(다음 월요일 0시, 슬랙과 같게),
 * custom = 화면이 고른 시각(지금보다 뒤여야 한다), never = 지우지 않음(null). 잘못된 값이면 'error'
 */
export function clearAtFor(choice: StatusClear, now: Date, custom?: string): Date | null | 'error' {
  switch (choice) {
    case '30m':
      return new Date(now.getTime() + 30 * 60_000);
    case '1h':
      return new Date(now.getTime() + 60 * 60_000);
    case 'today':
      return kstEndOfToday(now);
    case 'week': {
      // 한국 시간 요일 (0=일). 일요일이면 그날 자정, 아니면 남은 날을 더한다
      const day = new Date(now.getTime() + 9 * 3_600_000).getUTCDay();
      return kstDayStart(currentKstDate(now), day === 0 ? 1 : 8 - day);
    }
    case 'never':
      return null;
    case 'custom':
      return futureOrError(custom, now);
  }
}

/** 알림 일시 중지가 끝나는 시각. tomorrow = 내일 오전 9시(한국 시간, 슬랙 '내일까지'와 같게). off = 끄기(null) */
export function dndUntilFor(choice: DndFor, now: Date, custom?: string): Date | null | 'error' {
  switch (choice) {
    case '30m':
      return new Date(now.getTime() + 30 * 60_000);
    case '1h':
      return new Date(now.getTime() + 60 * 60_000);
    case '2h':
      return new Date(now.getTime() + 2 * 60 * 60_000);
    case 'tomorrow':
      return new Date(kstEndOfToday(now).getTime() + 9 * 3_600_000);
    case 'custom':
      return futureOrError(custom, now);
    case 'off':
      return null;
  }
}

/** 화면이 고른 시각: 지금보다 뒤이고 1년 안이어야 한다 */
function futureOrError(iso: string | undefined, now: Date): Date | 'error' {
  const at = iso ? new Date(iso) : null;
  if (!at || Number.isNaN(at.getTime())) return 'error';
  if (at <= now || at.getTime() - now.getTime() > 366 * 86_400_000) return 'error';
  return at;
}

/** 상태 글·이모지 다듬기. 둘 다 비면 지우기. 너무 길면 오류 문장 */
export function cleanStatus(
  emoji: unknown,
  text: unknown,
): { emoji: string | null; text: string | null } | { error: string } {
  const e = typeof emoji === 'string' ? emoji.trim() : '';
  const t = typeof text === 'string' ? text.trim().replace(/\s+/g, ' ') : '';
  if (codePointLength(e) > STATUS_EMOJI_MAX) return { error: '이모지는 하나만 골라 주세요.' };
  if (codePointLength(t) > STATUS_TEXT_MAX)
    return { error: `상태 글은 ${STATUS_TEXT_MAX}자까지 쓸 수 있어요.` };
  return { emoji: e || null, text: t || null };
}
