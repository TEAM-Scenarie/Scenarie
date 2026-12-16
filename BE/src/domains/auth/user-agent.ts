// 브라우저가 보내는 User-Agent 문자열을 "Chrome · Windows" 같은 짧은 기기 이름으로 바꾸는 순수 함수.
//
// [어디에 쓰나]
//   - 로그인된 기기 목록(GET /me/sessions)의 기기 이름 (domains/users/session.service.ts)
//   - 새 기기 로그인 알림의 기준 (auth.service.ts의 startSession): 최근에 쓴 적 없는 "브라우저 + OS" 조합이면 새 기기로 본다
//
// [User-Agent 원문을 그대로 비교하지 않는 이유]
//   원문에는 브라우저 버전(Chrome/130.0.6723.92)이 들어 있어서, 브라우저가 자동 업데이트될 때마다 다른 기기처럼 보인다.
//   그러면 같은 컴퓨터에서 로그인해도 몇 주마다 "새 기기 로그인" 알림이 가서 알림을 무시하게 된다.
//   그래서 버전을 빼고 브라우저 종류와 OS만 남긴 이름으로 비교한다.
//   대신 같은 종류의 브라우저·OS를 쓰는 다른 컴퓨터는 구분하지 못한다. (알림을 덜 보내는 쪽을 택함)
//
// [외부 라이브러리를 쓰지 않는 이유]
//   기기 이름은 사용자가 "내 기기인지" 알아보는 데만 쓰고 권한 판단에는 쓰지 않으므로, 대표적인 경우만 맞으면 충분하다.
//   User-Agent는 클라이언트가 마음대로 바꿀 수 있는 값이라 정확하게 파싱해도 믿을 수 있는 값이 되지는 않는다.

const UNKNOWN_DEVICE = '알 수 없는 기기';

// 위에서부터 차례로 검사한다. 순서가 중요하다:
//   Edge·Opera·삼성·웨일·카카오톡 인앱 브라우저는 User-Agent에 "Chrome"과 "Safari"도 같이 적고,
//   Chrome은 "Safari"도 같이 적기 때문에, 더 구체적인 것을 먼저 확인해야 한다.
const BROWSERS: [RegExp, string][] = [
  [/KAKAOTALK/i, '카카오톡'],
  [/NAVER\(inapp/i, '네이버 앱'],
  [/Edg(e|A|iOS)?\//, 'Edge'],
  [/OPR\/|Opera/, 'Opera'],
  [/SamsungBrowser\//, 'Samsung Internet'],
  [/Whale\//, 'Whale'],
  [/Firefox\/|FxiOS\//, 'Firefox'],
  [/Chrome\/|CriOS\//, 'Chrome'],
  [/Version\/[\d.]+.*Safari\//, 'Safari'],
];

const OSES: [RegExp, string][] = [
  [/Windows NT/, 'Windows'],
  [/iPhone|iPod/, 'iOS'],
  [/iPad/, 'iPadOS'],
  [/Android/, 'Android'],
  [/CrOS/, 'ChromeOS'],
  [/Mac OS X|Macintosh/, 'macOS'],
  [/Linux/, 'Linux'],
];

const pick = (ua: string, table: [RegExp, string][]): string | undefined =>
  table.find(([pattern]) => pattern.test(ua))?.[1];

/**
 * User-Agent → 기기 이름.
 *   "Mozilla/5.0 (Windows NT 10.0; Win64; x64) ... Chrome/130.0.0.0 Safari/537.36" → "Chrome · Windows"
 *   알아볼 수 없는 부분은 빼고, 둘 다 모르면 "알 수 없는 기기"
 */
export function describeDevice(userAgent: string | null | undefined): string {
  const ua = userAgent?.trim();
  if (!ua) return UNKNOWN_DEVICE;
  const parts = [pick(ua, BROWSERS), pick(ua, OSES)].filter(Boolean);
  return parts.length > 0 ? parts.join(' · ') : UNKNOWN_DEVICE;
}

/**
 * 이번 로그인의 기기가 최근에 쓰던 기기 목록에 없는지 (= 새 기기 로그인 알림을 보낼지).
 *   knownUserAgents: 최근 로그인·재발급에 쓰인 User-Agent 원문들 (refresh_tokens.user_agent)
 * 목록이 비어 있으면(최근에 쓴 기기가 없음) 어떤 기기든 새 기기다.
 * 가입 후 첫 로그인은 알림을 보내 봐야 의미가 없어 제외하는데, 그 판단은 부르는 쪽(auth.service.ts의 startSession)이
 * 계정의 마지막 로그인 시각으로 한다. 목록이 비어 있는 것만으로는 "첫 로그인"과 "오래 쓰지 않은 계정"을 구분할 수 없기 때문이다.
 */
export function isNewDevice(
  userAgent: string | null | undefined,
  knownUserAgents: (string | null)[],
): boolean {
  const device = describeDevice(userAgent);
  return !knownUserAgents.some((known) => describeDevice(known) === device);
}
