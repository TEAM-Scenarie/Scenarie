// 로컬 관리자 서버(src/admin) e2e 테스트: 로그인 확인과 코드 만들기·막기·등록한 사람 보기.
// 로그인은 test/admin-login.ts 도우미 (OWNER 계정을 DB에 만들고 이메일·비밀번호·2단계 인증 코드로 들어간다).
// 루프백이 아닌 접속을 막는 부분은 테스트 연결이 늘 루프백이라 단위 테스트(src/admin/admin-access.spec.ts)에서 본다.
// 실행: npm run test:e2e   (MySQL 필요)
import { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types';
import { KEY_ALPHABET } from '../src/domains/redeem-codes/redeem-code.rules';
import { PrismaService } from '../src/core/infra/prisma/prisma.service';
import { adminLock, as, createAdmin, LOCK_WAIT_MS, login, XRW } from './admin-login';

const OLD_TOKEN = 'e2e-admin-token-0123456789abcdefghij';
// ConfigModule이 모듈을 만들 때 읽으므로 앱을 만들기 전에 넣는다 (예전 x-admin-token 값이 더는 통하지 않는지 본다)
process.env.ADMIN_TOKEN = OLD_TOKEN;
// 화면 빌드가 없는 경우를 본다 (빌드가 있는 경우는 admin-ops.e2e-spec.ts)
process.env.ADMIN_WEB_DIR = 'test/__no-admin-build__';

type View = { code: string; display: string; kind: string; status: string; maxUses: number | null };
type Body = { data: View[] & View & { email: string }[]; error: { code: string } };

const run = Date.now();
// 실행마다 다른 public_id 꼬리 (26자를 넘지 않게 12자리)
const tail = String(run).slice(-12);
// 프로모션 코드는 혜택을 하나 이상 정해서 만든다. 제품 키는 혜택 없이 판(edition)과 기간(period)만 정한다
const B = { benefits: [{ type: 'FREE_IMAGES', amount: 5 }] };
const K = { edition: 'PRO', period: { value: 12, unit: 'month' } };

describe('로컬 관리자 서버 (e2e)', () => {
  let app: NestExpressApplication;
  let http: App;
  let prisma: PrismaService;
  let unlock: () => Promise<void>;
  let api: ReturnType<typeof as>;

  beforeAll(async () => {
    unlock = await adminLock();
    const { AdminModule, setupAdminApp } = await import('../src/admin/admin.module');
    const moduleRef = await Test.createTestingModule({ imports: [AdminModule] }).compile();
    app = moduleRef.createNestApplication<NestExpressApplication>();
    setupAdminApp(app);
    await app.init();
    http = app.getHttpServer();
    prisma = app.get(PrismaService);
    api = as(http, await login(http, prisma, await createAdmin(prisma, 'OWNER', { tag: 'codes' })));
  }, LOCK_WAIT_MS);

  afterAll(async () => {
    await app?.close();
    await unlock?.();
  });

  it('로그인하지 않으면 401. 예전 공유 토큰(x-admin-token)은 맞는 값이어도 통하지 않는다', async () => {
    const none = await request(http).get('/api/codes').expect(401);
    expect((none.body as Body).error.code).toBe('UNAUTHORIZED');
    await request(http).get('/api/codes').set('x-admin-token', OLD_TOKEN).expect(401);
    await request(http)
      .post('/api/codes')
      .set('x-admin-token', OLD_TOKEN)
      .set(XRW)
      .send({ kind: 'key', count: 1, note: 'x' })
      .expect(401);
  });

  it('화면 빌드 폴더가 없으면 GET /은 토큰 없이 스크립트 없는 안내를 보낸다. 스크립트는 같은 서버의 파일만 허용한다', async () => {
    const res = await request(http).get('/').expect(200);
    expect(res.headers['content-type']).toMatch(/text\/html/);
    expect(res.text).toContain('npm run build:admin');
    expect(res.text).not.toMatch(/<script/i);
    const csp = res.headers['content-security-policy'];
    expect(csp).toMatch(/script-src 'self'(;|$)/);
    expect(csp).toMatch(/frame-ancestors 'none'/);
  });

  it('제품 키를 여러 개 만들면 25자(헷갈리는 글자 없음)로 나오고 기본 1회용이다. 막고 다시 켤 수 있다', async () => {
    const res = await api('post', '/api/codes')
      .send({ kind: 'key', count: 3, note: '[테스트] 키', ...K })
      .expect(201);
    const made = (res.body as Body).data;
    expect(made).toHaveLength(3);
    for (const k of made) {
      expect(k.code).toHaveLength(25);
      expect([...k.code].every((ch) => KEY_ALPHABET.includes(ch))).toBe(true);
      expect(k.display).toMatch(/^([A-Z0-9]{5}-){4}[A-Z0-9]{5}$/);
      expect(k.maxUses).toBe(1);
      expect(k.status).toBe('active');
    }

    const off = await api('patch', `/api/codes/${made[0].display}`)
      .send({ disabled: true })
      .expect(200);
    expect((off.body as Body).data.status).toBe('disabled');
    const listed = await api('get', `/api/codes?status=disabled&q=${made[0].display}`).expect(200);
    expect((listed.body as Body).data.map((c) => c.code)).toEqual([made[0].code]);
    const on = await api('patch', `/api/codes/${made[0].code}`)
      .send({ disabled: false })
      .expect(200);
    expect((on.body as Body).data.status).toBe('active');

    const red = await api('get', `/api/codes/${made[0].code}/redemptions`).expect(200);
    expect((red.body as Body).data).toEqual([]);

    const csv = await api('get', '/api/codes.csv?kind=key').expect(200);
    expect(csv.headers['content-type']).toMatch(/text\/csv/);
    expect(csv.text).toContain(made[1].display);

    // 판 거르기와 종류별 수 (화면의 탭)
    const pro = await api('get', `/api/codes?kind=key&edition=PRO&q=${made[1].code}`).expect(200);
    expect((pro.body as Body).data.map((c) => c.code)).toEqual([made[1].code]);
    // 체험판(TRIAL)은 없는 판이라 400
    await api('get', `/api/codes?edition=TRIAL&q=${made[1].code}`).expect(400);
    await api('get', '/api/codes?edition=GOLD').expect(400);
    const counts = await api('get', '/api/codes/counts').expect(200);
    expect(
      (counts.body as { data: { key: number; promo: number } }).data.key,
    ).toBeGreaterThanOrEqual(3);
  });

  it('프로모션 코드: 정한 글자로 만들고, 같은 글자는 다시 만들 수 없다. 기본은 횟수 제한 없음', async () => {
    const promo = `ADMIN${String(run).slice(-10)}`;
    const res = await api('post', '/api/codes')
      .send({ kind: 'promo', code: promo.toLowerCase(), note: '[테스트] 프로모션', ...B })
      .expect(201);
    expect((res.body as Body).data[0]).toMatchObject({ code: promo, maxUses: null, kind: 'promo' });
    await api('post', '/api/codes')
      .send({ kind: 'promo', code: promo, note: 'x', ...B })
      .expect(400);
    // 지난 기한·제품 키에 code는 받지 않는다
    await api('post', '/api/codes')
      .send({
        kind: 'promo',
        note: 'x',
        expiresAt: new Date(Date.now() - 1000).toISOString(),
        ...B,
      })
      .expect(400);
    await api('post', '/api/codes')
      .send({ kind: 'key', code: promo, note: 'x', ...K })
      .expect(400);
  });

  it('제품 키는 판 + 기간만: 기간을 저장하고 혜택은 없다. 혜택을 넣거나 판·기간이 틀리면 400', async () => {
    const make = (body: object) =>
      api('post', '/api/codes').send({ kind: 'key', count: 1, note: '[테스트] 키', ...body });
    const res = await make({ edition: 'ENTERPRISE', period: { value: 14, unit: 'day' } }).expect(
      201,
    );
    const made = (res.body as { data: { edition: string; period: object; benefits: unknown[] }[] })
      .data[0];
    expect(made).toMatchObject({
      edition: 'ENTERPRISE',
      period: { value: 14, unit: 'day' },
      benefits: [],
    });
    // 체험판은 없는 판 (400). MAX 키는 만들 수 있다
    await make({ edition: 'TRIAL', period: { value: 14, unit: 'day' } }).expect(400);
    await make({ edition: 'MAX', period: { value: 1, unit: 'month' } }).expect(201);
    const free = { type: 'FREE_IMAGES', amount: 5 };
    for (const bad of [
      { ...K, benefits: [free] }, // 제품 키에 혜택
      { ...K, benefits: [] }, // 빈 목록도 보내지 않는다
      { edition: 'PRO' }, // 기간 없음
      { period: K.period }, // 판 없음
      { edition: 'GOLD', period: K.period },
      { edition: 'PRO', period: { value: 0, unit: 'month' } },
      { edition: 'PRO', period: { value: 37, unit: 'month' } },
      { edition: 'PRO', period: { value: 1096, unit: 'day' } },
      { edition: 'PRO', period: { value: 1, unit: 'year' } },
      { edition: 'PRO', period: { value: 1, unit: 'day', extra: 1 } }, // 기간 안의 모르는 칸
    ]) {
      const bad400 = await make(bad).expect(400);
      expect((bad400.body as Body).error.code).toBe('VALIDATION_FAILED');
    }
  });

  it('프로모션 코드 혜택 묶음: 혜택 세 개를 저장하고 사람이 읽는 한 줄씩 돌려준다. 잘못된 묶음·판·기간은 400', async () => {
    let n = 0;
    const make = (body: object) =>
      api('post', '/api/codes').send({
        kind: 'promo',
        code: `BUNDLE${String(run).slice(-10)}${++n}`,
        note: '[테스트] 혜택',
        ...body,
      });
    const res = await make({
      benefits: [
        { type: 'CREDIT', amount: 5000, months: null },
        { type: 'PRICE_DISCOUNT', amount: 20, months: 12 },
        { type: 'FREE_IMAGES', amount: 100, months: null },
      ],
    }).expect(201);
    type Made = { edition: null; period: null; benefits: { label: string }[] };
    const made = (res.body as { data: Made[] }).data[0];
    expect(made).toMatchObject({ edition: null, period: null });
    expect(made.benefits.map((b) => b.label)).toEqual([
      '크레딧 5,000원',
      '단가 20% 할인 · 12개월',
      '무료 AI 시안 100장',
    ]);
    const free = { type: 'FREE_IMAGES', amount: 5 };
    for (const bad of [
      {}, // 혜택 없음
      { benefits: [] },
      { benefits: [free, { ...free, amount: 9 }] }, // 같은 종류 두 번
      { benefits: [{ type: 'CASH', amount: 1 }] },
      { benefits: [{ ...free, amount: 0 }] },
      { benefits: [{ ...free, months: 1 }] },
      { benefits: [{ type: 'LIMIT_BOOST', amount: 5, months: 1 }] }, // 없어진 종류 (월 한도 늘림)
      { benefits: [{ type: 'PRICE_DISCOUNT', amount: 101, months: 1 }] },
      { benefits: [{ type: 'PRICE_DISCOUNT', amount: 10, months: 25 }] },
      { benefits: [{ ...free, extra: 1 }] }, // 항목 안의 모르는 칸
      { benefitType: 'FREE_IMAGES', benefitAmount: 5 }, // 옛 모양은 받지 않는다
      { ...B, edition: 'PRO' }, // 프로모션 코드에는 판이 없다
      { ...B, period: K.period }, // 기간도 없다
    ]) {
      const bad400 = await make(bad).expect(400);
      expect((bad400.body as Body).error.code).toBe('VALIDATION_FAILED');
    }
  });

  it('등록 기록에 혜택을 받은 계정이 보이고, 혜택을 거둘 수 있다 (다시 거둬도 그대로)', async () => {
    const owner = await prisma.user.create({
      data: {
        publicId: `01ADMG${tail}00000001`,
        email: `admin-grant.${run}@example.com`,
        name: '혜택 받은 사람',
      },
    });
    const made = await api('post', '/api/codes')
      .send({
        kind: 'promo',
        note: '[테스트] 할인',
        benefits: [{ type: 'PRICE_DISCOUNT', amount: 10, months: 1 }],
      })
      .expect(201);
    const key = (made.body as Body).data[0].code;
    const row = await prisma.redeemCode.findUniqueOrThrow({ where: { code: key } });
    const red = await prisma.codeRedemption.create({
      data: { codeId: row.id, userId: owner.id },
    });
    const grantId = `01ADMR${tail}00000001`;
    await prisma.benefitGrant.create({
      data: {
        publicId: grantId,
        userId: owner.id,
        codeId: row.id,
        redemptionId: red.id,
        type: 'PRICE_DISCOUNT',
        amount: 10,
        months: 1,
        startsAt: new Date(Date.now() - 1000),
        endsAt: new Date(Date.now() + 86_400_000),
      },
    });

    type Red = {
      name: string;
      grants: { id: string; status: string; edition: string }[];
    };
    const list = await api('get', `/api/codes/${key}/redemptions`).expect(200);
    const first = (list.body as { data: Red[] }).data[0];
    expect(first.name).toBe('혜택 받은 사람');
    expect(first.grants).toEqual([
      expect.objectContaining({ id: grantId, status: 'active', edition: null }),
    ]);

    const revoked = await api('post', `/api/grants/${grantId}/revoke`).expect(200);
    const at = (revoked.body as { data: { status: string; revokedAt: string } }).data;
    expect(at.status).toBe('revoked');
    const again = await api('post', `/api/grants/${grantId}/revoke`).expect(200);
    expect((again.body as { data: { revokedAt: string } }).data.revokedAt).toBe(at.revokedAt);
    await api('post', '/api/grants/01NOTEXISTGRANT00000000000/revoke').expect(404);
    await request(http).post(`/api/grants/${grantId}/revoke`).set(XRW).expect(401);
  });

  it('라이선스: 키 등록 기록에 계정과 라이선스가 보이고, 사용자 상세·개요에 보이며, 끝내면 지금 끝난다', async () => {
    const uid = `01ADML${tail}00000001`;
    const owner = await prisma.user.create({
      data: {
        publicId: uid,
        email: `admin-license.${run}@example.com`,
        name: '라이선스 받은 사람',
      },
    });
    const made = await api('post', '/api/codes')
      .send({ kind: 'key', count: 1, note: '[테스트] PRO', ...K })
      .expect(201);
    const key = (made.body as Body).data[0].code;
    const row = await prisma.redeemCode.findUniqueOrThrow({ where: { code: key } });
    const red = await prisma.codeRedemption.create({
      data: { codeId: row.id, userId: owner.id },
    });
    const endsAt = new Date(Date.now() + 30 * 86_400_000);
    await prisma.accountLicense.create({
      data: {
        userId: owner.id,
        edition: 'PRO',
        source: 'KEY',
        startsAt: new Date(Date.now() - 1000),
        endsAt,
        codeId: row.id,
        redemptionId: red.id,
      },
    });
    type Overview = { data: { licenses: { pro: number; max: number; enterprise: number } } };
    const before = await api('get', '/api/overview').expect(200);
    const proBefore = (before.body as Overview).data.licenses.pro;
    expect(proBefore).toBeGreaterThanOrEqual(1);

    const list = await api('get', `/api/codes/${key}/redemptions`).expect(200);
    expect((list.body as { data: unknown[] }).data[0]).toMatchObject({
      userId: uid,
      grants: [],
      license: {
        edition: 'PRO',
        status: 'active',
        endsAt: endsAt.toISOString(),
        period: K.period,
      },
    });

    type License = {
      current: { edition: string; active: boolean } | null;
      history: { status: string }[];
    };
    const detail = await api('get', `/api/users/${uid}`).expect(200);
    expect((detail.body as { data: { license: License } }).data.license).toMatchObject({
      current: { edition: 'PRO', active: true },
      history: [{ status: 'active' }],
    });

    const revoked = await api('post', `/api/users/${uid}/license/revoke`).expect(200);
    expect((revoked.body as { data: License }).data).toMatchObject({
      current: { edition: 'PRO', active: false },
      history: [{ status: 'revoked' }],
    });
    // 끝낸 뒤 숫자는 다른 e2e 파일이 동시에 라이선스를 만들 수 있어 정확히 비교하지 않는다 (모양만)
    const after = await api('get', '/api/overview').expect(200);
    expect((after.body as Overview).data.licenses).toEqual({
      pro: expect.any(Number) as number,
      max: expect.any(Number) as number,
      enterprise: expect.any(Number) as number,
    });
    await api('post', '/api/users/01NOTEXISTUSER000000000000/license/revoke').expect(404);
  });

  it('크레딧: 운영자가 사유와 함께 넣고 빼며(감사 기록), 잔액보다 많이 뺄 수 없다', async () => {
    const uid = `01ADMC${tail}00000001`;
    await prisma.user.create({
      data: { publicId: uid, email: `admin-credit.${run}@example.com`, name: '크레딧 받는 사람' },
    });
    type Credits = {
      balanceKrw: number;
      entries: { source: string; amountKrw: number; reason: string }[];
    };
    const put = await api('post', `/api/users/${uid}/credits`)
      .send({ amountKrw: 5000, reason: '장애 보상' })
      .expect(200);
    expect((put.body as { data: Credits }).data).toMatchObject({
      balanceKrw: 5000,
      entries: [{ source: 'ADMIN', amountKrw: 5000, reason: '장애 보상' }],
    });
    await api('post', `/api/users/${uid}/credits`)
      .send({ amountKrw: -6000, reason: '너무 많이' })
      .expect(400);
    await api('post', `/api/users/${uid}/credits`)
      .send({ amountKrw: -2000, reason: '회수' })
      .expect(200);
    const got = await api('get', `/api/users/${uid}/credits`).expect(200);
    expect((got.body as { data: Credits }).data.balanceKrw).toBe(3000);
    await api('post', `/api/users/${uid}/credits`).send({ amountKrw: 1000 }).expect(400); // 사유 없음
    const audit = await prisma.adminAuditLog.findFirst({
      where: { action: 'account.credit', targetId: uid },
    });
    expect(audit).not.toBeNull();
  });
});
