import { validateEnv } from './env.validation';

describe('validateEnv', () => {
  const base = {
    DATABASE_URL: 'mysql://user:pass@127.0.0.1:3306/db',
    JWT_ACCESS_SECRET: 'change-me-change-me-change-me-change-me',
  };
  const prod = {
    ...base,
    NODE_ENV: 'production',
    JWT_ACCESS_SECRET: 'x'.repeat(40),
    APP_WEB_URL: 'https://scenarie.xyz',
    API_PUBLIC_URL: 'https://api.scenarie.xyz',
    TRUSTED_PROXIES: 'loopback,uniquelocal',
    DATABASE_URL: 'mysql://scenarie:s3cr3t-db-password@mysql:3306/scenarie',
    REDIS_URL: 'redis://:s3cr3t-redis-password@redis:6379',
    PII_SECRET_KEY: 'p'.repeat(64),
    PII_INDEX_KEY: 'i'.repeat(64),
  };

  it('운영에서는 개인정보 암호화 키·색인 키가 필요하다', () => {
    expect(() => validateEnv({ ...prod, PII_SECRET_KEY: '' })).toThrow(/PII_SECRET_KEY/);
    expect(() => validateEnv({ ...prod, PII_INDEX_KEY: undefined })).toThrow(/PII_INDEX_KEY/);
    expect(() => validateEnv(prod)).not.toThrow(/PII_/);
  });

  it('관리자 서버 주소: ZeroTier 기본 auto, 허용 대역은 IPv4 /8~/32, 더 열 주소에 0.0.0.0은 안 된다', () => {
    const env = validateEnv(base);
    expect(env.ADMIN_ZEROTIER).toBe('auto');
    expect(env.ADMIN_ALLOW_CIDRS).toEqual([]);
    expect(env.ADMIN_BIND).toEqual([]);
    const ok = validateEnv({
      ...base,
      ADMIN_ZEROTIER: 'off',
      ADMIN_ALLOW_CIDRS: '10.147.17.0/24, 10.8.0.5/32',
      ADMIN_BIND: '10.147.17.5',
    });
    expect(ok.ADMIN_ALLOW_CIDRS).toEqual(['10.147.17.0/24', '10.8.0.5/32']);
    expect(ok.ADMIN_BIND).toEqual(['10.147.17.5']);
    for (const bad of ['0.0.0.0/0', '10.0.0.0/7', '10.0.0.0', '10.0.0.300/24', 'fe80::/64']) {
      expect(() => validateEnv({ ...base, ADMIN_ALLOW_CIDRS: bad })).toThrow(/ADMIN_ALLOW_CIDRS/);
    }
    for (const bad of ['0.0.0.0', '::', 'localhost', '10.0.0.1/24']) {
      expect(() => validateEnv({ ...base, ADMIN_BIND: bad })).toThrow(/ADMIN_BIND/);
    }
    expect(() => validateEnv({ ...base, ADMIN_ZEROTIER: 'on' })).toThrow(/ADMIN_ZEROTIER/);
  });

  it('요청 수신 시간 제한은 기본 3600초이고 0(제한 없음)~86400초만 받는다', () => {
    expect(validateEnv(base).HTTP_REQUEST_TIMEOUT_SEC).toBe(3600);
    expect(validateEnv({ ...base, HTTP_REQUEST_TIMEOUT_SEC: '0' }).HTTP_REQUEST_TIMEOUT_SEC).toBe(
      0,
    );
    expect(() => validateEnv({ ...base, HTTP_REQUEST_TIMEOUT_SEC: '86401' })).toThrow(
      /HTTP_REQUEST_TIMEOUT_SEC/,
    );
  });

  it('업로드 멈춤 제한은 기본 60초이고 1~600초만 받는다', () => {
    expect(validateEnv(base).UPLOAD_IDLE_TIMEOUT_SEC).toBe(60);
    expect(validateEnv({ ...base, UPLOAD_IDLE_TIMEOUT_SEC: '5' }).UPLOAD_IDLE_TIMEOUT_SEC).toBe(5);
    for (const bad of ['0', '601', '1.5', '60s']) {
      expect(() => validateEnv({ ...base, UPLOAD_IDLE_TIMEOUT_SEC: bad })).toThrow(
        /UPLOAD_IDLE_TIMEOUT_SEC/,
      );
    }
  });

  it('개발 환경은 console 메일·예시 비밀키를 허용한다', () => {
    expect(validateEnv(base).MAIL_DRIVER).toBe('console');
  });

  it('AI 단가는 DB에 저장할 수 있는 범위(1억 원 미만, 소수 둘째 자리)만 받는다', () => {
    expect(
      validateEnv({ ...base, AI_IMAGE_UNIT_PRICE_KRW: '99999999.99' }).AI_IMAGE_UNIT_PRICE_KRW,
    ).toBe(99_999_999.99);
    expect(validateEnv({ ...base, AI_IMAGE_UNIT_PRICE_KRW: '0.29' }).AI_IMAGE_UNIT_PRICE_KRW).toBe(
      0.29,
    );
    expect(() => validateEnv({ ...base, AI_IMAGE_UNIT_PRICE_KRW: '100000000' })).toThrow(
      /AI_IMAGE_UNIT_PRICE_KRW/,
    );
    expect(() => validateEnv({ ...base, AI_IMAGE_UNIT_PRICE_KRW: '0.001' })).toThrow(
      /AI_IMAGE_UNIT_PRICE_KRW/,
    );
  });

  it('운영 환경에서 console 메일 드라이버는 거부한다 (토큰이 로그에 남음)', () => {
    expect(() => validateEnv(prod)).toThrow(/MAIL_DRIVER/);
  });

  it('운영 환경에서 예시 JWT 비밀키는 거부한다', () => {
    expect(() =>
      validateEnv({
        ...prod,
        JWT_ACCESS_SECRET: base.JWT_ACCESS_SECRET,
        MAIL_DRIVER: 'smtp',
        SMTP_HOST: 'smtp.example.com',
      }),
    ).toThrow(/JWT_ACCESS_SECRET/);
  });

  it('smtp를 쓰면 SMTP_HOST가 필요하다', () => {
    expect(() => validateEnv({ ...prod, MAIL_DRIVER: 'smtp' })).toThrow(/SMTP_HOST/);
    expect(
      validateEnv({ ...prod, MAIL_DRIVER: 'smtp', SMTP_HOST: 'smtp.example.com' }).MAIL_DRIVER,
    ).toBe('smtp');
  });

  it('운영 환경의 평문 SMTP는 같은 서버의 릴레이에만 허용한다', () => {
    const smtp = { ...prod, MAIL_DRIVER: 'smtp', SMTP_ALLOW_INSECURE: 'true' };
    expect(() => validateEnv({ ...smtp, SMTP_HOST: 'smtp.example.com' })).toThrow(
      /SMTP_ALLOW_INSECURE/,
    );
    expect(validateEnv({ ...smtp, SMTP_HOST: '127.0.0.1' }).SMTP_ALLOW_INSECURE).toBe(true);
    expect(validateEnv({ ...prod, MAIL_DRIVER: 'smtp', SMTP_HOST: 'x' }).SMTP_ALLOW_INSECURE).toBe(
      false,
    );
  });

  it('운영 환경의 주소는 https, CORS는 정확한 https 주소만 허용한다', () => {
    const ok = { ...prod, MAIL_DRIVER: 'smtp', SMTP_HOST: 'smtp.example.com' };
    expect(() => validateEnv({ ...ok, APP_WEB_URL: 'http://scenarie.xyz' })).toThrow(/APP_WEB_URL/);
    expect(() => validateEnv({ ...ok, CORS_ORIGINS: '*' })).toThrow(/CORS_ORIGINS/);
    expect(() => validateEnv({ ...ok, CORS_ORIGINS: 'http://scenarie.xyz' })).toThrow(
      /CORS_ORIGINS/,
    );
    expect(validateEnv({ ...ok, CORS_ORIGINS: 'https://scenarie.xyz' }).CORS_ORIGINS).toEqual([
      'https://scenarie.xyz',
    ]);
  });

  it('운영 환경에서는 리버스 프록시 주소(TRUSTED_PROXIES)가 필요하다 (비우면 모든 요청이 한 IP로 잡힘)', () => {
    const ok = { ...prod, MAIL_DRIVER: 'smtp', SMTP_HOST: 'smtp.example.com' };
    expect(validateEnv(ok).TRUSTED_PROXIES).toEqual(['loopback', 'uniquelocal']);
    expect(() => validateEnv({ ...ok, TRUSTED_PROXIES: '' })).toThrow(/TRUSTED_PROXIES/);
    // 개발 환경은 프록시 없이 바로 접속하므로 비워도 된다
    expect(validateEnv(base).TRUSTED_PROXIES).toEqual([]);
  });

  it('TRUSTED_PROXIES는 IP·CIDR·넷마스크·이름(loopback 등)만 받는다', () => {
    expect(
      validateEnv({
        ...base,
        TRUSTED_PROXIES: '127.0.0.1, ::1, 172.16.0.0/12, 10.0.0.0/255.0.0.0, fc00::/7, linklocal',
      }).TRUSTED_PROXIES,
    ).toHaveLength(6);
    for (const bad of [
      'localhost',
      '172.16.0.0/33',
      '::1/129',
      '10.0.0.0/8/8',
      '10.0.0.0/abc',
      'nginx',
    ]) {
      expect(() => validateEnv({ ...base, TRUSTED_PROXIES: bad })).toThrow(/TRUSTED_PROXIES/);
    }
  });

  it('운영 환경에서는 예시·빈 DB 비밀번호와 비밀번호 없는 Redis를 거부한다', () => {
    const ok = { ...prod, MAIL_DRIVER: 'smtp', SMTP_HOST: 'smtp.example.com' };
    for (const url of [
      'mysql://scenarie:scenarie@mysql:3306/scenarie',
      'mysql://root:root@mysql:3306/scenarie',
      'mysql://scenarie@mysql:3306/scenarie',
    ]) {
      expect(() => validateEnv({ ...ok, DATABASE_URL: url })).toThrow(/DATABASE_URL/);
    }
    expect(() => validateEnv({ ...ok, REDIS_URL: 'redis://redis:6379' })).toThrow(/REDIS_URL/);
    // 비밀번호는 URL 인코딩을 풀어서 비교한다
    expect(() =>
      validateEnv({ ...ok, DATABASE_URL: 'mysql://scenarie:%73cenarie@mysql:3306/scenarie' }),
    ).toThrow(/DATABASE_URL/);
    // 개발 환경은 예시 값 그대로 쓸 수 있다
    expect(
      validateEnv({ ...base, DATABASE_URL: 'mysql://scenarie:scenarie@127.0.0.1:3307/scenarie' })
        .REDIS_URL,
    ).toBe('redis://127.0.0.1:6379');
  });

  it('숫자 설정에 오타가 있으면 한국어 메시지와 현재 값을 보여준다', () => {
    expect(() => validateEnv({ ...base, FILE_MAX_BYTES: '20971520~' })).toThrow(
      'FILE_MAX_BYTES: 숫자만 쓸 수 있습니다 (단위·기호 없이, 예: 20971520) (현재 값: "20971520~")',
    );
    expect(() => validateEnv({ ...base, PORT: '-1' })).toThrow('PORT: 0보다 커야 합니다');
  });

  it('숫자 설정의 앞뒤 공백은 무시하고, 빈 값이면 기본값을 쓴다', () => {
    const env = validateEnv({ ...base, FILE_MAX_BYTES: ' 1048576 ', PORT: '', SMTP_PORT: '' });
    expect(env.FILE_MAX_BYTES).toBe(1048576);
    expect(env.PORT).toBe(3000);
    expect(env.SMTP_PORT).toBeUndefined();
  });

  it('비밀값이 들어갈 수 있는 키는 오류 메시지에 값을 보여주지 않는다', () => {
    const err = (() => {
      try {
        validateEnv({ ...base, JWT_ACCESS_SECRET: 'short-secret' });
      } catch (e) {
        return e as Error;
      }
    })();
    expect(err?.message).toContain('JWT_ACCESS_SECRET');
    expect(err?.message).not.toContain('short-secret');
    expect(err?.stack).toBe(err?.message); // 긴 스택 없이 메시지만
  });

  it('JWT_ACCESS_EXPIRES_IN은 초 단위 숫자로 바뀐다', () => {
    expect(validateEnv({ ...base, JWT_ACCESS_EXPIRES_IN: '15m' }).JWT_ACCESS_EXPIRES_IN).toBe(900);
  });

  it('REFRESH_REUSE_GRACE_SECONDS는 기본 10초, 0(끔)~60초만 허용한다', () => {
    expect(validateEnv(base).REFRESH_REUSE_GRACE_SECONDS).toBe(10);
    expect(
      validateEnv({ ...base, REFRESH_REUSE_GRACE_SECONDS: '0' }).REFRESH_REUSE_GRACE_SECONDS,
    ).toBe(0);
    expect(() => validateEnv({ ...base, REFRESH_REUSE_GRACE_SECONDS: '61' })).toThrow(
      /REFRESH_REUSE_GRACE_SECONDS/,
    );
    expect(() => validateEnv({ ...base, REFRESH_REUSE_GRACE_SECONDS: '-1' })).toThrow(
      /REFRESH_REUSE_GRACE_SECONDS/,
    );
  });

  it('납품 리마인더는 기본 3·7일, 자동 수령 확정은 기본 14일이고 0·빈 값이면 끈다', () => {
    const env = validateEnv(base);
    expect(env.DELIVERY_REMINDER_DAYS).toEqual([3, 7]);
    expect(env.DELIVERY_AUTO_ACCEPT_DAYS).toBe(14);
    expect(validateEnv({ ...base, DELIVERY_REMINDER_DAYS: '0' }).DELIVERY_REMINDER_DAYS).toEqual(
      [],
    );
    expect(validateEnv({ ...base, DELIVERY_REMINDER_DAYS: '' }).DELIVERY_REMINDER_DAYS).toEqual([]);
    expect(
      validateEnv({ ...base, DELIVERY_REMINDER_DAYS: ' 2, 5 ,9 ' }).DELIVERY_REMINDER_DAYS,
    ).toEqual([2, 5, 9]);
    expect(validateEnv({ ...base, DELIVERY_AUTO_ACCEPT_DAYS: '0' }).DELIVERY_AUTO_ACCEPT_DAYS).toBe(
      0,
    );
  });

  it('납품 리마인더 날짜는 오름차순 정수만, 자동 확정 날짜보다 앞이어야 한다', () => {
    for (const bad of ['7,3', '3,3', 'a', '1.5', '-1', '1,2,3,4,5,6']) {
      expect(() => validateEnv({ ...base, DELIVERY_REMINDER_DAYS: bad })).toThrow(
        /DELIVERY_REMINDER_DAYS/,
      );
    }
    expect(() =>
      validateEnv({ ...base, DELIVERY_REMINDER_DAYS: '3,14', DELIVERY_AUTO_ACCEPT_DAYS: '14' }),
    ).toThrow(/DELIVERY_REMINDER_DAYS/);
    // 자동 확정을 끄면 리마인더 날짜에 제한이 없다
    expect(
      validateEnv({ ...base, DELIVERY_REMINDER_DAYS: '3,30', DELIVERY_AUTO_ACCEPT_DAYS: '0' })
        .DELIVERY_REMINDER_DAYS,
    ).toEqual([3, 30]);
  });
});
