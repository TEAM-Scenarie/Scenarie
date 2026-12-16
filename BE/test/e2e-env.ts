// e2e 테스트가 쓰는 DB·Redis·파일 저장 위치. (global-setup.ts와 setup-env.ts가 같이 쓴다)
//
// [왜 개발 환경과 나누나?]
//   테스트는 실행할 때마다 사용자·워크스페이스·프로젝트를 수십 개씩 만든다.
//   개발 DB를 같이 쓰면 직접 만든 데이터와 테스트 데이터가 뒤섞이고 계속 쌓인다.
//   또 개발 서버가 켜져 있으면 같은 Redis 큐를 보고 있는 개발 서버 워커가 테스트의 생성 작업을 가져갈 수 있다.
//
//   DB    : DATABASE_URL의 DB 이름 + "_test"  (예: scenarie → scenarie_test). TEST_DATABASE_URL로 직접 지정 가능
//   Redis : REDIS_URL과 같은 서버의 1번 DB      (개발 서버는 0번). TEST_REDIS_URL로 직접 지정 가능
//   파일  : OS 임시 폴더의 scenarie-test-uploads
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseEnv } from 'node:util';

/** .env를 읽어 process.env에 넣는다 (이미 있는 값은 덮어쓰지 않음, CI처럼 .env가 없으면 건너뜀) */
export function loadDotEnv(): void {
  let text: string;
  try {
    text = readFileSync('.env', 'utf8');
  } catch {
    return; // .env 없음 → 환경변수를 그대로 쓴다
  }
  // parseEnv: Node 내장 .env 파서. (Jest 테스트 환경의 process.env는 복사본이라 직접 넣어 준다)
  for (const [key, value] of Object.entries(parseEnv(text))) {
    if (process.env[key] === undefined) process.env[key] = value;
  }
}

/**
 * e2e가 쓰는 값. .env의 외부 서비스 설정은 테스트에서 절대 쓰지 않는다:
 *   .env가 실제 AI(AI_PROVIDER=openai)·실제 메일(MAIL_DRIVER=smtp)·결제사 키를 갖고 있으면 테스트가 돈을 쓰고
 *   example.com 같은 가짜 주소로 실제 메일을 보내 발송 평판까지 깎는다. 그래서 늘 가짜 생성기·콘솔 메일·가짜 결제로 고정한다
 */
export function testEnv(): Record<string, string> {
  const db = new URL(process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL ?? '');
  if (!process.env.TEST_DATABASE_URL) db.pathname = `${db.pathname.replace(/_test$/, '')}_test`;

  const redis = new URL(
    process.env.TEST_REDIS_URL ?? process.env.REDIS_URL ?? 'redis://127.0.0.1:6379',
  );
  if (!process.env.TEST_REDIS_URL) redis.pathname = '/1';

  return {
    DATABASE_URL: db.toString(),
    REDIS_URL: redis.toString(),
    STORAGE_LOCAL_ROOT: join(tmpdir(), 'scenarie-test-uploads'),
    AI_PROVIDER: 'mock',
    AI_BASE_URL: '',
    AI_API_KEY: '',
    AI_IMAGE_MODEL: '',
    AI_TEXT_MODEL: '',
    MAIL_DRIVER: 'console',
    SMTP_HOST: '',
    SMTP_USER: '',
    SMTP_PASS: '',
    // 판별 만들기 한도 검사는 끈다: 테스트는 계정 하나로 여러 작업실·프로젝트를 쓴다.
    // 검사 자체는 workspace-licenses.e2e-spec.ts가 파일 맨 위에서 다시 켜고 본다 (한도 값은 마이그레이션이 넣은 FREE 1·2)
    PLAN_CREATE_LIMITS: 'off',
    FREE_CREDIT_ONLY: 'false',
    // 가입 크레딧도 0: 크레딧이 청구 금액을 덮으면 다른 파일의 사용량·CSV 기대값이 바뀐다 (credits.e2e-spec.ts가 켜고 본다)
    FREE_WEEKLY_CREDIT_KRW: '0',
    TOSS_CLIENT_KEY: '',
    TOSS_SECRET_KEY: '',
    GOOGLE_CLIENT_ID: '',
    GOOGLE_CLIENT_SECRET: '',
    ERROR_ALERT_EMAIL: '',
  };
}
