// BE API 호출 (응답 형식·오류 코드는 API 문서 "공통")
// Access Token은 메모리에만 둔다. 새로고침하면 refresh_token 쿠키로 다시 받는다.

/**
 * API 주소 앞부분.
 * - 운영 웹(scenarie.xyz): VITE_API_ORIGIN(.env.production) = https://api.scenarie.xyz 로 바로 부른다.
 *   두 주소는 같은 사이트(scenarie.xyz)라 SameSite=Lax인 refresh_token 쿠키가 그대로 실린다 (BE CORS_ORIGINS에 웹 주소 필요).
 * - 개발 웹: 비어 있음 → 같은 출처 /api 를 Vite가 BE로 넘긴다.
 */
import { shared, type Shared } from './sharedRequest';

export const API =`${import.meta.env.VITE_API_ORIGIN ?? ''}/api/v1`;

export type Role = 'OWNER' | 'MANAGER' | 'MEMBER';
export type Status = 'DRAFT' | 'BRIEFING' | 'DRAFTING' | 'REVIEW' | 'APPROVED' | 'PRODUCTION' | 'DELIVERED' | 'CLOSED';
export type Person = { userId: string; name: string };

/** 연락처 더 두기 한 칸 (BE users/profile.ts). 로그인·알림 메일에는 쓰지 않는다 */
export type Contact = { kind: 'email' | 'phone'; label: string; value: string };
export type Me = {
  id: string;
  uid: string; // 초대용 9자리 번호 (GET /users/by-uid/:uid). 경로의 id(public_id)와 다른 값
  email: string;
  name: string; // 이름 (실명)
  nickname: string | null; // 계정 별명: 있으면 이름 대신 보인다
  title: string | null; // 직함
  bio: string | null; // 소개
  phone: string | null;
  contacts: Contact[];
  avatar: string | null; // 프로필 사진 data URL (POST·DELETE /me/avatar). 없으면 이름 첫 글자
  bannerColor: string | null; // 프로필 카드 배경색 (PATCH /me). null이면 기본색
  banner: string | null; // 프로필 카드 배경 사진 data URL (POST·DELETE /me/banner). 있으면 색보다 먼저
  hasPassword: boolean;
  // 약관·개인정보 처리방침 동의 시각(ISO)과 동의한 약관 판 (BE auth/terms.ts TERMS_VERSION). 가입할 때 반드시 받으므로 늘 있다
  termsAgreedAt: string;
  privacyAgreedAt: string;
  termsVersion: string;
  workspaces: { id: string; name: string; role: Role; nickname: string | null; icon: string | null }[]; // nickname = 그 작업실에서 쓰는 내 별명, icon = 작업실 아이콘 data URL
};
/** 팀원 한 명. displayName = 이 작업실에서 보이는 이름(작업실 별명 → 계정 별명 → 이름), name = 이름(실명) */
export type Member = Person & { uid?: string; email: string | null; role: string; joinedAt: string; displayName?: string; nickname?: string | null; title?: string | null; bio?: string | null; contacts?: Contact[]; avatar?: string | null; bannerColor?: string | null; banner?: string | null };
export type Project = {
  id: string;
  title: string;
  clientName: string;
  status: Status;
  dueDate: string | null;
  assignees?: Person[]; // 광고주용 목록(/me/client-projects)에는 없다
  archivedAt: string | null;
  nextStatuses?: Status[];
  workspace?: { id?: string; name: string };
  myAccess?: { workspaceRole: Role | null; projectRole: string | null; canEdit: boolean; canManage: boolean };
};
export type Invitation = {
  id: string;
  type: 'WORKSPACE' | 'PROJECT_CLIENT';
  role: string;
  email: string;
  status: string;
  workspace: { id?: string; name: string };
  project: { id: string; title: string } | null;
  invitedBy: { name: string };
  expiresAt: string;
};

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details: unknown[] = [],
  ) {
    super(message);
  }
}

