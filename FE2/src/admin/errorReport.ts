// 관리자 '오류' 창의 순수 함수: 브라우저 요약, 원인 짐작, 복사용 보고서 (테스트: errorReport.test.ts — import 없이 node --test로 돈다)

/** GET /api/errors 한 줄 (BE admin.service.ts listErrors). context는 화면이 보낸 상황 정보를 서버가 다듬은 것 */
export type ErrorRow = {
  id: string;
  createdAt: string; // 처음 난 시각
  lastAt?: string; // 마지막으로 난 시각
  source?: string | null; // 'web' | 'server'
  release?: string | null;
  message: string;
  url: string | null;
  userId: string | null;
  userEmail?: string | null; // 가린 이메일
  count?: number;
  stack?: string | null;
  userAgent?: string | null;
  context?: {
    name?: string;
    kind?: string;
    chunk?: boolean;
    queryKeys?: string[];
    routes?: string[];
    screen?: string;
    online?: boolean;
    sinceLoadMs?: number;
  } | null;
};

const KIND: Record<string, string> = {
  error: '잡히지 않은 오류',
  rejection: '처리되지 않은 비동기 오류',
  boundary: '화면 표시 오류',
  chunk: '화면 파일 로딩',
};
export const kindLabel = (k?: string) => (k ? (KIND[k] ?? k) : '');

/** 브라우저·OS를 "Chrome 131 · Windows"처럼 짧게. 모르는 모양이면 원문 앞부분 */
export function browserOf(ua?: string | null): string {
  if (!ua) return '';
  const os = /Windows/.test(ua)
    ? 'Windows'
    : /iPhone|iPad/.test(ua)
      ? 'iOS'
      : /Android/.test(ua)
        ? 'Android'
        : /Mac OS X/.test(ua)
          ? 'macOS'
          : /Linux/.test(ua)
            ? 'Linux'
            : '';
  // 순서가 중요하다: Edge·Opera·삼성 인터넷 UA에도 Chrome이, Chrome UA에도 Safari가 들어 있다
  // (한 정규식의 | 는 UA 안에서 먼저 나오는 쪽을 잡아 Chrome이 Edge를 이긴다 → 이름마다 차례로 찾는다)
  const NAME: [string, string][] = [['Edg', 'Edge'], ['OPR', 'Opera'], ['SamsungBrowser', '삼성 인터넷'], ['Firefox', 'Firefox'], ['Chrome', 'Chrome'], ['Version', 'Safari']];
  let browser = ua.slice(0, 60);
  for (const [key, name] of NAME) {
    const m = new RegExp(`${key}/(\\d+)`).exec(ua);
    if (m) {
      browser = `${name} ${m[1]}`;
      break;
    }
  }
  return [browser, os].filter(Boolean).join(' · ');
}

/**
 * 아는 모양의 오류면 원인을 짐작해 한 줄로. 모르면 null.
 * 운영자가 "이게 버그인지, 사용자 쪽 사정인지"를 먼저 가르게 돕는 것이라 짧고 단정하지 않게 쓴다
 */
export function hintOf(row: Pick<ErrorRow, 'message' | 'context'>): string | null {
  const m = row.message;
  if (row.context?.chunk || /dynamically imported module|Importing a module script failed|Failed to fetch dynamically/i.test(m))
    return '업데이트 전에 열어 둔 탭에서 발생한 오류예요. 새로고침하면 해결돼요. 처음 발생하면 자동으로 한 번 새로고침해요.';
  if (row.context?.online === false) return '인터넷에 연결되지 않은 상태에서 발생했어요. 네트워크 연결을 확인해 주세요.';
  if (/Failed to fetch|NetworkError|Load failed|network error/i.test(m))
    return '네트워크 요청이 끊겼어요. 사용자 인터넷이나 서버 재시작(배포) 순간일 수 있어요.';
  if (/ResizeObserver loop/i.test(m)) return '브라우저의 ResizeObserver 경고예요. 화면에는 영향이 거의 없어요.';
  if (/QuotaExceeded|storage/i.test(m) && /quota/i.test(m)) return '브라우저 저장 공간이 가득 찼어요.';
  if (/Script error\.?$/i.test(m)) return '다른 출처(확장 프로그램 등)의 스크립트 오류라 내용이 가려졌어요.';
  if (/extension:\/\/|chrome-extension/i.test(m)) return '브라우저 확장 프로그램에서 난 오류로 보여요.';
  if (/is not defined|Cannot read propert|undefined is not|null is not/i.test(m)) return '코드 오류일 가능성이 커요. 스택의 첫 줄을 확인해 주세요.';
  return null;
}

/** 복사용 보고서: 이슈·채팅에 붙여 넣기 좋게 Markdown 코드 블록 안에 한 덩어리로 */
export function formatReport(row: ErrorRow, origin = ''): string {
  const c = row.context ?? {};
  const line = (k: string, v: unknown) => (v === undefined || v === null || v === '' ? null : `${k}: ${String(v)}`);
  const lines = [
    line('메시지', row.message),
    line('예상 원인', hintOf(row)),
    line('종류', [c.name, kindLabel(c.kind)].filter(Boolean).join(' · ')),
    line('오류 출처·배포 버전', [row.source, row.release].filter(Boolean).join(' · ')),
    line('횟수', row.count),
    line('처음', row.createdAt),
    line('마지막', row.lastAt),
    line('주소', row.url),
    line('쿼리 이름', c.queryKeys?.join(', ')),
    line('직전 화면', c.routes?.join(' ← ')),
    line('브라우저', browserOf(row.userAgent)),
    line('화면', c.screen),
    line('온라인', c.online === undefined ? undefined : c.online ? '예' : '아니요'),
    line('페이지를 연 뒤', c.sinceLoadMs === undefined ? undefined : `${Math.round(c.sinceLoadMs / 1000)}초`),
    line('사용자', row.userId ? `${row.userEmail ?? ''} (${row.userId})${origin ? ` ${origin}/#/users?q=${row.userId}` : ''}` : undefined),
    line('User-Agent', row.userAgent),
  ].filter(Boolean);
  return ['```', ...lines, ...(row.stack ? ['', '스택:', row.stack] : []), '```'].join('\n');
}
