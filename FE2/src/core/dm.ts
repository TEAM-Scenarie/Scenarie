// 사용자 사이 쪽지 (BE domains/messages). 화면 어디서든 쪽지 창을 여는 신호와, 순수 판정 함수(dm.test.ts).
// 쪽지 창(shell/Messages.tsx)은 사이드바에 하나만 있고, 사람 목록(팀·프로젝트 사람)의 '쪽지 보내기'는 이 신호로 그 창을 연다.
// 화면을 옮기지 않고 그 자리에 떠 있는 창으로 연다 (앱 규칙: 이동 대신 떠 있는 창, 나중 Electron 앱에서도 같다)

/** 쪽지 창 열기 신호. userId를 주면 그 사람과의 묶음을 연다, threadId면 그 묶음을 */
export const OPEN_DM_EVENT = 'scenarie:open-dm';
export type OpenDm = { userId?: string; threadId?: string; friends?: boolean }; // friends: 친구 화면으로 (단축키 Ctrl+Shift+F)
export const openDm = (target: OpenDm = {}) => window.dispatchEvent(new CustomEvent<OpenDm>(OPEN_DM_EVENT, { detail: target }));

/** BE message.rules.ts MESSAGE_MAX와 같은 값 (코드포인트) */
export const DM_MAX = 2000;
/** 글자 수 (이모지·한글 조합을 한 글자로: 서버와 같은 코드포인트 기준) */
export const dmLength = (s: string) => [...s].length;

/**
 * 쪽지 입력칸의 Enter: 보내기인지. Shift+Enter는 줄바꿈, 한글 조합 중 Enter는 글자 확정이라 보내지 않는다
 * (조합 중에 보내면 마지막 글자가 빠지거나 두 번 들어갔다)
 */
export function isSendEnter(key: string, shift: boolean, composing: boolean): boolean {
  return key === 'Enter' && !shift && !composing;
}

/** 신고 사유 (BE MessageReportReason) */
export const REPORT_REASONS = [
  ['SPAM', '스팸'],
  ['ABUSE', '욕설·괴롭힘'],
  ['SCAM', '사기·피싱'],
  ['OTHER', '기타'],
] as const;
export type ReportReason = (typeof REPORT_REASONS)[number][0];

/** 입력에서 9자리 UID만 뽑는다 (띄어 쓴 '123 456 789'도). 9자리가 아니면 null */
export function uidOf(s: string): string | null {
  const d = s.replace(/[\s-]/g, '');
  return /^[1-9]\d{8}$/.test(d) ? d : null; // core/invite UID_RE와 같은 규칙 (0으로 시작하지 않는 9자리)
}

/** 한국 날짜 키 (YYYY-MM-DD). 날짜 구분선은 이 값이 바뀔 때 넣는다 */
export const dayKey = (iso: string) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Seoul' }).format(new Date(iso));

/** 대화 목록에 그릴 줄: 날짜 구분선 / '새 쪽지' 구분선 / 쪽지(head = 묶음의 첫 쪽지라 이름·사진·시각을 보인다) */
export type DmRow<T> = { kind: 'day'; key: string } | { kind: 'new' } | { kind: 'msg'; msg: T; head: boolean };

/** 같은 사람이 5분 안에 이어 보낸 쪽지는 한 묶음 (디스코드·슬랙처럼 이름·사진을 첫 쪽지에만) */
const GROUP_MS = 5 * 60_000;

/**
 * 쪽지들을 화면 줄로: 날짜가 바뀌면 날짜 구분선, firstUnreadId 앞에 '새 쪽지' 구분선,
 * 보낸 사람이 바뀌거나 5분 넘게 떨어지거나 구분선 뒤면 새 묶음(head)
 */
export function layoutMessages<T extends { id: string; mine: boolean; at: string }>(items: T[], firstUnreadId: string | null = null): DmRow<T>[] {
  const rows: DmRow<T>[] = [];
  let prev: T | null = null;
  for (const m of items) {
    let head = !prev || prev.mine !== m.mine || Date.parse(m.at) - Date.parse(prev.at) > GROUP_MS;
    const key = dayKey(m.at);
    if (!prev || dayKey(prev.at) !== key) {
      rows.push({ kind: 'day', key });
      head = true;
    }
    if (m.id === firstUnreadId) {
      rows.push({ kind: 'new' });
      head = true;
    }
    rows.push({ kind: 'msg', msg: m, head });
    prev = m;
  }
  return rows;
}

/**
 * 쪽지 묶음 목록의 첫 페이지와 더 받은 페이지를 합친다 (무한 스크롤, shell/Messages.tsx). 같은 묶음은 첫 페이지 것이 이긴다.
 * 왜: 새 쪽지 신호마다 첫 페이지만 다시 읽는다. 아래에서 받아 둔 묶음에 새 쪽지가 오면 그 묶음이 첫 페이지로 올라오므로,
 *   예전 자리의 낡은 줄은 빼야 한 줄이 두 번 보이지 않는다
 */
export function mergeThreadPages<T extends { id: string }>(first: T[], more: T[]): T[] {
  const seen = new Set(first.map((t) => t.id));
  return [...first, ...more.filter((t) => !seen.has(t.id) && (seen.add(t.id), true))];
}


/** 전송 중 이어 쓴 글이나 고친 글은 남긴다. sent는 전송 직전 입력 원문이다. */
export function afterSendDraft(current: string, sent: string): string {
  if (current === sent) return '';
  return current.startsWith(sent) ? current.slice(sent.length).replace(/^\s+/, '') : current;
}

/** 전송 응답·실시간 갱신·이전 페이지가 겹쳐도 한 쪽지만 그린다. 최신 응답의 삭제/숨김 상태가 우선한다. */
export function mergeMessages<T extends { id: string; at: string }>(current: T[], incoming: T[]): T[] {
  const merged = new Map(current.map(m => [m.id, m]));
  for (const m of incoming) merged.set(m.id, m);
  return [...merged.values()].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
}