let token: string | null = null;
/**
 * 로그인·로그아웃·토큰 바꿈(가입 직후·비밀번호 바꿈)마다 올리는 번호.
 * 왜: 모듈에 받아 둔 것(PersonName의 팀원 목록 등)이 앞 계정의 것으로 남지 않게, 쓰는 쪽이 이 번호가 바뀌었으면 비운다.
 * refresh로 같은 사람의 토큰만 새로 받을 때는 올리지 않는다 (15분마다 캐시를 버리지 않게)
 */
export let session = 0;
// 진행 중인 refresh. 어느 세션(session 번호)에서 시작했는지 같이 둔다: 로그아웃·다른 계정 로그인 뒤에 늦게 끝난
// 앞 세션의 refresh를 새 세션이 같이 쓰거나, 그 결과로 새 세션의 토큰을 덮어쓰지 않게
let refreshing: { session: number; promise: Promise<RefreshStatus> } | null = null;

/**
 * 이 브라우저 탭의 id (R3). 바꾸는 요청마다 X-Client-Id로 실으면 BE가 그 결과로 생긴 실시간 'activity' 신호에 되돌려 싣는다.
 * 신호의 clientId가 이 값과 같으면 이 탭이 방금 한 변경이라 화면이 이미 직접 다시 읽었다 → 그 신호만 건너뛴다 (core/realtime.ts).
 * 왜 탭마다인가: 같은 사람의 다른 탭은 다시 읽어야 한다. sessionStorage에 두지 않는 까닭: 탭 복제가 값을 그대로 복사해 두 탭이 같은 id가 된다
 */
export const CLIENT_ID: string = globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;

/**
 * 데이터를 바꾸지 않는 POST (R3): 접속 신호·접속 상태 묻기·실시간 티켓·토큰 새로 받기.
 * 왜: 이것들까지 '내 변경'으로 치면 1분마다 나가는 접속 신호 직후 1.5초 동안 다른 사람의 승인·의견 신호를 버렸고,
 *   미리 받은 응답·같이 쓰던 GET도 괜히 버렸다
 */
const READ_ONLY_POST = /^\/(me\/presence\/(ping|lookup)|me\/events\/ticket|auth\/refresh)$/;

/** extra = 요청마다 더 실을 머리말 (예: Idempotency-Key). 토큰 만료 뒤 다시 보낼 때도 같은 값을 실어야 서버가 같은 요청으로 알아본다.
 *  signal = GET만 받는다 (sharedRequest.ts): 바꾸는 요청은 끊어도 서버에서 되돌려지지 않아 끊지 않는다 */
async function call<T>(method: string, path: string, body?: unknown, retry = true, extra?: Record<string, string>, priority?: RequestPriority, signal?: AbortSignal): Promise<{ data: T; meta?: Meta }> {
  const writes = method !== 'GET' && !READ_ONLY_POST.test(path);
  if (writes) {
    extra = { ...extra, 'X-Client-Id': CLIENT_ID }; // 이 변경의 실시간 신호를 이 탭만 건너뛰게 (위 CLIENT_ID)
    warm.clear(); // 바꾸는 요청을 보냈으면 미리 받아 둔 응답은 낡았을 수 있다 (아래 '미리 받기')
    // 이 변경 전에 출발한 GET을 뒤에 부른 쪽이 같이 쓰지 않게 끊는다 (R2 — 저장 직후 다시 읽기가 저장 전 응답을 받아 값이 되돌아갔다).
    // 이미 기다리던 쪽은 들고 있는 promise로 그대로 받는다. 변경이 끝날 때도 한 번 더 끊는다(아래 finally): 변경이 진행 중일 때 출발한 GET도 낡았을 수 있다
    inflight.clear();
  }
  try {
    return await send<T>(method, path, body, retry, extra, priority, signal);
  } finally {
    if (writes) inflight.clear();
  }
}

