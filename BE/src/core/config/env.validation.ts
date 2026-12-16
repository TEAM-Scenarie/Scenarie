// 환경변수(.env) 목록과 검증 규칙. (Flask의 config.py 역할)
//
// [왜 검증하나?]
//   .env에 값이 빠졌거나 오타가 있으면, 보통은 그 값을 처음 쓰는 순간(예: 첫 로그인)에야 터진다.
//   여기서 서버 시작 시점에 한 번에 검사해서, 잘못된 설정이면 서버가 아예 뜨지 않게 한다.
//     예) 환경변수 설정 오류 (.env를 고친 뒤 다시 실행하세요):
//           - FILE_MAX_BYTES: 숫자만 쓸 수 있습니다 (단위·기호 없이, 예: 20971520) (현재 값: "20971520~")
//
// [값 읽는 법]
//   constructor(private readonly config: ConfigService<Env, true>) {}
//   this.config.get('PORT', { infer: true })  → number 타입으로 나온다 (아래 규칙에서 변환된 값)
//
// [새 환경변수 추가하는 법]
//   1) 아래 envSchema에 규칙 추가
//   2) .env.example에도 같은 키와 설명 추가 (팀원이 무엇을 채워야 하는지 알 수 있게)
import { isIP } from 'node:net';
import { z } from 'zod';

// "a,b,c" → ['a', 'b', 'c']. 비어 있으면 []
const csv = z
  .string()
  .default('')
  .transform((v) =>
    v
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  );

// .env의 숫자 값. 사용: num(z.coerce.number(NUMBER).int(INT).positive(POSITIVE).default(3000))
//   - 앞뒤 공백은 무시하고, 빈 값("PORT=")은 설정하지 않은 것으로 본다 → 기본값을 쓴다
//   - 숫자로 바꿀 수 없는 값("20971520~", "20MB")은 알아보기 쉬운 한국어 메시지로 알려준다
//     (zod 기본 메시지 "Expected number, received nan"은 무엇이 틀렸는지 알기 어렵다)
const NUMBER = { error: '숫자만 쓸 수 있습니다 (단위·기호 없이, 예: 20971520)' };
const INT = '정수여야 합니다';
const POSITIVE = '0보다 커야 합니다';
const NON_NEGATIVE = '0 이상이어야 합니다';
const num = <T extends z.ZodTypeAny>(schema: T) =>
  z.preprocess((v) => (typeof v === 'string' ? v.trim() || undefined : v), schema);

// 기간 문자열의 단위 → 초
const DURATION_UNIT_SEC: Record<string, number> = { s: 1, m: 60, h: 3600, d: 86400 };

// AI 사용량 단가의 허용 범위. 환경변수(기본값)와 운영자 명령(계정별 값, usage.service.ts)이 같이 쓴다.
//   단가: 저장 칸(usage_entries.unit_price_krw, workspaces.ai_image_unit_price_krw)이 DECIMAL(10,2)라서 1억 원 미만, 소수 둘째 자리까지.
//         넘는 값으로 서버가 뜨면 생성 요청마다 사용량 예약이 DB 오류로 실패한다.
export const MAX_UNIT_PRICE_KRW = 99_999_999.99;
/** 소수 둘째 자리까지인지 (부동소수 오차는 허용) */
export const hasAtMostTwoDecimals = (v: number) => Math.abs(Math.round(v * 100) - v * 100) <= 1e-6;

// TRUSTED_PROXIES 한 항목이 Express(proxy-addr)가 이해하는 형식인지.
// 틀린 값은 서버 시작 중 app.set('trust proxy')에서 알아보기 어려운 TypeError로 터지므로 여기서 미리 알려준다
const PROXY_NAMES = ['loopback', 'linklocal', 'uniquelocal'];
function isTrustedProxyEntry(entry: string): boolean {
  if (PROXY_NAMES.includes(entry)) return true;
  const [addr, prefix, ...rest] = entry.split('/');
  const kind = isIP(addr);
  if (!kind || rest.length) return false;
  if (prefix === undefined) return true;
  if (/^\d+$/.test(prefix)) return Number(prefix) <= (kind === 4 ? 32 : 128);
  return kind === 4 && isIP(prefix) === 4; // 172.16.0.0/255.240.0.0 같은 넷마스크 표기
}

// 관리자 서버의 손으로 정한 주소(ADMIN_BIND)·허용 대역(ADMIN_ALLOW_CIDRS). IPv4만 받는다 (src/admin/admin-access.ts가 IPv4로만 계산).
// 0.0.0.0은 "모든 카드에 열기"라 받지 않는다: 인터넷 쪽 카드에도 열려 로컬·VPN 전용이 깨진다.
// 대역은 /8보다 좁아야 한다: /0·/1 같은 값은 사실상 모든 주소를 허용해 실수 한 번으로 바깥에 열린다
const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const isIpv4 = (v: string) => IPV4.test(v) && v.split('.').every((n) => Number(n) <= 255);
const adminBindList = csv.refine((list) => list.every((a) => isIpv4(a) && a !== '0.0.0.0'), {
  message: 'IPv4 주소를 쉼표로 적어 주세요 (0.0.0.0은 안 됩니다)',
});
const adminCidrList = csv.refine(
  (list) =>
    list.every((c) => {
      const [addr, bits, ...rest] = c.split('/');
      return !rest.length && isIpv4(addr) && /^\d+$/.test(bits ?? '') && +bits >= 8 && +bits <= 32;
    }),
  { message: "'10.147.17.0/24'처럼 IPv4 대역(/8~/32)을 쉼표로 적어 주세요" },
);

