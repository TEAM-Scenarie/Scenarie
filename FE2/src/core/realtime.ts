// 실시간 신호 (API 문서 "앱 안 알림·실시간 신호"): 서버가 바로 알려 주는 SSE 연결 하나를 앱 전체가 같이 쓴다.
// 왜: 탭으로 돌아올 때만 다시 읽으면, 같은 화면을 보는 두 사람 사이에 상대의 승인·의견·납품이 한참 뒤에야 보인다.
// 신호는 "무엇이 바뀌었을 수 있다"만 알린다. 내용은 각 화면이 원래 API로 다시 읽는다 (신호를 놓쳐도 탭으로 돌아오면 다시 읽기가 메운다).
import { isMembershipAction, membershipChanged } from './membership';
import { API, ApiError, CLIENT_ID, api, dropWarm, session } from './api';

export type RealtimeEvents = {
  ready: { unread: number }; // 연결 직후 한 번
  notification: { id: string; type: string; unread: number }; // 새 알림
  // 다시 읽기 신호 (내 다른 탭의 행동도 온다). actorId = 행동한 사람, clientId = 그 요청을 보낸 탭 (core/api.ts CLIENT_ID, 요청 밖 일이면 null)
  activity: { action: string; workspaceId: string; projectId: string | null; actorId?: string | null; clientId?: string | null };
  invitation: { action: string }; // 받은 초대 수가 바뀌었을 수 있음
  dm: { threadId: string; unreadThreads?: number }; // 쪽지 묶음이 바뀜 (새 쪽지·지움, shell/Messages.tsx)
  presence: { userId: string }; // 누군가의 접속 상태·상태 글이 바뀜 (core/presence.ts usePresence가 다시 읽는다)
  friend: Record<string, never>; // 친구 목록이 바뀜 (요청·수락·끊기)
};
type Type = keyof RealtimeEvents;

/** 화면들이 다시 읽게 퍼뜨리는 창 신호 (core/useRefreshOnFocus가 받는다) */
export const REFRESH_EVENT = 'scenarie:refresh';
/** 내가 한 결정(시안 승인·납품 수령 등)으로 날개·목록의 '내 차례'가 바뀌었다는 신호 (App이 받아 날개를 다시 읽힌다).
 *  REFRESH_EVENT를 쓰지 않는 까닭: 프로젝트 화면 useRefreshOnFocus가 그걸 받아 다시 읽고 또 쏘는 고리가 생길 수 있다 */
export const LISTS_EVENT = 'scenarie:lists-changed';
export const listsChanged = () => window.dispatchEvent(new Event(LISTS_EVENT));

const handlers = new Map<Type, Set<(d: never) => void>>();
let listsTimer: ReturnType<typeof setTimeout> | undefined; // 알림 신호를 모아 사이드바를 한 번만 다시 읽히는 타이머 (emit)

/** type 신호가 오면 handler를 부른다. 돌려준 함수를 부르면 해제된다 (useEffect 정리 함수로 그대로 쓴다) */
export function onRealtime<K extends Type>(type: K, handler: (data: RealtimeEvents[K]) => void): () => void {
  const set = handlers.get(type) ?? new Set();
  handlers.set(type, set);
  set.add(handler as (d: never) => void);
  return () => void set.delete(handler as (d: never) => void);
}

/** 실시간 연결이 열려 있는지. 열려 있으면 바뀔 때 신호가 오므로 폴링을 쉰다 (끊긴 동안만 폴링이 메운다) */
export const realtimeOpen = () => es?.readyState === EventSource.OPEN;

function emit(type: Type, raw: string) {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return; // 모르는 모양은 버린다: 신호 하나 놓쳐도 탭으로 돌아올 때 다시 읽는다
  }
  if (type === 'activity') {
    const d = data as RealtimeEvents['activity'];
    dropWarm(); // 다시 읽을 때 미리 받아 둔 낡은 응답을 쓰지 않게 (core/api.ts dropWarm)
    // self = 이 탭이 보낸 변경: 받는 화면(useRefreshOnFocus)이 그 신호만 건너뛴다 (R3). 소속 바뀜(아래)은 self여도 처리한다
    dispatchEvent(new CustomEvent(REFRESH_EVENT, { detail: { workspaceId: d.workspaceId, projectId: d.projectId, self: !!d.clientId && d.clientId === CLIENT_ID } }));
    // 초대 수락·내보내짐·프로젝트 지움 등 소속이 바뀌었으면 사이드바·작업실 목록도 다시 읽힌다 (core/membership.ts)
    if (isMembershipAction(d.action)) membershipChanged();
  }
  // 벨이 울릴 만한 일(단계 변경·광고주 차례·새 시안·납품·의견·승인 등)이 오면 사이드바·날개(단계 점·급한 빨간 줄·묶음)도 한 번 다시 읽힌다.
  // 한꺼번에 여러 알림이 와도(일괄 처리·여러 사람) 500ms 안의 것은 한 번으로 묶는다 (api.ts의 같은 요청 묶기와 함께 요청 폭주를 막는다)
  if (type === 'notification') {
    clearTimeout(listsTimer);
    listsTimer = setTimeout(listsChanged, 500);
  }
  handlers.get(type)?.forEach((h) => h(data as never));
}