async function send<T>(method: string, path: string, body: unknown, retry: boolean, extra?: Record<string, string>, priority?: RequestPriority, signal?: AbortSignal): Promise<{ data: T; meta?: Meta }> {
  const headers: Record<string, string> = { ...extra };
  const sent = token;
  // 보낸 때의 세션. 응답을 기다리는 사이 로그아웃·다른 계정 로그인이 있었으면 이 요청은 앞 계정의 것이라
  // 새 토큰으로 다시 보내지 않는다 (앞 계정이 누른 '해지'가 새 계정의 /me에 실행되지 않게)
  const startedIn = session;
  const isForm = body instanceof FormData;
  if (body !== undefined && !isForm) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${API}${path}`, {
    method,
    headers,
    credentials: 'include',
    body: body === undefined ? undefined : isForm ? body : JSON.stringify(body),
    priority, // 미리 받기처럼 지금 화면이 기다리지 않는 요청만 'low' (O6). 모르는 브라우저는 무시한다
    signal,
  });
  if (res.status === 204) return { data: undefined as T };
  const json = await res.json().catch(() => null);
  if (res.ok) return { data: json?.data as T, meta: json?.meta };
  const err = json?.error ?? { code: 'INTERNAL_ERROR', message: `서버 오류 (${res.status})` };
  // 같이 나간 요청들의 401이 refresh가 끝난 뒤에 늦게 오면, 이미 받은 새 토큰으로 다시 보내기만 한다 (refresh를 또 돌리지 않게)
  if (res.status === 401 && err.code === 'TOKEN_EXPIRED' && retry && session === startedIn && ((token && token !== sent) || (await refresh())) && session === startedIn) {
    return send(method, path, body, false, extra, priority, signal);
  }
  throw new ApiError(res.status, err.code, err.message, err.details);
}

export type Meta = { page: number; size: number; total: number };

/** ok = 새 토큰을 받음, signed-out = 서버가 refresh 쿠키를 받아 주지 않음(다시 로그인), offline = 서버에 닿지 못했거나 서버 쪽 오류 */
export type RefreshStatus = 'ok' | 'signed-out' | 'offline';

/**
 * refresh 쿠키로 새 Access Token을 받고 결과를 세 갈래로 알려 준다.
 * 첫 화면은 '로그아웃됨'과 '서버에 닿지 못함'을 나눠야 한다: 서버가 잠깐 멈췄다고 로그인 화면을 보이면 안 된다.
 * 동시에 여러 번 부르면 한 요청을 같이 쓴다 (서버는 refresh 토큰 재사용을 탈취로 본다)
 */
// 이 기기에서 로그인해 있을 '가능성' 표시 (#4). refresh 쿠키는 httpOnly라 JS가 볼 수 없어, 로그인·refresh 성공 때 적고
// refresh 거절·로그아웃 때 지운다. 비밀값이 아니라 첫 화면을 고르는 데만 쓴다: 표시가 없으면 첫 방문자로 보고
// refresh 응답을 기다리지 않고 소개 화면부터 그린다 (예전엔 로그인 안 한 방문자도 refresh 401을 기다린 뒤에야 그렸다)
const HINT_KEY = 'scenarie.signed-in';
export function signedInHint(): boolean {
  try {
    return localStorage.getItem(HINT_KEY) === '1';
  } catch {
    return true; // 저장소를 못 쓰면 예전처럼 기다린다
  }
}
function setHint(on: boolean) {
  try {
    if (on) localStorage.setItem(HINT_KEY, '1');
    else localStorage.removeItem(HINT_KEY);
  } catch {
    /* 표시만 못 남길 뿐 동작은 같다 */
  }
}

export function refreshStatus(): Promise<RefreshStatus> {
  if (refreshing?.session === session) return refreshing.promise;
  const startedIn = session;
  const promise = call<{ accessToken: string }>('POST', '/auth/refresh', undefined, false)
    .then(({ data }): RefreshStatus => {
      // 그 사이 로그아웃·다른 계정 로그인이 있었으면 앞 세션의 새 토큰을 버린다 (지금 계정의 토큰을 덮어쓰지 않게).
      // 'ok'로 돌려줘도 부른 쪽(call·blob)이 세션이 바뀐 것을 보고 다시 보내지 않는다
      if (session === startedIn) token = data.accessToken;
      setHint(true);
      return 'ok';
    })
    // 401 = 서버가 refresh 쿠키를 거절(없음·만료·재사용). 429(전역 throttle)·기타 4xx·5xx(프록시 502 포함)·네트워크 오류는 세션이 끝난 게 아니다
    .catch((e): RefreshStatus => {
      if (e instanceof ApiError && e.status === 401) {
        setHint(false);
        return 'signed-out';
      }
      return 'offline';
    })
    .finally(() => {
      // 이 refresh가 아직 '진행 중'으로 걸려 있을 때만 비운다: 새 세션이 시작한 refresh를 앞 세션의 끝맺음이 지우지 않게
      if (refreshing?.promise === promise) refreshing = null;
    });
  refreshing = { session: startedIn, promise };
  return promise;
}

/** 로그인 세션이 서버에서 끝났다는 창 신호 (App이 받아 로그인 화면으로 돌린다) */
export const SIGNED_OUT_EVENT = 'scenarie:signed-out';

/**
 * 요청 재시도용: 새 토큰을 받았는지만 본다 (call·blob).
 * 서버가 refresh를 거절하면(다른 기기에서 비밀번호 변경 등) 앱에 알린다: 안 그러면 로그인된 화면에서 모든 저장이 401로 실패하고
 * 실시간 연결이 401을 끝없이 다시 보낸다. token이 있을 때만 알려, 로그인 전에는 안 쏘고 끝난 세션마다 한 번만 쏜다
 */
export function refresh(): Promise<boolean> {
  const startedIn = session;
  return refreshStatus().then((r) => {
    // 앞 세션의 refresh가 거절된 것이면 지금 로그인한 계정을 로그아웃시키지 않는다
    if (r === 'signed-out' && token && session === startedIn) {
      token = null;
      session++;
      dispatchEvent(new Event(SIGNED_OUT_EVENT));
    }
    return r === 'ok';
  });
}

export async function login(email: string, password: string): Promise<void> {
  token = (await call<{ accessToken: string }>('POST', '/auth/login', { email, password })).data.accessToken;
  session++;
  setHint(true);
}

/** 비밀번호를 바꾸면 서버가 새 토큰을 준다 (다른 기기는 로그아웃) */
export function setToken(t: string) {
  token = t;
  session++;
  setHint(true);
}

export async function logout(): Promise<void> {
  await call('POST', '/auth/logout').catch(() => undefined); // 응답과 관계없이 로그아웃 상태로 (API 문서)
  token = null;
  session++;
  setHint(false);
}

const data = <T>(p: Promise<{ data: T }>) => p.then((r) => r.data);

// 같은 주소 GET이 동시에 여러 번 나가면(첫 화면의 여러 칸, StrictMode의 두 번 실행) 한 요청을 같이 쓴다.
// 응답이 오면 바로 지워 결과를 캐시하지 않는다. 받는 쪽마다 복사본을 줘 한 곳에서 고쳐도 다른 곳에 번지지 않는다
// 복사는 두 번째로 기다리는 쪽부터만 한다 (#12-1): 대부분은 기다리는 쪽이 하나라, 매번 깊은 복사를 하면 base64 그림이 든 멤버·알림·
// 프로젝트 100개 목록을 메인 스레드에서 통째로 복사하는 값만 치렀다. 첫 쪽은 원본, 다음 쪽들은 복사본이라 서로 고쳐도 번지지 않는다.
// (같은 promise의 then은 등록 순서대로 이어서 돌므로, 복사본은 첫 쪽이 원본을 고치기 전에 만들어진다)
// 취소 (O7): signal을 준 쪽은 자기 기다림만 끊는다. 실제 요청은 signal을 준 쪽이 모두 떠났을 때만 끊긴다 (sharedRequest.ts).
// 끊긴 요청은 뒤에 온 쪽이 같이 쓰지 않게 새로 보낸다 (aborted)
type Res = { data: unknown; meta?: Meta };
const inflight = new Map<string, { s: Shared<Res>; waiters: number }>();
function get<T>(path: string, signal?: AbortSignal): Promise<{ data: T; meta?: Meta }> {
  const key = `${token}|${path}`; // 로그인·로그아웃 사이에 걸친 요청은 섞지 않는다
  let entry = inflight.get(key);
  if (!entry || entry.s.aborted) {
    const mine = { s: shared((sig) => call<unknown>('GET', path, undefined, true, undefined, undefined, sig)), waiters: 0 };
    // 아직 내 것이 걸려 있을 때만 지운다: 변경 뒤에 새로 건 같은 주소의 GET을 앞 GET의 끝맺음이 지우지 않게 (R2)
    void mine.s.p.catch(() => undefined).finally(() => inflight.get(key) === mine && inflight.delete(key));
    entry = mine;
    inflight.set(key, entry);
  }
  const first = entry.waiters++ === 0;
  return entry.s.join(signal, first ? undefined : (r) => structuredClone(r)) as Promise<{ data: T; meta?: Meta }>;
}

// 미리 받기 (#1·#6): 곧 그릴 화면의 GET을 지금 보내 두고, 그 화면이 같은 주소를 부르면(10초 안·한 번만) 받아 둔 응답을 쓴다.
// 예: 프로젝트를 열면 /projects/:id가 오기 전에 브리프·참여자도 같이 보낸다 (예전엔 프로젝트 → 브리프 → 버전을 차례로 기다렸다).
// 한 번 쓰면 지운다: 오래 들고 있는 캐시가 아니라 '순서대로 기다리기'만 없애려는 것이라, 낡은 값을 보여 줄 일이 없다
const WARM_MS = 10_000;
const warm = new Map<string, { at: number; p: Promise<{ data: unknown; meta?: Meta }> }>();
/** low = 마우스를 올린 링크처럼 '혹시 몰라' 받는 것: 지금 화면이 기다리는 요청보다 뒤로 (O6). 첫 화면 데이터에는 쓰지 않는다 */
function prefetch(path: string, low = false) {
  const key = `${token}|${path}`;
  const w = warm.get(key);
  if (w && Date.now() - w.at < WARM_MS) return;
  const p = call<unknown>('GET', path, undefined, true, undefined, low ? 'low' : undefined);
  p.catch(() => warm.delete(key)); // 실패는 남기지 않는다: 화면이 직접 다시 보내 오류 문장을 받게
  warm.set(key, { at: Date.now(), p });
}
/**
 * 한 번에 받는 주소(예: /projects/:id/overview)의 응답을 나눠, 각 부분을 그 부분의 원래 주소로 '미리 받기'에 넣는다 (#13).
 * 화면 코드는 그대로 각 주소를 api.get으로 부르고, 10초 안이면 이 응답의 조각을 받는다.
 * 실패하면(404·403·연결 끊김) 넣은 것을 모두 지운다: 각 화면이 원래 주소로 다시 보내 같은 오류 문장을 받게
 */
function prefetchSplit(path: string, parts: Record<string, string>) {
  const p = call<Record<string, unknown>>('GET', path);
  const keys = Object.values(parts).map((sub) => `${token}|${sub}`);
  p.catch(() => keys.forEach((k) => warm.delete(k)));
  for (const [field, sub] of Object.entries(parts)) {
    const part = p.then((r) => ({ data: r.data[field] }));
    part.catch(() => undefined); // 아무도 안 가져간 조각의 실패가 콘솔의 '처리 안 된 Promise'로 남지 않게 (가져간 쪽은 그대로 실패를 받는다)
    warm.set(`${token}|${sub}`, { at: Date.now(), p: part });
  }
}
/**
 * 미리 받아 둔 응답을 모두 버린다. 실시간 신호(다른 사람이 바꿈)가 오면 core/realtime.ts가 부른다.
 * 왜: 다음 단계 탭·마우스를 올린 링크를 미리 받아 둔 직후(10초 안) 팀이 광고주에게 시안을 보여 주면, 광고주 화면이
 *   신호를 받고 다시 읽어도 미리 받아 둔 '공개 전' 응답을 써서 F5 전까지 새 시안이 안 보였다
 */
export function dropWarm(): void {
  warm.clear();
}
function takeWarm<T>(path: string): Promise<{ data: T; meta?: Meta }> | undefined {
  const key = `${token}|${path}`;
  const w = warm.get(key);
  if (!w) return undefined;
  warm.delete(key);
  return Date.now() - w.at < WARM_MS ? (w.p as Promise<{ data: T; meta?: Meta }>) : undefined;
}

// 올리기 전에 토큰이 곧(1분 안) 끝나면 먼저 새로 받는다 (#7-2): 끝난 토큰으로 큰 파일을 다 보낸 뒤 401을 받으면
// refresh하고 같은 파일을 처음부터 다시 보냈다. 토큰 모양을 못 읽으면 그냥 보낸다 (기존 401 재시도가 그대로 받친다)
function freshToken(): Promise<unknown> {
  if (!token) return Promise.resolve();
  try {
    const { exp } = JSON.parse(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))) as { exp?: number };
    if (exp && exp * 1000 - Date.now() < 60_000) return refresh();
  } catch {
    /* 모양을 몰라도 보낸다 */
  }
  return Promise.resolve();
}

export const api = {
  /** signal = 화면이 떠나면 이 기다림을 끊는다 (같이 기다리는 다른 화면이 없을 때만 요청도 끊긴다, O7). 끊기면 AbortError */
  get: <T>(path: string, opts?: { signal?: AbortSignal }) => data(takeWarm<T>(path) ?? get<T>(path, opts?.signal)),
  list: <T>(path: string) => takeWarm<T[]>(path) ?? get<T[]>(path),
  prefetch,
  prefetchSplit,
  post: <T>(path: string, body: unknown = {}, headers?: Record<string, string>) => data(call<T>('POST', path, body, true, headers)),
  put: <T>(path: string, body: unknown) => data(call<T>('PUT', path, body)),
  patch: <T>(path: string, body: unknown) => data(call<T>('PATCH', path, body)),
  del: (path: string, body?: unknown) => data(call<void>('DELETE', path, body)),
  upload: <T>(path: string, form: FormData) => freshToken().then(() => data(call<T>('POST', path, form))),
};

/** 로그인이 필요한 파일 받기 (CSV 등). 토큰이 만료됐으면 공용 refresh로 한 번 다시 시도한다 */
export async function blob(path: string, retry = true): Promise<Blob> {
  const sent = token;
  const startedIn = session; // call()과 같이: 세션이 바뀐 요청은 새 토큰으로 다시 보내지 않는다
  const res = await fetch(`${API}${path}`, { credentials: 'include', headers: sent ? { Authorization: `Bearer ${sent}` } : {} });
  if (!res.ok) {
    // 파일 대신 JSON 오류가 오면(429 요청 제한·403 등) 서버 문장을 그대로 보인다: '받지 못했어요'만으로는 기다리면 되는지 알 수 없다
    const body = (await res.json().catch(() => null)) as { error?: { code: string; message: string; details?: unknown[] } } | null;
    // call()과 같이 토큰 만료(TOKEN_EXPIRED)일 때만 refresh한다. 다른 401(토큰 잘못·계정 정지 등)까지 refresh하면 쓸모없는 refresh 요청만 늘고,
    // 서버가 refresh 토큰을 돌려 쓰므로 괜히 토큰을 바꾼다
    if (res.status === 401 && body?.error?.code === 'TOKEN_EXPIRED' && retry && session === startedIn && ((token && token !== sent) || (await refresh())) && session === startedIn) return blob(path, false);
    if (body?.error) throw new ApiError(res.status, body.error.code, body.error.message, body.error.details ?? []);
    throw new ApiError(res.status, 'DOWNLOAD_FAILED', '파일을 받지 못했어요.');
  }
  return res.blob();
}

/** 화면에 보여 줄 오류 문장. details의 검증 문장은 그대로 보여 준다 (API 문서) */
export function errorText(e: unknown): string {
  if (!(e instanceof ApiError)) return '서버에 연결하지 못했어요. 잠시 뒤 다시 해 주세요.';
  const lines = e.details.filter((d): d is string => typeof d === 'string');
  return lines.length ? lines.join('\n') : e.message;
}

/** 지금 고른 작업실과 내 역할 (GET /me의 workspaces 한 칸) */
export type Ws = { id: string; name: string; role: Role; icon?: string | null };