// 공개된 예시 값이라 운영 DB 비밀번호로 쓰면 안 되는 값 (.env.example, docker/compose.yml의 개발용 값 포함)
const WELL_KNOWN_DB_PASSWORDS = ['root', 'scenarie', 'password', 'mysql', 'change-me', 'changeme'];

/** mysql://·redis:// 주소의 비밀번호 (없거나 주소를 읽을 수 없으면 '') */
function urlPassword(raw: string): string {
  try {
    return decodeURIComponent(new URL(raw).password);
  } catch {
    return '';
  }
}

export const envSchema = z
  .object({
    // ---------- 앱 ----------
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    // 이 프로세스가 하는 일 (#17). all = API + 작업 큐 워커·주기 정리 (개발·테스트 기본)
    //   api    = HTTP만 (워커·정리·시작 시 채우기를 띄우지 않아 재시작이 빠르다)
    //   worker = 워커·정리만 (dist/worker.js, HTTP를 열지 않는다. 리더 잠금을 쥔 한 대만 돈다)
    // app.module.ts는 이 값을 process.env에서 바로 읽는다 (모듈 목록은 설정 검증보다 먼저 정해진다). 여기서는 오타만 막는다
    PROCESS_ROLE: z.enum(['all', 'api', 'worker']).default('all'),
    // .env 값은 전부 문자열이라 숫자로 변환한다 (위의 num 참고)
    PORT: num(z.coerce.number(NUMBER).int(INT).positive(POSITIVE).default(3000)),
    // 받을 주소. 서버는 host 네트워크로 돌아 0.0.0.0이면 LAN에도 열리므로 127.0.0.1로 둔다 (docker/compose.server.yml)
    HOST: z.string().default('0.0.0.0'),
    CORS_ORIGINS: csv, // 요청을 허용할 프론트 주소 목록
    APP_WEB_URL: z.url().default('http://localhost:5173'), // 메일 링크에 쓰는 프론트 주소
    // 이 API 서버의 외부 주소. 파일 다운로드 URL처럼 "API 주소가 들어간 링크"를 만들 때 쓴다
    API_PUBLIC_URL: z.url().default('http://localhost:3000'),
    // X-Forwarded-For를 믿을 리버스 프록시 주소 (app.setup.ts의 trust proxy). 요청 한도·세션 IP·새 기기 알림이 이 값에 달려 있다.
    //   앱이 보는 접속 주소는 "바로 앞에서 연결한 곳"이다. docker compose로 띄우면 호스트의 프록시가 127.0.0.1:3000으로
    //   연결해도 컨테이너에는 Docker 브리지 게이트웨이(예: 172.18.0.1)로 보인다. 그래서 127.0.0.1만 적으면 맞지 않고,
    //   모든 사용자가 같은 IP로 잡혀 로그인 5회/분 같은 한도를 플랫폼 전체가 나눠 쓰게 된다.
    //   쓸 수 있는 값: IP, IP/프리픽스(CIDR), 또는 이름 loopback(127.0.0.0/8·::1) · uniquelocal(10/8·172.16/12·192.168/16·fc00::/7) · linklocal
    TRUSTED_PROXIES: csv.refine(
      (list) => list.every(isTrustedProxyEntry),
      'IP, IP/프리픽스(예: 172.16.0.0/12), 또는 loopback·uniquelocal·linklocal만 쓸 수 있습니다',
    ),

    // ---------- DB ----------
    DATABASE_URL: z.string().startsWith('mysql://'),

    // ---------- 인증 ----------
    // JWT 서명 비밀키. 짧으면 무차별 대입으로 뚫릴 수 있어서 32자 이상 강제
    JWT_ACCESS_SECRET: z.string().min(32),
    // Access Token 수명. "15m" 형식으로 쓰고, 여기서 초 단위 숫자(900)로 바꿔둔다.
    // (JWT 라이브러리가 아무 문자열이나 받지 않고 정해진 형식만 받기 때문에 미리 검증·변환)
    JWT_ACCESS_EXPIRES_IN: z
      .string()
      .regex(/^\d+[smhd]$/, '예: 900s, 15m, 1h, 1d')
      .default('15m')
      .transform((v) => Number(v.slice(0, -1)) * DURATION_UNIT_SEC[v.slice(-1)]),
    JWT_REFRESH_EXPIRES_DAYS: num(z.coerce.number(NUMBER).int(INT).positive(POSITIVE).default(14)),
    // refresh 회전 유예(초). 방금 회전된 토큰이 이 시간 안에 다시 오면 재사용으로 보지 않는다 (token.service.ts의 rotate).
    // 같은 브라우저의 여러 탭이 거의 동시에 재발급을 요청하는 경우를 위한 값이다. 0이면 끈다 (모든 재사용을 바로 폐기).
    // 길게 두면 재사용 감지가 그만큼 늦어지므로 60초를 넘지 못하게 한다
    REFRESH_REUSE_GRACE_SECONDS: num(
      z.coerce
        .number(NUMBER)
        .int(INT)
        .min(0, NON_NEGATIVE)
        .max(60, '60 이하여야 합니다 (길수록 재사용 감지가 늦어집니다)')
        .default(10),
    ),

    // ---------- 소셜 로그인: 구글 (비워두면 소셜 로그인 비활성) ----------
    GOOGLE_CLIENT_ID: z.string().optional(),
    GOOGLE_CLIENT_SECRET: z.string().optional(),
    OAUTH_CALLBACK_BASE_URL: z.url().optional(),

    // ---------- 메일 (console = 서버 로그에 출력) ----------
    MAIL_DRIVER: z.enum(['console', 'smtp']).default('console'),
    MAIL_FROM: z.string().default('Scenarié <no-reply@scenarie.xyz>'),
    SMTP_HOST: z.string().optional(),
    SMTP_PORT: num(z.coerce.number(NUMBER).int(INT).positive(POSITIVE).optional()),
    SMTP_USER: z.string().optional(),
    SMTP_PASS: z.string().optional(),
    // 기본은 TLS 필수 (465는 처음부터 TLS, 그 외 포트는 STARTTLS를 못 하면 보내지 않음).
    // TLS가 없는 메일 서버로 보내야 할 때만 true. 운영에서는 같은 서버 안(127.0.0.1)의 릴레이에만 허용한다
    SMTP_ALLOW_INSECURE: z
      .enum(['true', 'false'])
      .default('false')
      .transform((v) => v === 'true'),

    // ---------- 오류 수집 (domains/error-reports) ----------
    // 처음 보는 오류(서버 500·화면 오류)가 기록되면 이 주소로 메일 한 통. 비우면 보내지 않는다 (기록은 그대로 DB에 남는다)
    ERROR_ALERT_EMAIL: z.preprocess((v) => (v === '' ? undefined : v), z.email().optional()),

    // ---------- 초대 (domains/invitations/invitation.service.ts) ----------
    // 같은 워크스페이스에서 같은 이메일로 초대 메일을 다시 보내려면 기다려야 하는 시간(초). 0이면 끈다.
    // 재발송 버튼을 연달아 누르거나 일괄 초대에 같은 주소를 반복해 넣어 한 사람에게 메일이 쏟아지는 것을 막는다.
    // 메일 발송이 실패해 다시 보낼 때도 이 시간만큼 기다려야 하므로 너무 길게 두지 않는다 (최대 1시간)
    INVITATION_RESEND_INTERVAL_SECONDS: num(
      z.coerce
        .number(NUMBER)
        .int(INT)
        .min(0, NON_NEGATIVE)
        .max(3600, '3600 이하여야 합니다 (길수록 실패한 초대를 다시 보내기까지 오래 기다립니다)')
        .default(60),
    ),

    // ---------- 파일 저장소 ----------
    STORAGE_DRIVER: z.enum(['local', 's3']).default('local'),
    STORAGE_LOCAL_ROOT: z.string().default('./uploads'),
    // STORAGE_DRIVER=s3일 때만 쓴다 (S3 호환: Garage·MinIO·R2·AWS). 비어 있으면 기동할 때 멈춘다 (storage.service.ts)
    //   Garage 예: S3_ENDPOINT=http://127.0.0.1:3900, S3_REGION=garage, S3_BUCKET=scenarie-files
    S3_ENDPOINT: z.preprocess((v) => (v === '' ? undefined : v), z.string().url().optional()),
    S3_REGION: z.string().default('garage'),
    S3_BUCKET: z.preprocess((v) => (v === '' ? undefined : v), z.string().optional()),
    S3_ACCESS_KEY_ID: z.preprocess((v) => (v === '' ? undefined : v), z.string().optional()),
    S3_SECRET_ACCESS_KEY: z.preprocess((v) => (v === '' ? undefined : v), z.string().optional()),
    // 20MB (기능 명세 D)
    FILE_MAX_BYTES: num(
      z.coerce
        .number(NUMBER)
        .int(INT)
        .positive(POSITIVE)
        .default(20 * 1024 * 1024),
    ),
    // 파일 다운로드 서명 URL의 비밀키 (core/common/utils/signed-url.ts). 비우면 JWT_ACCESS_SECRET에서 파생한다
    // .env에 "FILE_URL_SECRET=" 처럼 빈 값으로 두면 없는 것으로 본다 (빈 문자열이 32자 검사에 걸리지 않도록)
    // 단, 이 경우에도 ConfigService.get은 process.env의 ''를 돌려주므로 값을 읽을 때는 반드시
    // core/config/file-url-secret.ts의 configuredFileUrlSecret을 거친다 (빈 문자열이 서명 키가 되지 않게)
    FILE_URL_SECRET: z.preprocess((v) => (v === '' ? undefined : v), z.string().min(32).optional()),

    // ---------- 작업 큐 (AI 시안 생성·계정 메일, BullMQ) ----------
    REDIS_URL: z.string().startsWith('redis://').default('redis://127.0.0.1:6379'),
    // 큐의 Redis 키 앞에 붙는 이름. 같은 Redis DB를 쓰는 앱끼리 서로의 작업을 가져가지 않게 나눌 때 바꾼다.
    // (예: 동시에 실행되는 e2e 테스트 파일마다 다른 값 → test/setup-env.ts). 기본값 bull은 BullMQ 기본값과 같다
    QUEUE_PREFIX: z
      .string()
      .regex(/^[A-Za-z0-9_-]+$/, '영문·숫자·_·-만 쓸 수 있습니다')
      .default('bull'),

    // ---------- AI 시안 생성 (2차) ----------
    // mock   : 실제 AI 대신 브리프 내용을 그린 가짜 이미지를 만든다 (키 없이 개발·테스트)
    // openai : OpenAI 호환 이미지 생성 API (POST {AI_BASE_URL}/images/generations). BizRouter 등
    AI_PROVIDER: z.enum(['mock', 'openai']).default('mock'),
    AI_BASE_URL: z.preprocess((v) => (v === '' ? undefined : v), z.url().optional()),
    AI_API_KEY: z.preprocess((v) => (v === '' ? undefined : v), z.string().optional()),
    AI_IMAGE_MODEL: z.preprocess((v) => (v === '' ? undefined : v), z.string().optional()),
    // 있으면 이미지 전에 이 글 모델(Qwen 등, 같은 AI_BASE_URL의 /chat/completions)로 의견을 프롬프트로 정리한다. 비우면 바로 이미지
    AI_TEXT_MODEL: z.preprocess((v) => (v === '' ? undefined : v), z.string().optional()),
    AI_IMAGE_SIZE: z
      .string()
      .regex(/^\d+x\d+$/, '예: 1024x1024')
      .default('1024x1024'),
    // mock이 이미지를 만드는 데 걸리는 척하는 시간 (진행 상태 표시를 테스트하려고)
    AI_MOCK_DELAY_MS: num(z.coerce.number(NUMBER).int(INT).min(0, NON_NEGATIVE).default(1500)),

    // ---------- AI 사용량 (3차, domains/usage/usage.service.ts) ----------
    // 두 값 모두 기본값이다. 워크스페이스에 운영자가 따로 정한 값(workspaces.ai_*)이 있으면 그 값을 쓴다
    // 이미지 1장당 고객 청구 단가(원). 가격이 정해지기 전까지는 0 (사용량만 기록)
    AI_IMAGE_UNIT_PRICE_KRW: num(
      z.coerce
        .number(NUMBER)
        .min(0, NON_NEGATIVE)
        .max(MAX_UNIT_PRICE_KRW, `${MAX_UNIT_PRICE_KRW}원 이하여야 합니다`)
        .refine(hasAtMostTwoDecimals, '소수 둘째 자리까지만 쓸 수 있습니다')
        .default(0),
    ),

    // ---------- 요금제 (domains/plans, redeem-codes/license.rules.ts) ----------
    // 가입 크레딧(원): 계정이 처음 작업실을 만들 때 한 번 주는 크레딧 (credits/credit.ledger.ts). 무료 계정은 이 크레딧으로만 AI 시안을 만든다.
    // 2,500원은 운영자가 정한 값. 0이면 주지 않는다. 바꾸면 그 뒤에 처음 작업실을 만드는 계정부터 적용된다
    // 판별 만들기 한도(대표인 작업실 수·작업실마다 프로젝트 수)는 관리자 '요금제'에서 판마다 정한다 (plan_entitlements, plans/billing-account.ts).
    // 이 값은 그 한도를 검사할지 말지만 정한다. e2e는 끈다: 테스트는 계정 하나로 여러 작업실·프로젝트를 쓰고,
    // 한도 행은 DB 하나를 같이 쓰는 모든 테스트 파일이 보므로 파일마다 바꿀 수 없다 (test/e2e-env.ts, workspace-licenses.e2e-spec.ts가 켜고 본다)
    PLAN_CREATE_LIMITS: z.enum(['on', 'off']).default('on'),
    // 모든 요금제는 크레딧 안에서만 AI 시안을 만든다 (usage.service.ts reserve [크레딧]). false = 크레딧 없이도 만든다 (e2e)
    FREE_CREDIT_ONLY: z.enum(['true', 'false']).default('true'),
    // FREE 계정의 주간 무료 크레딧(원). 매주 수요일 12시(한국 시간)에 처음으로 돌아간다 (domains/credits/weekly-credit.rules.ts). 0 = 주지 않음
    FREE_WEEKLY_CREDIT_KRW: num(
      z.coerce
        .number(NUMBER)
        .int(INT)
        .min(0, '0 이상이어야 합니다')
        .max(10_000_000, '10000000 이하여야 합니다')
        .default(5000),
    ),

    // ---------- 자동결제 구독 (domains/billing, 토스페이먼츠 자동결제(빌링)) ----------
    // 토스페이먼츠 개발자센터의 API 키. 클라이언트 키(test_ck_·live_ck_)는 화면이 카드 등록 창을 열 때, 시크릿 키(test_sk_·live_sk_)는
    // 서버가 빌링키 발급·결제·취소를 부를 때 쓴다 (Basic 인증 '시크릿 키:'). 둘 다 비우면 가짜 결제(MockPaymentProvider)를 쓴다:
    // 개발·테스트에서는 키 없이 흐름 전체를 돌려 볼 수 있고, 운영(production)에서는 가짜 결제로 PRO를 공짜로 받지 않게 결제를 끈다
    // (구독 API가 503 BILLING_UNAVAILABLE "결제 준비 중이에요"). 실제 키는 토스페이먼츠 가맹 계약(자동결제 별도 심사) 뒤에 받는다
    TOSS_CLIENT_KEY: num(z.string().optional()),
    TOSS_SECRET_KEY: num(z.string().optional()),
    // 빌링키를 DB에 암호화해 둘 때 쓰는 키 (core/common/utils/sealed-secret.ts). 토스 키가 있으면 꼭 넣는다 (아래 규칙).
    // 비워 두면(가짜 결제일 때만) JWT_ACCESS_SECRET에서 파생한다. 한 번 정하면 바꾸지 않는다: 바꾸면 저장된 빌링키를 풀 수 없어
    // 모든 구독자가 카드를 다시 등록해야 한다. 32자 이상 (openssl rand -hex 32)
    BILLING_SECRET_KEY: num(
      z.string().min(32, '32자 이상이어야 합니다 (openssl rand -hex 32)').optional(),
    ),
    // 개인정보 칸(전화번호·탈퇴자 결제 기록) 암호화 키와, 암호화한 이메일을 정확히 찾는 색인 키 (core/common/utils/pii.ts).
    // 운영에서는 둘 다 꼭 넣는다(아래 규칙). 비워 두면(개발·테스트) JWT_ACCESS_SECRET에서 파생한다.
    // 암호화 키를 바꿀 때는 옛 키를 PII_SECRET_KEY_OLD에 옮겨 둔다(읽을 때 옛 키로도 푼다). 색인 키는 바꾸지 않는다: 바꾸면 기존 색인으로 못 찾는다
    PII_SECRET_KEY: num(
      z.string().min(32, '32자 이상이어야 합니다 (openssl rand -hex 32)').optional(),
    ),
    PII_SECRET_KEY_OLD: num(z.string().min(32, '32자 이상이어야 합니다').optional()),
    PII_INDEX_KEY: num(
      z.string().min(32, '32자 이상이어야 합니다 (openssl rand -hex 32)').optional(),
    ),

    // ---------- 납품 (3차) ----------
    // 납품 파일 1개 최대 크기. 영상이 있어서 일반 업로드(FILE_MAX_BYTES)보다 크고, 메모리 대신 임시 파일로 받는다
    DELIVERY_FILE_MAX_BYTES: num(
      z.coerce
        .number(NUMBER)
        .int(INT)
        .positive(POSITIVE)
        .default(500 * 1024 * 1024), // 500MB
    ),
    // 요청 하나(본문 포함)를 다 받기까지 기다리는 최대 시간(초). 0이면 제한하지 않는다. (app.setup.ts의 applyHttpTimeouts)
    // Node 기본값 300초로는 큰 납품 파일이 느린 회선에서 끝까지 올라오지 못한다.
    // 기본 3600초 = 500MB를 약 1.2Mbps로 올리는 시간. DELIVERY_FILE_MAX_BYTES를 늘리면 이 값도 같이 늘린다
    HTTP_REQUEST_TIMEOUT_SEC: num(
      z.coerce
        .number(NUMBER)
        .int(INT)
        .min(0, NON_NEGATIVE)
        .max(86_400, '86400(하루) 이하여야 합니다')
        .default(3600),
    ),
    // 업로드 본문이 이 시간(초) 동안 한 바이트도 오지 않으면 그 업로드를 끊는다 (408 REQUEST_TIMEOUT, files/upload.guards.ts).
    // 본문 일부만 보내고 멈춘 채 연결만 열어 둔 업로드가 업로드 칸(사용자당 2건, 서버 전체 종류별 4건)을 계속 차지하지 않게 한다.
    // 전체 시간이 아니라 "멈춘 시간"만 센다: 느려도 조금씩 계속 올라오는 업로드(예: 8KB/s로 3MB, 약 6분)는 끊지 않는다.
    // 너무 짧으면 순간적으로 끊겼다 이어지는 모바일 회선의 업로드까지 끊기므로 기본 60초, 최대 600초
    UPLOAD_IDLE_TIMEOUT_SEC: num(
      z.coerce
        .number(NUMBER)
        .int(INT)
        .positive(POSITIVE)
        .max(600, '600 이하여야 합니다 (길수록 멈춘 업로드가 업로드 칸을 오래 차지합니다)')
        .default(60),
    ),
    // 납품(SENT) 뒤 광고주가 응답하지 않을 때 수령 확인 리마인더 메일을 보낼 날짜 (납품 후 며칠째, 쉼표로 구분, 오름차순)
    // 예: "3,7" → 3일·7일 뒤. 비우거나 "0"이면 보내지 않는다. (domains/deliveries/delivery-reminder.service.ts)
    DELIVERY_REMINDER_DAYS: z
      .string()
      .default('3,7')
      .transform((v, ctx) => {
        const raw = v.trim();
        if (raw === '' || raw === '0') return [];
        const days = raw.split(',').map((s) => Number(s.trim()));
        const ok =
          days.length <= 5 &&
          days.every(
            (d, i) => Number.isInteger(d) && d >= 1 && d <= 365 && (i === 0 || d > days[i - 1]),
          );
        if (!ok) {
          ctx.addIssue({
            code: 'custom',
            message:
              '1~365 사이의 정수를 오름차순으로 최대 5개까지 쉼표로 구분해 쓰세요 (예: 3,7). 끄려면 0',
          });
          return z.NEVER;
        }
        return days;
      }),
    // 납품 뒤 이 일수가 지나도록 광고주가 수령 확인·수정 요청을 하지 않으면 시스템이 수령 확정한다. 0이면 끈다.
    // 기한은 납품할 때 정해 광고주에게 알리므로(deliveries.auto_accept_at), 값을 바꿔도 이미 납품한 회차의 기한은 그대로다.
    // 0으로 바꾸면 이미 정해진 기한이 지나도 자동 확정하지 않는다 (끄는 스위치)
    DELIVERY_AUTO_ACCEPT_DAYS: num(
      z.coerce
        .number(NUMBER)
        .int(INT)
        .min(0, NON_NEGATIVE)
        .max(365, '365 이하여야 합니다')
        .default(14),
    ),

    // ---------- 관리자 (로컬·VPN 전용, 05_admin_access.md) ----------
    // 관리자 서버를 ZeroTier 주소에도 열지. auto = 시작할 때 ZeroTier 카드를 찾아 그 주소에 열고 그 대역을 허용, off = 127.0.0.1만.
    // 이유와 동작은 src/admin/admin-access.ts 상단 [ZeroTier로 다른 컴퓨터에서 열기]
    ADMIN_ZEROTIER: num(z.enum(['auto', 'off']).default('auto')),
    // 새 계정 만들기(이메일 가입·구글 첫 로그인)를 받을지. false면 이미 있는 계정만 로그인할 수 있다 (출시 전 임시로 닫아 둘 때)
    SIGNUP_OPEN: z.enum(['true', 'false']).default('true'),
    // 손으로 더 허용할 접속 대역 (쉼표 목록, 예: 10.8.0.0/24). 루프백은 늘 허용. 다른 VPN을 쓸 때 ADMIN_BIND와 같이 정한다
    ADMIN_ALLOW_CIDRS: adminCidrList,
    // 127.0.0.1 말고 더 열 주소 (쉼표 목록, IPv4). 그 주소로 들어오는 접속도 ADMIN_ALLOW_CIDRS 안이어야 받는다
    ADMIN_BIND: adminBindList,
    // 로컬 관리자 서버(npm run admin:web, src/admin/main.ts)의 포트. 127.0.0.1(+ 위 주소들)에 같은 포트로 열린다
    // 둘 다 있으면 ZeroTier·ADMIN_BIND 입구를 HTTPS로 연다 (127.0.0.1은 http 그대로). 보안 쿠키·비밀번호 칸이 http에서 막혀서.
    //   개발서버는 deploy-rolling.sh가 사설 인증서를 /srv/scenarie/admin-tls에 만든다 (compose.server.yml admin)
    ADMIN_TLS_CERT: z.preprocess((v) => (v === '' ? undefined : v), z.string().optional()),
    ADMIN_TLS_KEY: z.preprocess((v) => (v === '' ? undefined : v), z.string().optional()),
    ADMIN_PORT: num(z.coerce.number(NUMBER).int(INT).positive(POSITIVE).default(3100)),
    // 첫 관리자(OWNER) 만들기에만 쓰는 값. 관리자 계정이 하나도 없을 때 로그인 화면의 '첫 관리자 만들기'가 이 값을 묻는다.
    // 관리자가 한 명이라도 생기면 이 값으로는 아무것도 할 수 없다 (예전 x-admin-token 로그인은 없앴다, src/admin/admin-auth.service.ts).
    // 비워 두면 첫 관리자를 만들 수 없다. 짧으면 같은 컴퓨터의 다른 프로그램이 맞혀 볼 수 있어 32자 이상 (openssl rand -hex 24)
    ADMIN_TOKEN: num(
      z.string().min(32, '32자 이상이어야 합니다 (openssl rand -hex 24)').optional(),
    ),
    // 관리자 2단계 인증 비밀값을 DB에 암호화해 둘 때 쓰는 키 (src/admin/totp.ts sealSecret). 비워 두면 관리자 서버가 시작하지 않는다.
    // 한 번 정하면 바꾸지 않는다: 바꾸면 이미 등록한 2단계 인증을 풀 수 없어 모두 다시 등록해야 한다
    // (npm run admin:reset-owner-2fa 로 OWNER부터 다시 등록). 32자 이상 (openssl rand -hex 32)
    ADMIN_SECRET_KEY: num(
      z.string().min(32, '32자 이상이어야 합니다 (openssl rand -hex 32)').optional(),
    ),
    // 관리자 서버가 서빙할 화면 빌드 폴더 (FE2 npm run build:admin 결과). 상대 경로는 서버를 실행한 폴더 기준.
    // 비워 두면 ../FE2/dist-admin (BE 폴더에서 실행할 때 저장소 안의 FE2 빌드). src/admin/admin-web.ts
    ADMIN_WEB_DIR: num(z.string().min(1).optional()),
  })
  // 값 하나만 봐서는 판단할 수 없는, 여러 값을 함께 봐야 하는 규칙
  .superRefine((env, ctx) => {
    const fail = (path: string, message: string) =>
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: [path], message });

    if (env.NODE_ENV === 'production') {
      // 운영에서는 실제 메일 발송만 허용한다 (core/infra/mail/mail.service.ts 참고)
      if (env.MAIL_DRIVER === 'console') {
        fail('MAIL_DRIVER', '운영(production)에서는 console을 쓸 수 없습니다. smtp로 설정하세요.');
      }
      // .env.example의 예시 비밀키를 그대로 운영에 쓰는 실수 방지 (누구나 토큰을 위조할 수 있게 됨)
      // 파생 키로 두면 JWT 비밀키를 바꾸는 순간 암호화한 개인정보를 모두 못 읽는다
      for (const key of ['PII_SECRET_KEY', 'PII_INDEX_KEY'] as const) {
        if (!env[key]) fail(key, '운영에서는 필요합니다 (openssl rand -hex 32).');
      }
      if (env.JWT_ACCESS_SECRET.startsWith('change-me')) {
        fail('JWT_ACCESS_SECRET', '예시 값입니다. openssl rand -base64 48 로 만든 값을 넣으세요.');
      }
      // 메일 링크(토큰 포함)·파일 서명 URL·쿠키를 주고받는 주소는 https여야 한다 (평문 http면 중간에서 보인다)
      for (const key of ['APP_WEB_URL', 'API_PUBLIC_URL'] as const) {
        if (!env[key].startsWith('https://')) fail(key, '운영에서는 https:// 주소여야 합니다.');
      }
      // credentials: true(쿠키 허용)와 함께 쓰는 CORS 허용 주소는 정확한 https 주소만 받는다.
      // "*"나 http 주소를 허용하면 다른 사이트에서 로그인된 사용자 이름으로 API를 부를 수 있다
      for (const origin of env.CORS_ORIGINS) {
        if (!/^https:\/\/[^*\s]+$/.test(origin)) {
          fail(
            'CORS_ORIGINS',
            `운영에서는 https:// 로 시작하는 정확한 주소만 허용합니다: ${origin}`,
          );
        }
      }
      // 메일에는 1회용 토큰 링크가 들어 있어 암호화 없이 네트워크를 지나가면 안 된다.
      // 같은 서버 안의 릴레이(예: postfix)로 넘기는 경우만 평문을 허용한다
      if (
        env.MAIL_DRIVER === 'smtp' &&
        env.SMTP_ALLOW_INSECURE &&
        !['127.0.0.1', '::1', 'localhost'].includes(env.SMTP_HOST ?? '')
      ) {
        fail(
          'SMTP_ALLOW_INSECURE',
          '운영에서는 같은 서버(127.0.0.1)의 메일 릴레이에만 평문 SMTP를 허용합니다.',
        );
      }
      // 운영은 https 주소만 쓰므로 앞에 TLS를 처리하는 리버스 프록시가 반드시 있다.
      // 비워 두면 X-Forwarded-For를 무시해 모든 요청이 프록시 주소 하나로 잡힌다
      // → 요청 한도가 사용자별이 아니라 전체 합계가 되어, 한 사람이 로그인을 5번 틀리면 1분 동안 모두가 429를 받는다
      if (env.TRUSTED_PROXIES.length === 0) {
        fail(
          'TRUSTED_PROXIES',
          '운영에서는 리버스 프록시 주소가 필요합니다. docker compose로 띄우면 loopback,uniquelocal (README "운영 배포" 참고)',
        );
      }
      // 예시 비밀번호(scenarie·root 등)나 빈 비밀번호의 DB에는 같은 서버의 다른 프로세스·컨테이너도 바로 접속할 수 있다
      const dbPassword = urlPassword(env.DATABASE_URL);
      if (!dbPassword || WELL_KNOWN_DB_PASSWORDS.includes(dbPassword.toLowerCase())) {
        fail(
          'DATABASE_URL',
          '운영에서는 예시·빈 DB 비밀번호를 쓸 수 없습니다. MYSQL_PASSWORD를 openssl rand -hex 32 로 만든 값으로 바꾸세요.',
        );
      }
      // 인증 없는 Redis는 큐 작업(시안 생성·메일·알림)을 누구나 읽고 넣고 바꿀 수 있다
      if (!urlPassword(env.REDIS_URL)) {
        fail(
          'REDIS_URL',
          '운영에서는 비밀번호가 있는 Redis만 쓸 수 있습니다 (redis://:비밀번호@호스트:6379). docker compose는 REDIS_PASSWORD를 설정하세요.',
        );
      }
    }
    if (env.MAIL_DRIVER === 'smtp' && !env.SMTP_HOST) {
      fail('SMTP_HOST', 'MAIL_DRIVER=smtp 이면 필요합니다.');
    }
    // 자동 확정 뒤의 리마인더는 보낼 수 없다 (회차가 이미 ACCEPTED). 설정 실수를 시작할 때 알린다
    if (
      env.DELIVERY_AUTO_ACCEPT_DAYS > 0 &&
      env.DELIVERY_REMINDER_DAYS.some((d) => d >= env.DELIVERY_AUTO_ACCEPT_DAYS)
    ) {
      fail(
        'DELIVERY_REMINDER_DAYS',
        `리마인더 날짜는 자동 수령 확정(DELIVERY_AUTO_ACCEPT_DAYS=${env.DELIVERY_AUTO_ACCEPT_DAYS})보다 앞이어야 합니다.`,
      );
    }
    // 토스 키는 둘이 짝이다: 하나만 있으면 카드 등록 창은 열리는데 결제가 안 되거나(또는 그 반대) 가짜 결제와 섞인다
    if (!!env.TOSS_CLIENT_KEY !== !!env.TOSS_SECRET_KEY) {
      fail(
        env.TOSS_CLIENT_KEY ? 'TOSS_SECRET_KEY' : 'TOSS_CLIENT_KEY',
        'TOSS_CLIENT_KEY와 TOSS_SECRET_KEY는 같이 넣어야 합니다.',
      );
    }
    // 실제 결제를 하면 빌링키(그 카드로 결제할 수 있는 열쇠)를 저장한다. 파생 키로 두면 JWT 비밀키를 바꿀 때 모든 빌링키를 잃는다
    if (env.TOSS_SECRET_KEY && !env.BILLING_SECRET_KEY) {
      fail('BILLING_SECRET_KEY', 'TOSS_SECRET_KEY를 쓰면 필요합니다 (openssl rand -hex 32).');
    }
    if (env.AI_PROVIDER === 'openai') {
      for (const key of ['AI_BASE_URL', 'AI_API_KEY', 'AI_IMAGE_MODEL'] as const) {
        if (!env[key]) fail(key, 'AI_PROVIDER=openai 이면 필요합니다.');
      }
    }
  });