// 창을 이만큼 오래 숨겨 두면 연결을 닫는다: 서버 연결 상한(한 사람 10개)을 안 보는 탭이 차지하지 않게. 돌아오면 바로 다시 연다
const IDLE_MS = 5 * 60_000;
const MAX_BACKOFF_MS = 60_000;

let running = false;
let gen = 0; // stop·다시 연결 때마다 올린다: 늦게 도착한 티켓 응답이 이미 닫은 연결을 되살리지 않게
let es: EventSource | null = null;
let tries = 0;
let connecting = false; // 티켓을 받는 중: 창으로 돌아올 때 또 열면 받던 티켓이 버려지고 요청만 늘어난다
let retryTimer: ReturnType<typeof setTimeout> | undefined; // 기다리는 다시 연결이 있으면 값이 있다 (끝나거나 지우면 undefined)
let idleTimer: ReturnType<typeof setTimeout> | undefined;
// 이만큼 버틴 연결이 끊겨야 백오프를 처음(1초)부터 다시 센다. 열리자마자 끊는 프록시(버퍼링·유휴 설정)를 만나면
// 열림마다 되돌리면 1초마다 티켓 요청을 끝없이 보내게 된다
const STABLE_MS = 30_000;

function close() {
  gen++;
  es?.close();
  es = null;
  connecting = false;
  clearTimeout(retryTimer);
  retryTimer = undefined;
}

/**
 * 티켓을 새로 받아 연다. 티켓은 30초짜리 한 번용이라, 브라우저의 자동 재연결(같은 주소)은 401만 받는다.
 * 그래서 오류가 나면 곧바로 닫고 지수 백오프(1·2·4…60초, 흔들기 포함)로 새 티켓부터 다시 받는다
 */
async function connect() {
  close();
  const my = gen;
  connecting = true;
  let ticket: string;
  const s = session; // refresh()가 'signed-out'이면 session을 올린다: 세션이 정말 끝났는지 이것으로 가린다
  try {
    ticket = (await api.post<{ ticket: string }>('/me/events/ticket')).ticket;
  } catch (e) {
    if (my === gen) {
      connecting = false;
      // 세션이 정말 끝났을 때만 멈춘다 (다시 로그인하면 App이 새로 연다). refresh가 네트워크·5xx로 실패해('offline')
      // TOKEN_EXPIRED만 남은 경우는 세션이 살아 있으니 백오프로 다시 시도한다
      if (!(e instanceof ApiError && e.status === 401 && (session !== s || e.code !== 'TOKEN_EXPIRED'))) retry();
    }
    return;
  }
  if (my !== gen || !running) return;
  connecting = false;
  const src = new EventSource(`${API}/events?ticket=${encodeURIComponent(ticket)}`);
  es = src;
  (['ready', 'notification', 'activity', 'invitation', 'dm', 'presence', 'friend'] as const).forEach((t) => src.addEventListener(t, (e) => emit(t, (e as MessageEvent<string>).data)));
  let openedAt = 0;
  src.onopen = () => (openedAt = Date.now());
  src.onerror = () => {
    if (es !== src) return;
    if (openedAt && Date.now() - openedAt >= STABLE_MS) tries = 0;
    close();
    retry();
  };
}

function retry() {
  if (!running || document.visibilityState === 'hidden') return; // 숨긴 창은 돌아올 때 onVisible이 다시 연다
  const wait = Math.min(MAX_BACKOFF_MS, 1000 * 2 ** tries++) * (0.75 + Math.random() * 0.5);
  retryTimer = setTimeout(() => {
    retryTimer = undefined;
    void connect();
  }, wait);
}

function onVisible() {
  clearTimeout(idleTimer);
  if (document.visibilityState === 'hidden') {
    idleTimer = setTimeout(close, IDLE_MS);
  } else if (!es && !connecting && !retryTimer) {
    // 연결도, 받는 중인 티켓도, 기다리는 다시 연결도 없을 때만 (숨긴 동안 retry가 멈췄거나 오래 숨겨 닫은 경우).
    // tries는 되돌리지 않는다: 서버가 죽은 동안 탭을 오갈 때마다 백오프를 건너뛰고 티켓을 요청하지 않게
    void connect();
  }
}

/** 로그인되면 App이 부른다 */
export function startRealtime() {
  if (running) return;
  running = true;
  tries = 0;
  document.addEventListener('visibilitychange', onVisible);
  void connect();
}

/** 로그아웃·화면을 닫을 때. 서버는 로그아웃해도 열린 연결을 끊지 않으므로 여기서 꼭 닫는다 */
export function stopRealtime() {
  running = false;
  close();
  clearTimeout(idleTimer);
  document.removeEventListener('visibilitychange', onVisible);
}
