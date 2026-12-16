// 코드 등록 API(/me/codes) e2e 테스트. 실제 앱·DB로 실행한다.
// 실행: npm run test:e2e   (MySQL 필요)
import { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types';
import { hashPassword } from '../src/core/common/utils/password';
import { PrismaService } from '../src/core/infra/prisma/prisma.service';
import { generateKey } from '../src/domains/redeem-codes/redeem-code.rules';

type Redeemed = { code: string; kind: string; note: string; redeemedAt: string };
type Body = {
  data: Redeemed[] & Redeemed;
  error: { code: string; message: string; details: { retryAfterSeconds?: number }[] };
};

const run = Date.now();
const tail = String(run).slice(-10);
const PASSWORD = 'candle-sunset-42';
const HOUR = 60 * 60 * 1000;
// 프로모션 코드는 대문자·숫자. 다른 실행과 겹치지 않게 실행 시각을 붙인다
const PROMO = `E2EPROMO${tail}`;

describe('코드 등록 (e2e)', () => {
  let app: NestExpressApplication;
  let http: App;
  let prisma: PrismaService;
  const tokens: string[] = [];

  const user = async (n: number) => {
    const email = `redeem${n}.${run}@example.com`;
    await prisma.user.create({
      data: {
        publicId: `01RDM${String(run).slice(-12)}00000000${n}`,
        email,
        name: `코드${n}`,
        passwordHash: await hashPassword(PASSWORD),
        emailVerifiedAt: new Date(),
      },
    });
    const login = await request(http)
      .post('/api/v1/auth/login')
      .send({ email, password: PASSWORD })
      .expect(200);
    return (login.body as { data: { accessToken: string } }).data.accessToken;
  };

  beforeAll(async () => {
    const { AppModule } = await import('../src/app.module');
    const { setupApp } = await import('../src/app.setup');
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication<NestExpressApplication>();
    setupApp(app);
    await app.init();
    http = app.getHttpServer();
    prisma = app.get(PrismaService);
    for (let i = 1; i <= 5; i++) tokens.push(await user(i));
  });

  afterAll(async () => {
    await app?.close();
  });

  // 혜택·라이선스는 등록한 계정에 붙는다 (요금제는 계정 단위, 받을 작업실을 고르지 않는다)
  const redeem = (token: string, body: object) =>
    request(http).post('/api/v1/me/codes').set('Authorization', `Bearer ${token}`).send(body);
  // 프로모션 코드는 혜택 하나, 제품 키는 혜택 없이 PRO 12개월 (키는 라이선스만 준다)
  const code = (data: { code: string; kind: 'PROMO' | 'KEY' } & Record<string, unknown>) =>
    prisma.redeemCode.create({
      data: {
        note: '[테스트] 혜택',
        ...(data.kind === 'KEY'
          ? { edition: 'PRO' as const, periodValue: 12, periodUnit: 'MONTH' as const, benefits: [] }
          : { benefits: [{ type: 'FREE_IMAGES', amount: 3, months: null }] }),
        ...data,
      },
    });

  it('로그인 없이는 401', async () => {
    await request(http).post('/api/v1/me/codes').send({ kind: 'promo', code: PROMO }).expect(401);
  });

  it('프로모션 코드 등록 → 201, 소문자로 보내도 되고 내 목록에 보인다. 다시 등록하면 409', async () => {
    // 기한을 넣어 둔다: 조건부 UPDATE가 DB 시각과 앱 시각을 같은 기준(UTC)으로 비교하는지도 함께 확인한다
    await code({
      code: PROMO,
      kind: 'PROMO',
      note: '[테스트] 환영 혜택',
      expiresAt: new Date(Date.now() + HOUR),
    });
    const res = await redeem(tokens[0], { kind: 'promo', code: PROMO.toLowerCase() }).expect(201);
    const data = (res.body as Body).data;
    expect(data).toEqual({
      code: PROMO,
      kind: 'promo',
      edition: null,
      period: null,
      note: '[테스트] 환영 혜택',
      benefits: [{ type: 'FREE_IMAGES', amount: 3, months: null, label: '무료 AI 시안 3장' }],
      license: null,
      endsAt: null,
      redeemedAt: expect.any(String) as string,
    });

    const mine = await request(http)
      .get('/api/v1/me/codes')
      .set('Authorization', `Bearer ${tokens[0]}`)
      .expect(200);
    expect((mine.body as Body).data.map((c) => c.code)).toEqual([PROMO]);

    const again = await redeem(tokens[0], { kind: 'promo', code: PROMO }).expect(409);
    expect((again.body as Body).error.code).toBe('CODE_ALREADY_REDEEMED');
    const row = await prisma.redeemCode.findUniqueOrThrow({ where: { code: PROMO } });
    expect(row.usedCount).toBe(1);
  });

  it('1회용 제품 키: 하이픈을 넣어 보내도 되고, 다른 사람은 409 CODE_USED_UP, 쓴 사람은 409 CODE_ALREADY_REDEEMED', async () => {
    const key = generateKey();
    await code({ code: key, kind: 'KEY', maxUses: 1 });
    const dashed = key.replace(/(.{5})(?=.)/g, '$1-');
    await redeem(tokens[0], { kind: 'key', code: dashed }).expect(201);
    const other = await redeem(tokens[1], { kind: 'key', code: key }).expect(409);
    expect((other.body as Body).error.code).toBe('CODE_USED_UP');
    const self = await redeem(tokens[0], { kind: 'key', code: key }).expect(409);
    expect((self.body as Body).error.code).toBe('CODE_ALREADY_REDEEMED');
  });

  it('남은 1회에 두 사람이 동시에 등록하면 한 사람만 된다', async () => {
    const key = generateKey();
    await code({ code: key, kind: 'KEY', maxUses: 1 });
    const results = await Promise.all([
      redeem(tokens[2], { kind: 'key', code: key }),
      redeem(tokens[3], { kind: 'key', code: key }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    const row = await prisma.redeemCode.findUniqueOrThrow({ where: { code: key } });
    expect(row.usedCount).toBe(1);
    expect(await prisma.codeRedemption.count({ where: { codeId: row.id } })).toBe(1);
  });

  it('없음·사용 중지·기한 지남·종류 다름은 모두 같은 400 INVALID_CODE (이유를 나누지 않는다)', async () => {
    const disabled = `E2EOFF${tail}`;
    const expired = `E2EOLD${tail}`;
    await code({ code: disabled, kind: 'PROMO', disabledAt: new Date() });
    await code({ code: expired, kind: 'PROMO', expiresAt: new Date(Date.now() - HOUR) });
    const messages = new Set<string>();
    for (const body of [
      { kind: 'promo', code: `E2ENONE${tail}` },
      { kind: 'promo', code: disabled },
      { kind: 'promo', code: expired },
      { kind: 'key', code: PROMO.padEnd(25, 'A').slice(0, 25) }, // 없는 키
    ]) {
      const res = await redeem(tokens[1], body).expect(400);
      expect((res.body as Body).error.code).toBe('INVALID_CODE');
      messages.add((res.body as Body).error.message);
    }
    expect([...messages]).toEqual(['코드를 확인해 주세요. 없거나 쓸 수 없는 코드예요.']);
  });

  it('모양이 틀리면 400 VALIDATION_FAILED (제품 키 25자, 프로모션 4~32자, 영문·숫자만)', async () => {
    for (const body of [
      { kind: 'key', code: 'ABCDE' },
      { kind: 'promo', code: 'AB' },
      { kind: 'promo', code: 'WELCOME_2026' },
      { kind: 'gift', code: 'WELCOME2026' },
      { kind: 'promo' },
    ]) {
      const res = await redeem(tokens[1], body).expect(400);
      expect((res.body as Body).error.code).toBe('VALIDATION_FAILED');
    }
  });

  it('한 사람이 15분에 10번 틀리면 11번째는 429 (retryAfterSeconds, Retry-After), 맞는 코드도 그동안 막힌다', async () => {
    for (let i = 0; i < 10; i++) {
      await redeem(tokens[4], {
        kind: 'promo',
        code: `E2EMISS${i}${String(run).slice(-8)}`,
      }).expect(400);
    }
    const res = await redeem(tokens[4], { kind: 'promo', code: PROMO }).expect(429);
    const body = res.body as Body;
    expect(body.error.code).toBe('TOO_MANY_REQUESTS');
    expect(body.error.details[0].retryAfterSeconds).toBeGreaterThan(0);
    expect(Number(res.headers['retry-after'])).toBe(body.error.details[0].retryAfterSeconds);
    // 다른 사람은 영향을 받지 않는다
    await redeem(tokens[1], { kind: 'promo', code: PROMO }).expect(201);
  });
});