// 위 규칙에서 자동으로 만들어지는 타입. 규칙을 고치면 타입도 같이 바뀐다
export type Env = z.infer<typeof envSchema>;

// 값을 오류 메시지에 그대로 보여주면 안 되는 키 (비밀번호·키, 비밀번호가 들어갈 수 있는 URL)
const SENSITIVE_KEY = /SECRET|PASS|KEY|TOKEN|URL/;

/**
 * ConfigModule이 앱 시작 시 호출. 실패하면 모든 오류를 한 번에 보여주고 서버를 띄우지 않는다.
 *   예) 환경변수 설정 오류 (.env를 고친 뒤 다시 실행하세요):
 *         - FILE_MAX_BYTES: 숫자만 쓸 수 있습니다 (단위·기호 없이, 예: 20971520) (현재 값: "20971520~")
 */
export function validateEnv(config: Record<string, unknown>): Env {
  const parsed = envSchema.safeParse(config);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => {
      const key = i.path.join('.');
      const raw = config[key];
      // 오타를 바로 찾을 수 있게 지금 들어 있는 값을 같이 보여준다 (민감한 키는 제외)
      const current =
        raw !== undefined && !SENSITIVE_KEY.test(key) ? ` (현재 값: ${JSON.stringify(raw)})` : '';
      return `  - ${key}: ${i.message}${current}`;
    });
    const err = new Error(
      `환경변수 설정 오류 (.env를 고친 뒤 다시 실행하세요):\n${issues.join('\n')}`,
    );
    // 설정 오류는 코드 위치(스택)가 아니라 메시지만 보면 되므로, 긴 스택 대신 메시지만 출력되게 한다
    err.stack = err.message;
    throw err;
  }
  return parsed.data;
}
