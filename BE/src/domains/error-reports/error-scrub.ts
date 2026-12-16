// 오류 기록에 넣기 전에 값을 다듬는 순수 함수 (DB를 보지 않는다. 단위 테스트: error-scrub.spec.ts)
//
// [개인정보를 가리는 이유]
//   오류 메시지·스택·URL에는 사용자가 입력한 값이 섞여 들어온다 (예: "user hong@example.com not found",
//   서명 URL의 sig=..., Authorization 헤더를 찍은 로그). 오류 기록은 운영자가 DB에서 오래 보는 곳이라
//   이메일·토큰처럼 보이는 문자열은 저장하기 전에 가린다. 가린 뒤의 문장으로 fingerprint를 만들므로
//   "같은 오류인데 이메일만 다른" 것도 한 행으로 묶인다.
// [가리지 못하는 것]  이름·주소처럼 모양으로 알아볼 수 없는 값. 그래서 프론트도 입력값을 오류 메시지에 넣지 않는다.
import { createHash } from 'node:crypto';

/** 저장하는 최대 길이 (schema.prisma ErrorReport의 컬럼 크기와 같다) */
export const ERROR_LIMITS = { message: 1000, stack: 4000, url: 500, userAgent: 500, release: 100 };

// 이메일 주소. /[로컬]+@[도메인]+\.[A-Za-z]{2,}/g 하나로 replace하면 @ 없는 긴 글자 덩어리에서 글자마다 끝까지
// 다시 훑어 길이의 제곱만큼 걸린다 (8KB 보고 하나로 CPU를 오래 잡는다). 그래서 두 가지로 나눠 찾는다:
//   EMAIL_HERE   직전 이메일이 끝난 바로 그 자리에서만 (sticky). 덩어리 중간에서 시작하는 경우는 이것뿐이다
//   EMAIL_AT_RUN 그 밖에는 글자 덩어리의 첫 글자에서만 (lookbehind). 덩어리 중간에서 되는 이메일은 첫 글자에서도 된다
// 둘을 합치면 g 하나로 찾던 것과 가리는 결과가 같고, 덩어리마다 한 번만 훑는다
const EMAIL_HERE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/y;
const EMAIL_AT_RUN = /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
function maskEmails(text: string): string {
  let out = '';
  let from = 0;
  for (;;) {
    EMAIL_HERE.lastIndex = from;
    let m = EMAIL_HERE.exec(text);
    if (!m) {
      EMAIL_AT_RUN.lastIndex = from;
      m = EMAIL_AT_RUN.exec(text);
    }
    if (!m) return out + text.slice(from);
    out += `${text.slice(from, m.index)}[이메일]`;
    from = m.index + m[0].length;
  }
}

// JWT (header.payload.signature, base64url): 예전 정규식 /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g와 같은 결과.
// 그 정규식은 'eyJ-eyJ-eyJ-…'처럼 점 없는 덩어리에서 eyJ마다 덩어리 끝까지 훑고 되돌아와 길이의 제곱만큼 걸린다.
// 첫 조각([A-Za-z0-9_-]+)은 어느 eyJ에서 시작하든 같은 덩어리 끝에서 멈추므로(점은 덩어리 글자가 아니다), 그 뒤의 점·조각 확인 결과도 같다.
// 그래서 덩어리마다 가장 앞의 eyJ(덩어리 첫머리이거나 '-' 바로 뒤 = \b) 하나만 확인하면 결과가 같고, 덩어리마다 한 번만 훑는다
const TOKEN_RUN = /[A-Za-z0-9_-]+/g;
const TOKEN_SEG = /[A-Za-z0-9_-]*/y;
function segEnd(text: string, from: number): number {
  TOKEN_SEG.lastIndex = from;
  TOKEN_SEG.exec(text);
  return TOKEN_SEG.lastIndex;
}
function maskJwts(text: string): string {
  let out = '';
  let from = 0;
  TOKEN_RUN.lastIndex = 0;
  for (let m = TOKEN_RUN.exec(text); m; m = TOKEN_RUN.exec(text)) {
    const run = m[0];
    let k = run.indexOf('eyJ');
    while (k > 0 && run[k - 1] !== '-') k = run.indexOf('eyJ', k + 1);
    // eyJ 뒤에 한 글자 이상, 덩어리 끝이 점, 둘째 조각 한 글자 이상, 다시 점, 셋째 조각(비어도 됨)
    if (k === -1 || k + 3 >= run.length) continue;
    const end1 = m.index + run.length;
    if (text[end1] !== '.') continue;
    const end2 = segEnd(text, end1 + 1);
    if (end2 === end1 + 1 || text[end2] !== '.') continue;
    const end3 = segEnd(text, end2 + 1);
    out += `${text.slice(from, m.index + k)}[토큰]`;
    from = end3;
    TOKEN_RUN.lastIndex = end3;
  }
  return out + text.slice(from);
}

