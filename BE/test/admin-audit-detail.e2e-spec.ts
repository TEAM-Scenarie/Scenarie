// 관리자 감사 기록이 "무엇을 어떻게 바꿨는지" 정확히 남는지 (admin-audit.service.ts·audit-context.ts),
// 그리고 코드 지우기(아무도 등록하지 않은 코드만, admin-codes.controller.ts) e2e.
// 실행: npm run test:e2e   (MySQL 필요)
import { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import type { App } from 'supertest/types';
import { PrismaService } from '../src/core/infra/prisma/prisma.service';
import { newPublicId } from '../src/core/common/utils/crypto';
import { adminLock, as, createAdmin, LOCK_WAIT_MS, login } from './admin-login';

process.env.ADMIN_WEB_DIR = 'test/__no-admin-build__';

const run = Date.now();
type Row = {
  action: string;
  targetLabel: string | null;
  requestId: string | null;
  userAgent: string | null;
  summary: {
    changes?: Record<string, { from: unknown; to: unknown }>;
    reason?: string;
    [k: string]: unknown;
  } | null;
};
const got = <T>(res: { body: unknown }) => (res.body as { data: T }).data;

describe('관리자 감사 기록 자세히 · 코드 지우기 (e2e)', () => {
  let app: NestExpressApplication;
  let http: App;
  let prisma: PrismaService;
  let unlock: () => Promise<void>;
  let api: ReturnType<typeof as>;
  let userPublicId: string;
  const email = `audit-detail-${run}@example.com`;

  beforeAll(async () => {
    unlock = await adminLock();
    const { AdminModule, setupAdminApp } = await import('../src/admin/admin.module');
    const moduleRef = await Test.createTestingModule({ imports: [AdminModule] }).compile();
    app = moduleRef.createNestApplication<NestExpressApplication>();
    setupAdminApp(app);
    await app.init();
    http = app.getHttpServer();
    prisma = app.get(PrismaService);
    api = as(
      http,
      await login(http, prisma, await createAdmin(prisma, 'OWNER', { tag: 'auditd' })),
    );
    userPublicId = newPublicId();
    await prisma.user.create({
      data: { publicId: userPublicId, email, name: `감사확인${run}`, emailVerifiedAt: new Date() },
    });
  }, LOCK_WAIT_MS);

  afterAll(async () => {
    await prisma?.user.deleteMany({ where: { email } }).catch(() => undefined);
    await app?.close();
    await unlock?.();
  });

  /** 이 대상의 가장 최근 감사 행 */
  const last = async (action: string, target: string): Promise<Row> => {
    const rows = got<Row[]>(
      await api(
        'get',
        `/api/audit?action=${action}&target=${encodeURIComponent(target)}&size=1`,
      ).expect(200),
    );
    expect(rows.length).toBe(1);
    return rows[0];
  };

  it('크레딧 넣기: 잔액 전→후·사유·대상 이름(이메일 마스킹)·요청 id·브라우저 요약이 남는다', async () => {
    const res = await api('post', `/api/users/${userPublicId}/credits`)
      .set('User-Agent', 'Mozilla/5.0 (Windows NT 10.0) Chrome/131.0.0.0 Safari/537.36')
      .send({ amountKrw: 5000, reason: '보상' })
      .expect(200);
    expect(res.headers['x-request-id']).toBeTruthy();
    const row = await last('account.credit', userPublicId);
    expect(row.summary?.changes?.creditKrw).toEqual({ from: 0, to: 5000 });
    expect(row.summary?.reason).toBe('보상');
    expect(row.targetLabel).toContain(`감사확인${run}`);
    expect(row.targetLabel).not.toContain(email); // 이메일은 마스킹
    expect(row.requestId).toBe(res.headers['x-request-id']);
    expect(row.userAgent).toBe('Chrome 131 · Windows');
  });

  it('이름을 남기기 전의 옛 기록: 비어 있는 대상 이름을 보여 줄 때 지금 이름으로 채운다 (행은 고치지 않는다)', async () => {
    const old = await prisma.adminAuditLog.create({
      data: { action: 'legacy.check', targetType: 'user', targetId: userPublicId },
    });
    try {
      const row = await last('legacy.check', userPublicId);
      expect(row.targetLabel).toContain(`감사확인${run}`);
      const stored = await prisma.adminAuditLog.findUniqueOrThrow({ where: { id: old.id } });
      expect(stored.targetLabel).toBeNull();
    } finally {
      await prisma.adminAuditLog.delete({ where: { id: old.id } });
    }
  });

  it('라이선스 켜기: 판·끝나는 날 전→후, 메모는 사유로', async () => {
    await api('post', `/api/users/${userPublicId}/license`)
      .send({ edition: 'PRO', period: { value: 1, unit: 'month' }, note: '계약 A-1' })
      .expect(200);
    const row = await last('account.license.grant', userPublicId);
    expect(row.summary?.changes?.edition).toEqual({ from: 'FREE', to: 'PRO' });
    expect(row.summary?.changes?.endsAt?.from).toBeNull();
    expect(typeof row.summary?.changes?.endsAt?.to).toBe('string');
    expect(row.summary?.reason).toBe('계약 A-1');
  });

  it('판 월 가격 바꾸기: 전→후', async () => {
    const plans = got<{ plans: { edition: string; monthlyPriceKrw: number | null }[] }>(
      await api('get', '/api/plans').expect(200),
    );
    const before = plans.plans.find((p) => p.edition === 'PRO')?.monthlyPriceKrw ?? null;
    // 가격은 100원 이상 정수 (범위 밖은 400): 지금 값과 다른 올바른 값으로 바꿨다가 되돌린다
    const to = before !== null && before >= 100 ? before + 1000 : 30000;
    await api('put', '/api/plans/price').send({ edition: 'PRO', monthlyPriceKrw: to }).expect(200);
    const row = await last('plan.price', 'PRO');
    expect(row.summary?.changes?.monthlyPriceKrw).toEqual({ from: before, to });
    await api('put', '/api/plans/price')
      .send({ edition: 'PRO', monthlyPriceKrw: before })
      .expect(200);
  });

  it('긴급 스위치: 켜짐 전→후 (바로 되돌린다)', async () => {
    const now = got<{ key: string; on: boolean }[]>(await api('get', '/api/emergency').expect(200));
    const was = now.find((s) => s.key === 'share_links_paused')!.on;
    try {
      // 사유를 함께 보내면 감사 기록에 남는다 (예전엔 reason이 '받을 수 없는 필드'로 400이었다)
      await api('put', '/api/emergency/share_links_paused')
        .send({ on: !was, reason: '점검' })
        .expect(200);
      const row = await last('system.switch', 'share_links_paused');
      expect(row.summary?.changes?.on).toEqual({ from: was, to: !was });
      expect(row.summary?.reason).toBe('점검');
    } finally {
      await api('put', '/api/emergency/share_links_paused').send({ on: was }).expect(200);
    }
  });

  it('공지 고치기: 바뀐 칸만 전→후, 대상 이름은 제목', async () => {
    const body = {
      title: `감사 공지 ${run}`,
      body: '처음',
      display: 'BANNER',
      audience: [],
      startsOn: '2026-01-01',
      endsOn: '2099-12-31',
      priority: 0,
      embeds: [],
    };
    const { id } = got<{ id: string }>(await api('post', '/api/notices').send(body).expect(201));
    try {
      await api('put', `/api/notices/${id}`)
        .send({ ...body, body: '고침' })
        .expect(200);
      const row = await last('notice.update', id);
      expect(row.summary?.changes?.body).toEqual({ from: '처음', to: '고침' });
      expect(row.summary?.changes?.title).toBeUndefined();
      expect(row.targetLabel).toBe(`감사 공지 ${run}`);
    } finally {
      await api('delete', `/api/notices/${id}`).expect(204);
    }
  });

  it('로그인 실패: 없는 계정은 아이디를 가리고 사유를 남긴다 (비밀번호 글자는 없다)', async () => {
    const tried = `nobody-${run}`;
    const { default: request } = await import('supertest');
    await request(http)
      .post('/api/auth/login')
      .set('x-requested-with', 'scenarie-admin')
      .send({ username: tried, password: 'Wrong-password-123' })
      .expect(401);
    const rows = got<Row[]>(
      await api('get', '/api/audit?action=auth.login.fail&size=20').expect(200),
    );
    const mine = rows.find(
      (r) => r.summary?.reason === 'no_account' && String(r.summary?.username).startsWith('no'),
    );
    expect(mine).toBeTruthy();
    const text = JSON.stringify(rows);
    expect(text).not.toContain(tried);
    expect(text).not.toContain('Wrong-password-123');
  });

  it('코드 지우기: 아무도 등록하지 않은 제품 키는 지워지고(기록은 앞 5자·뒤 4자만), 등록된 코드는 409', async () => {
    const made = got<{ code: string; display: string }[]>(
      await api('post', '/api/codes')
        .send({
          kind: 'key',
          count: 2,
          note: '[테스트] 지우기',
          edition: 'PRO',
          period: { value: 1, unit: 'month' },
        })
        .expect(201),
    );
    // 하나는 지운다
    await api('delete', `/api/codes/${made[0].display}`).expect(200);
    expect(await prisma.redeemCode.count({ where: { code: made[0].code } })).toBe(0);
    const rows = got<Row & { targetId: string }[]>(
      await api('get', '/api/audit?action=code.delete&size=5').expect(200),
    );
    expect(JSON.stringify(rows)).not.toContain(made[0].code);
    expect(
      rows.some((r) => r.targetId === `${made[0].code.slice(0, 5)}…${made[0].code.slice(-4)}`),
    ).toBe(true);

    // 다른 하나는 등록돼 라이선스가 살아 있는 것으로 만들고 여러 개 지우기 → 409, 아무것도 지우지 않는다
    // (등록만 되고 혜택·라이선스를 모두 거둔 코드는 지울 수 있다: redeem-code.service.ts adminDelete)
    const key = await prisma.redeemCode.update({
      where: { code: made[1].code },
      data: { usedCount: 1 },
    });
    const holder = await prisma.user.findUniqueOrThrow({ where: { publicId: userPublicId } });
    await prisma.accountLicense.create({
      data: {
        userId: holder.id,
        edition: 'PRO',
        source: 'KEY',
        startsAt: new Date(),
        endsAt: new Date(Date.now() + 30 * 86_400_000),
        codeId: key.id,
      },
    });
    const promo = got<{ code: string }[]>(
      await api('post', '/api/codes')
        .send({
          kind: 'promo',
          count: 1,
          note: '[테스트] 지우기',
          benefits: [{ type: 'CREDIT', amount: 1000 }],
        })
        .expect(201),
    );
    const res = await api('post', '/api/codes/delete')
      .send({ codes: [made[1].code, promo[0].code] })
      .expect(409);
    expect((res.body as { error: { code: string } }).error.code).toBe('CODE_IN_USE');
    expect(
      await prisma.redeemCode.count({ where: { code: { in: [made[1].code, promo[0].code] } } }),
    ).toBe(2);

    // 등록 안 된 프로모션 코드만이면 지워진다
    await api('post', '/api/codes/delete')
      .send({ codes: [promo[0].code] })
      .expect(200);
    // 뒷정리: 위에서 만든 라이선스가 코드를 가리켜(외래 키) 먼저 지운다
    await prisma.accountLicense.deleteMany({ where: { codeId: key.id } });
    await prisma.redeemCode.deleteMany({ where: { code: made[1].code } });
  });
});
