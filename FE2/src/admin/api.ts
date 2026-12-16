// 관리자 화면의 API 호출 (BE src/admin, 약속 문서: 관리자 API).
// 사용자 앱의 core/api.ts와 따로 둔다: 관리자 API는 Bearer 토큰·refresh가 아니라 관리자 서버가 구운 세션 쿠키(scn_admin, HttpOnly)로 들어가고,
// 주소도 /api/v1이 아니라 같은 출처의 /api다 (관리자 서버가 화면과 API를 함께 연다). 오류 모양은 공개 API와 같아서
// ApiError·errorText만 core에서 그대로 빌려 쓴다: 그래야 core/ui의 useLoad·useAction이 같은 오류 문장을 보인다.
//
// [쿠키]  credentials: 'same-origin' — 같은 관리자 서버로만 쿠키가 간다. 쿠키는 스크립트로 읽을 수 없어(HttpOnly) 화면은 토큰을 들고 있지 않다.
// [쓰기 머리말]  GET이 아닌 요청에는 x-requested-with: scenarie-admin을 붙인다 (서버가 없으면 403: 다른 사이트가 몰래 보낸 요청 막기)
import { ApiError, type Meta } from '../core/api';

export type { Meta };

/**
 * 로그인 상태가 바뀌었을 때 AdminApp이 내 정보를 다시 읽게 하는 이벤트.
 * 401(세션 끝남), 403 PASSWORD_CHANGE_REQUIRED·TOTP_SETUP_REQUIRED(먼저 할 일이 있음)이면 보낸다 → 로그인·등록 화면으로
 */
export const AUTH_EVENT = 'scenarie:admin-auth';
const RECHECK = new Set(['PASSWORD_CHANGE_REQUIRED', 'TOTP_SETUP_REQUIRED']);

async function send(method: string, path: string, body?: unknown): Promise<Response> {
  const headers: Record<string, string> = {};
  if (method !== 'GET') headers['x-requested-with'] = 'scenarie-admin';
  // FormData(그림 올리기)는 브라우저가 경계값을 넣은 multipart 머리말을 직접 붙인다
  const form = body instanceof FormData;
  if (body !== undefined && !form) headers['Content-Type'] = 'application/json';
  try {
    return await fetch(`/api${path}`, {
      method,
      headers,
      credentials: 'same-origin',
      body: body === undefined ? undefined : form ? body : JSON.stringify(body),
    });
  } catch {
    // 관리자 서버가 꺼져 있음(개발 중 프록시 대상 없음 포함). ApiError가 아니면 errorText가 '서버에 연결하지 못했어요'를 보인다
    throw new TypeError('network');
  }
}

async function call<T>(method: string, path: string, body?: unknown): Promise<{ data: T; meta?: Meta }> {
  const res = await send(method, path, body);
  if (res.status === 204) return { data: undefined as T };
  const json = await res.json().catch(() => null);
  if (res.ok) return { data: json?.data as T, meta: json?.meta };
  const err = json?.error ?? { code: 'INTERNAL_ERROR', message: `서버 오류 (${res.status})` };
  // 로그인 단계(/auth/…)의 401은 "비밀번호·코드가 틀림"이라 화면을 바꾸지 않고 그 자리에 문장만 보인다
  if ((res.status === 401 && !path.startsWith('/auth/')) || RECHECK.has(err.code)) dispatchEvent(new Event(AUTH_EVENT));
  // 역할 밖의 일은 서버가 '이 일을 할 권한이 없어요…'를 보낸다. 문장이 없을 때만 짧게 채운다
  if (res.status === 403 && !err.message) err.message = '권한이 없어요.';
  throw new ApiError(res.status, err.code, err.message, err.details ?? []);
}

export const admin = {
  get: <T>(path: string) => call<T>('GET', path).then((r) => r.data),
  /** 목록 + 쪽 정보 (meta가 없는 목록도 있다: 코드 목록은 최근 500개를 한 번에 준다) */
  list: <T>(path: string) => call<T[]>('GET', path),
  post: <T>(path: string, body: unknown = {}) => call<T>('POST', path, body).then((r) => r.data),
  patch: <T>(path: string, body: unknown) => call<T>('PATCH', path, body).then((r) => r.data),
  put: <T>(path: string, body: unknown) => call<T>('PUT', path, body).then((r) => r.data),
  del: (path: string) => call<void>('DELETE', path).then(() => undefined),
  /** 파일 올리기 (multipart, 필드 이름 file) */
  upload: <T>(path: string, file: File) => {
    const form = new FormData();
    form.append('file', file);
    return call<T>('POST', path, form).then((r) => r.data);
  },
  /** 파일 받기 (코드 CSV). 파일 대신 JSON 오류가 오면 서버 문장을 그대로 던진다 */
  async blob(path: string): Promise<Blob> {
    const res = await send('GET', path);
    if (res.ok) return res.blob();
    const j = (await res.json().catch(() => null)) as { error?: { code: string; message: string } } | null;
    throw new ApiError(res.status, j?.error?.code ?? 'DOWNLOAD_FAILED', j?.error?.message ?? '파일을 받지 못했어요.');
  },
};

/** 주소 뒤 ?a=1&b=2 (빈 값은 뺀다: 서버 검증이 빈 문자열을 잘못된 값으로 보지 않게) */
export function qs(params: Record<string, string | number | undefined | null>) {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== '') p.set(k, String(v));
  const s = p.toString();
  return s ? `?${s}` : '';
}

// 숫자 칸 (요금제·작업실 사용량). 숫자가 아닌 글자를 그대로 Number로 바꾸면 NaN → JSON null이 되어
// '기본값 따름'으로 조용히 바뀐다. 그래서 notNum으로 먼저 막고, 빈 칸만 null(기본값 따름)로 보낸다
export const notNum = (s: string) => s.trim() !== '' && !Number.isFinite(Number(s));
export const toNum = (s: string) => (s.trim() === '' ? null : Number(s));

// ---------- 보이기 (모든 화면이 같은 모양으로) ----------

/** 없는 값은 '-': 서버가 스키마에 없는 숫자를 null로 보낸다(지어내지 않는다는 약속). 0과 구분해야 한다 */
export const num = (n: number | null | undefined) => (n === null || n === undefined ? '-' : n.toLocaleString('ko-KR'));
// 사용자 화면(core/labels.ts won)과 같은 'N원' 꼴: 관리자만 ₩를 쓰면 칸 이름의 '(원)'과 숫자 표기가 섞여 보였다
export const won = (n: number | null | undefined) => (n === null || n === undefined ? '-' : `${n.toLocaleString('ko-KR')}원`);
export const when = (iso: string | null | undefined) =>
  iso ? new Date(iso).toLocaleString('ko-KR', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }) : '-';
export const day = (iso: string | null | undefined) => (iso ? new Date(iso).toLocaleDateString('ko-KR') : '-');

/** 파일을 내려받게 한다 (CSV). 데스크톱 앱 대비로 core/platform.ts 한곳에서 처리한다 */
export { download } from '../core/platform';
