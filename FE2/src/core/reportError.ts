// 화면 오류 수집 (API 문서 "오류 수집", POST /client-errors).
// 왜: 사용자 화면에서 난 오류는 서버 로그에 남지 않아, 누가 말해 주기 전에는 깨진 줄 모른다.
// 서버도 이메일·토큰을 가리지만, 개인정보는 애초에 브라우저 밖으로 덜 내보내는 게 낫다: 보내기 전에 한 번 더 가린다.
import { API } from './api';

// 어느 배포에서 난 오류인지 가르는 값. 운영 빌드의 이 파일 주소에는 내용 해시가 붙어(예: index-3f2a9c.js) 배포마다 달라진다.
// shortcut: 빌드 시각 대신 묶음 파일 이름을 쓴다(vite.config에 define을 두지 않으려고). 빌드 번호·커밋이 필요해지면 define으로 바꾼다
const RELEASE = import.meta.env.DEV ? 'dev' : (import.meta.url.split('/').pop() ?? 'unknown').slice(0, 100);

const EMAIL = /[\w.+-]+@[\w-]+(\.[\w-]+)+/g;
const scrub = (s: string) => s.replace(EMAIL, '[email]');

// 같은 오류(메시지+스택 첫 줄)는 1분에 한 번만: 렌더 반복·타이머 안의 오류가 초마다 수백 번 보내지 않게
const sent = new Map<string, number>();
const WINDOW_MS = 60_000;

// 서버 상한(error-reports.controller.ts CLIENT_ERROR_MAX_BYTES 8KB)보다 조금 작게: 넘으면 413으로 그 오류를 영영 못 받는다
const MAX_BYTES = 8000;

/** 거절 사유는 아무 값이나 올 수 있다. 순환 객체면 JSON.stringify가 던지므로, 그때는 String으로 (보고하다 또 오류를 내지 않게) */
function describe(err: unknown) {
  if (typeof err === 'string') return err;
  try {
    return JSON.stringify(err) ?? String(err);
  } catch {
    return String(err);
  }
}

/** 어디서 잡힌 오류인지 (관리자 '오류' 창에 그대로 보인다) */
export type ErrorKind = 'error' | 'rejection' | 'boundary' | 'chunk';

// 직전 화면 경로 3개 (가장 최근이 앞). 오류가 어떤 화면 이동 뒤에 났는지 보려고 둔다.
// router.go도 popstate를 쏘므로 이것 하나로 앱 안 이동·뒤로 가기를 모두 듣는다. 경로만 남긴다(쿼리 값에 토큰이 실릴 수 있어서)
const routes: string[] = [];
const LOADED_AT = performance.now();
const tokenPath = (p: string) => p.replace(/^\/(shared|invitations)\/[^/]+/, '/$1/[token]');
function rememberRoute() {
  const p = scrub(tokenPath(location.pathname));
  if (routes[0] !== p) routes.unshift(p);
  routes.length = Math.min(routes.length, 3);
}

/** 화면 조각을 못 불러온 오류인지 (배포 뒤 옛 탭). 브라우저마다 문장이 달라 아는 모양을 모두 본다 */
export const isChunkError = (message: string) =>
  /dynamically imported module|Importing a module script failed|Failed to fetch dynamically|error loading dynamically/i.test(message);

/**
 * 오류 하나에 붙일 상황 정보. 개인정보가 없게 고른 값만 보낸다 (서버도 칸마다 다시 다듬는다, BE error-scrub.ts cleanContext):
 * 오류 이름, 잡힌 곳, 쿼리 "이름"(값 아님), 직전 화면 3개, 화면 크기, 온라인 여부, 화면을 연 뒤 지난 시간
 */
function contextOf(e: Error, message: string, kind: ErrorKind) {
  const chunk = kind === 'chunk' || isChunkError(message);
  return {
    name: e.name,
    kind: chunk ? 'chunk' : kind,
    ...(chunk ? { chunk: true } : {}),
    queryKeys: [...new URLSearchParams(location.search).keys()].slice(0, 10),
    routes: [...routes],
    screen: `${innerWidth}x${innerHeight}`,
    online: navigator.onLine,
    sinceLoadMs: Math.round(performance.now() - LOADED_AT),
  };
}

export function reportError(err: unknown, kind: ErrorKind = 'error') {
  const e = err instanceof Error ? err : new Error(describe(err));
  const message = scrub(e.message || e.name || 'Error').slice(0, 1000);
  // V8 스택은 첫 줄에 "이름: 메시지"를 되풀이한다. message에 이미 있으니 떼어 낸다 (긴 한글 메시지가 두 번 실려 8KB를 넘지 않게)
  const head = `${e.name}: ${e.message}`;
  const raw = e.stack?.startsWith(head) ? e.stack.slice(head.length).replace(/^\n/, '') : e.stack;
  let stack = raw ? scrub(raw).slice(0, 4000) : undefined;
  const key = `${message}\n${stack?.split('\n')[0] ?? ''}`;
  const now = Date.now();
  if (now - (sent.get(key) ?? 0) < WINDOW_MS) return;
  // 서로 다른 오류가 끝없이 쌓여 기억이 새지 않게, 1분이 지난 칸은 지운다
  for (const [k, t] of sent) if (now - t >= WINDOW_MS) sent.delete(k);
  sent.set(key, now);
  // 주소는 쿼리·# 뒤를 빼고 보낸다: 초대·비밀번호 재설정 토큰이 거기 실린다.
  // 공유 링크·초대 링크(/shared/:token, /invitations/:token)는 토큰이 경로에 있어 그 칸도 가린다: 오류 기록을 읽는 사람이 로그인 없이 열 수 없게
  const url = scrub(location.origin + tokenPath(location.pathname)).slice(0, 500);
  const context = contextOf(e, message, kind);
  const make = () => JSON.stringify({ message, stack, url, release: RELEASE, context });
  let body = make();
  // 상한은 글자가 아니라 바이트다: 한글은 글자당 3바이트라 글자 수로만 자르면 넘칠 수 있다. 넘치면 스택부터 반씩 줄인다 (메시지는 1000자×3바이트라 홀로 넘지 않는다)
  while (stack && new Blob([body]).size > MAX_BYTES) {
    stack = stack.length > 200 ? stack.slice(0, stack.length >> 1) : undefined;
    body = make();
  }
  // priority low: 오류 보고는 화면이 기다리지 않는다 (O6).
  // keepalive: 오류 직후 창을 닫거나 새로고침해도 보낸다. 보내기 실패는 조용히 버린다 (오류 보고가 또 오류를 부르지 않게)
  fetch(`${API}/client-errors`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body, keepalive: true, priority: 'low' }).catch(() => undefined);
}

/** main.tsx가 한 번 부른다: 잡히지 않은 오류와 처리 안 된 Promise 거절을 모은다 */
export function installErrorReporting() {
  rememberRoute();
  addEventListener('popstate', rememberRoute);
  addEventListener('error', (e) => reportError(e.error ?? e.message, 'error'));
  addEventListener('unhandledrejection', (e) => reportError(e.reason, 'rejection'));
}