// 가릴 문자열 모양. 순서가 중요하다: JWT(점 셋)를 먼저 가려야 긴 토큰 규칙이 조각만 가리지 않는다
const SCRUB_RULES: Array<[RegExp, string] | ((text: string) => string)> = [
  // Bearer 토큰 (헤더 값을 그대로 찍은 경우)
  [/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [토큰]'],
  // JWT (header.payload.signature, base64url, maskJwts)
  maskJwts,
  // 이메일 주소 (maskEmails)
  maskEmails,
  // 쿼리의 비밀 값 (token=, sig=, password=, code=, ticket= 등)
  [
    /\b(token|access_token|refresh_token|sig|signature|password|code|ticket|secret|key)=([^&\s"']+)/gi,
    '$1=[가림]',
  ],
  // 32자 이상의 긴 영숫자 덩어리 (해시·API 키·링크 토큰). ULID(26자) 같은 공개 ID는 남긴다
  [/\b[A-Za-z0-9_-]{32,}\b/g, '[토큰]'],
];

/** 이메일·토큰처럼 보이는 문자열을 가린다 */
export function scrub(text: string): string {
  return SCRUB_RULES.reduce(
    (s, rule) => (typeof rule === 'function' ? rule(s) : s.replace(rule[0], rule[1])),
    text,
  );
}

/** 앞에서부터 max글자까지 (넘으면 끝에 …) */
export const clip = (text: string, max: number): string =>
  text.length > max ? `${text.slice(0, max - 1)}…` : text;

/** URL에서 쿼리(?)·조각(#)을 뺀다. 서명·토큰이 주로 거기 들어 있어서 */
export const stripQuery = (url: string): string => url.split(/[?#]/)[0];

/**
 * 같은 오류를 묶는 키: 출처 + (가린) 메시지 + 스택의 첫 "at" 줄의 SHA-256 (hex 64자).
 * 스택 전체를 쓰지 않는 이유: 화면 번들이 바뀌면 줄·열 번호가 달라져 같은 오류가 다른 행으로 흩어진다.
 * 첫 "at" 줄은 오류가 난 함수라 "어디서 난 같은 오류"를 가르기에 충분하다.
 */
export function fingerprintOf(source: string, message: string, stack?: string | null): string {
  const firstFrame =
    stack
      ?.split('\n')
      .map((l) => l.trim())
      .find((l) => l.startsWith('at ') || l.includes('@')) ?? '';
  return createHash('sha256').update(`${source}\n${message}\n${firstFrame}`).digest('hex');
}

/**
 * 화면이 보낸 상황 정보(context)를 정해 둔 칸만 골라 다듬는다. 저장 전 마지막 관문이다 (로그인 없이 받는 본문이라 믿지 않는다).
 *   - 아는 칸만 남긴다: 모르는 칸·잘못된 형식은 조용히 버린다 (오류 보고를 거절하면 그 오류는 영영 모른다)
 *   - 글자는 가리고(scrub) 자른다. 주소 칸(routes)은 쿼리·#을 떼어 토큰이 남지 않게 한다
 *   - queryKeys는 쿼리 "이름"만이다 (값은 화면이 애초에 보내지 않는다): 무엇이 열려 있었는지(?tab ?draft)만 안다
 * 남길 칸이 하나도 없으면 null (컬럼을 비워 둔다)
 */
export type ErrorContext = Record<string, string | number | boolean | string[]>;
export function cleanContext(raw: unknown): ErrorContext | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const str = (v: unknown, max: number) =>
    typeof v === 'string' && v ? clip(scrub(v), max) : undefined;
  const int = (v: unknown, max: number) =>
    typeof v === 'number' && Number.isFinite(v) && v >= 0
      ? Math.min(Math.round(v), max)
      : undefined;
  const list = (v: unknown, n: number, max: number, each: (s: string) => string = (s) => s) =>
    Array.isArray(v)
      ? v
          .filter((x): x is string => typeof x === 'string' && x.length > 0)
          .slice(0, n)
          .map((x) => clip(scrub(each(x)), max))
      : undefined;
  const all: Record<string, string | number | boolean | string[] | undefined> = {
    name: str(r.name, 100), // 오류 종류 (TypeError 등)
    kind:
      typeof r.kind === 'string' && ['error', 'rejection', 'boundary', 'chunk'].includes(r.kind)
        ? r.kind
        : undefined,
    chunk: r.chunk === true ? true : undefined, // 화면 조각을 못 불러온 오류 (배포 뒤 옛 탭)
    queryKeys: list(r.queryKeys, 10, 40),
    routes: list(r.routes, 3, 200, stripQuery), // 직전 화면 경로 (가장 최근이 앞)
    screen: str(r.screen, 20), // "1280x720"
    online: typeof r.online === 'boolean' ? r.online : undefined,
    sinceLoadMs: int(r.sinceLoadMs, 1_000_000_000),
  };
  const out: ErrorContext = {};
  for (const [k, v] of Object.entries(all)) if (v !== undefined) out[k] = v;
  return Object.keys(out).length ? out : null;
}
