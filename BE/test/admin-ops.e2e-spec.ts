// 로컬 관리자 서버(src/admin) e2e 테스트: 사용자·작업실·주문·세션 관리 API와 화면 파일 서빙.
// 토큰·코드 관리는 admin-codes.e2e-spec.ts. 실행: npm run test:e2e   (MySQL·Redis 필요)
import { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import type { App } from 'supertest/types';
import { PrismaService } from '../src/core/infra/prisma/prisma.service';
import { TokenService } from '../src/domains/auth/token.service';
import { maskEmail } from '../src/core/common/utils/mask-email';
import { piiIndex, sealPii } from '../src/core/common/utils/pii';
import { adminLock, as, createAdmin, LOCK_WAIT_MS, login } from './admin-login';
// 화면 빌드 폴더 흉내: index.html과 파일 하나
const WEB = mkdtempSync(join(tmpdir(), 'scenarie-admin-web-'));
mkdirSync(join(WEB, 'assets'));
writeFileSync(join(WEB, 'index.html'), '<!doctype html><title>admin</title><div id="root"></div>');
writeFileSync(join(WEB, 'assets', 'app.js'), 'console.log(1)');
process.env.ADMIN_WEB_DIR = WEB;

// 응답 모양은 엔드포인트마다 다르다. 테스트가 읽는 칸만 적어 둔다 (목록은 data가 배열)
type Data = {
  id: string;
  uid: string;
  usage: object;
  unitPriceSource: string;
  users: { total: number };
  errors: { last24h: number };
};
type Body = {
  data: Data & Data[];
  meta: { page: number; size: number; total: number };
  error: { code: string };
};

const run = String(Date.now()).slice(-12);
// public_id는 26자. 실행마다 다른 값이 되게 시각을 넣는다
const pid = (tag: string) => `01ADM${tag}${run}`.padEnd(26, '0');

describe('로컬 관리자 서버: 운영 API (e2e)', () => {
  let app: NestExpressApplication;
  let http: App;
  let prisma: PrismaService;
  let userId: bigint;
  let projectId: bigint;
  const ids = { user: pid('U'), ws: pid('W') };
  const email = `admin-ops.${run}@example.com`;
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
    api = as(http, await login(http, prisma, await createAdmin(prisma, 'OWNER', { tag: 'ops' })));

    const user = await prisma.user.create({
      data: { publicId: ids.user, email, name: `운영테스트${run}`, emailVerifiedAt: new Date() },
    });
    userId = user.id;
    const ws = await prisma.workspace.create({
      data: {
        publicId: ids.ws,
        name: `[테스트] 관리자 작업실 ${run}`,
        businessType: 'STUDIO',
        createdById: user.id,
        members: { create: { userId: user.id, role: 'OWNER' } },
      },
    });
    projectId = (
      await prisma.project.create({
        data: {
          publicId: pid('P'),
          workspaceId: ws.id,
          title: '[테스트] 관리자 프로젝트',
          clientName: '광고주',
          createdById: user.id,
        },
      })
    ).id;
  }, LOCK_WAIT_MS);

  afterAll(async () => {
    await app?.close();
    rmSync(WEB, { recursive: true, force: true });
    await unlock?.();
  });

  it('로그인하지 않았거나 쿠키가 틀리면 401', async () => {
    for (const path of ['/api/overview', '/api/users', `/api/workspaces/${ids.ws}`]) {
      const res = await request(http).get(path).expect(401);
      expect((res.body as Body).error.code).toBe('UNAUTHORIZED');
    }
    await request(http)
      .post(`/api/users/${ids.user}/sessions/revoke`)
      .set('Cookie', 'scn_admin=wrong')
      .set('x-requested-with', 'scenarie-admin')
      .expect(401);
  });

  it('화면: 빌드 파일을 서빙하고, /api가 아닌 모르는 경로는 index.html(SPA), 없는 파일은 404', async () => {
    const page = await request(http).get('/users/123').expect(200);
    expect(page.text).toContain('<div id="root">');
    expect(page.headers['content-security-policy']).toMatch(/style-src 'self' 'unsafe-inline'/);
    const js = await request(http).get('/assets/app.js').expect(200);
    expect(js.headers['content-type']).toMatch(/javascript/);
    await request(http).get('/assets/missing.js').expect(404);
    // /api 아래의 없는 경로는 화면이 아니라 JSON 404
    await api('get', '/api/nothing-here').expect(404);
  });

  it('개요: 숫자 요약', async () => {
    const res = await api('get', '/api/overview').expect(200);
    const d = (res.body as Body).data;
    expect(d.users.total).toBeGreaterThanOrEqual(1);
    expect(typeof d.errors.last24h).toBe('number');
  });

  it('사용자 목록: 이메일·UID로 찾고 페이지 정보가 붙는다. 상세에는 작업실·세션 수', async () => {
    const res = await api('get', `/api/users?q=${encodeURIComponent(email)}&size=5`).expect(200);
    const body = res.body as Body;
    expect(body.meta).toEqual({ page: 1, size: 5, total: 1 });
    // 목록의 이메일은 가린다 (상세에서만 전체)
    expect(body.data[0]).toMatchObject({
      id: ids.user,
      email: maskEmail(email),
      status: 'active',
      workspaces: 1,
    });

    const byUid = await api('get', `/api/users?q=${body.data[0].uid}`).expect(200);
    expect((byUid.body as Body).data.map((u) => u.id)).toEqual([ids.user]);
    await api('get', '/api/users?size=201').expect(400);
    await api('get', '/api/users?status=deleted').expect(400);

    const detail = await api('get', `/api/users/${ids.user}`).expect(200);
    expect((detail.body as Body).data).toMatchObject({
      email,
      workspaces: [{ id: ids.ws, role: 'OWNER' }],
      sessions: 0,
      providers: [],
    });
    // 요금제는 계정 단위라 계정 단가는 사용자 상세에 있다. 서비스 검증 그대로, null이면 기본값으로
    expect((detail.body as Body).data.usage).toMatchObject({
      usedThisMonth: 0,
      unitPriceSource: 'DEFAULT',
    });
    const set = await api('patch', `/api/users/${ids.user}/usage`)
      .send({ unitPriceKrw: 300 })
      .expect(200);
    expect((set.body as Body).data).toMatchObject({
      unitPriceKrw: 300,
      unitPriceSource: 'ACCOUNT',
    });
    await api('patch', `/api/users/${ids.user}/usage`).send({ unitPriceKrw: 1.234 }).expect(400);
    // 없어진 월 한도 칸은 모르는 필드라 400
    await api('patch', `/api/users/${ids.user}/usage`).send({ monthlyLimit: 30 }).expect(400);
    const back = await api('patch', `/api/users/${ids.user}/usage`)
      .send({ unitPriceKrw: null })
      .expect(200);
    expect((back.body as Body).data.unitPriceSource).toBe('DEFAULT');
    await api('get', '/api/users/01NOTEXISTINGUSER000000000').expect(404);

    // 조회 기록: 누가·무엇을(경로·검색어)·누구의 정보를(응답에 담긴 사용자) 봤는지 남는다
    const access = await prisma.adminAccessLog.findMany({
      where: { path: `/api/users/${ids.user}`, action: 'read', status: 200 },
    });
    expect(access.length).toBeGreaterThanOrEqual(1);
    expect(access[0]).toMatchObject({ method: 'GET', targetId: ids.user, subjects: [ids.user] });
    const searched = await prisma.adminAccessLog.findFirst({
      where: { path: '/api/users', subjects: { array_contains: [ids.user] } },
    });
    expect(searched?.query).toMatchObject({ q: email });
    const listed = await api('get', `/api/audit/access?target=${ids.user}&size=50`).expect(200);
    expect((listed.body as Body).data.length).toBeGreaterThanOrEqual(2);
  });

  it('작업실 상세: OWNER·멤버·대표의 판', async () => {
    const res = await api('get', `/api/workspaces/${ids.ws}`).expect(200);
    const d = (res.body as Body).data;
    expect(d).toMatchObject({
      id: ids.ws,
      owner: { id: ids.user, email },
      projects: 1,
      activeProjects: 1,
      deletedAt: null,
      members: [{ userId: ids.user, role: 'OWNER' }],
    });
    // DB에 바로 만든 대표라 라이선스가 없다 (판 없음 = null)
    expect((d as unknown as { plan: unknown }).plan).toBeNull();

    const listed = await api('get', `/api/workspaces?q=${ids.ws}`).expect(200);
    expect((listed.body as Body).data.map((w) => w.id)).toEqual([ids.ws]);
  });

  it('모든 기기 로그아웃 → 세션 0. 정지하면 세션도 끊기고, 해제하면 다시 활성', async () => {
    const tokens = app.get(TokenService);
    await tokens.issueRefresh(userId, { userAgent: 'e2e-a' });
    await tokens.issueRefresh(userId, { userAgent: 'e2e-b' });

    const revoked = await api('post', `/api/users/${ids.user}/sessions/revoke`).expect(200);
    expect((revoked.body as Body).data).toEqual({ revoked: 2 });
    expect(await tokens.activeFamilyIds(userId)).toEqual([]);

    await tokens.issueRefresh(userId, { userAgent: 'e2e-c' });
    await api('post', `/api/users/${ids.user}/suspend`).send({}).expect(400); // 사유 필수
    const suspended = await api('post', `/api/users/${ids.user}/suspend`)
      .send({ reason: '[테스트] 정지' })
      .expect(200);
    expect((suspended.body as Body).data).toEqual({ status: 'suspended', revokedSessions: 1 });
    // 사유는 정지와 같은 트랜잭션에서 사용자 행·감사 기록에 함께 남는다
    expect((await prisma.user.findUniqueOrThrow({ where: { id: userId } })).suspendedReason).toBe(
      '[테스트] 정지',
    );
    expect(
      await prisma.adminAuditLog.count({ where: { action: 'user.suspend', targetId: ids.user } }),
    ).toBeGreaterThanOrEqual(1);
    expect(await tokens.activeFamilyIds(userId)).toEqual([]);
    await api('post', `/api/users/${ids.user}/suspend`).send({ reason: 'x' }).expect(409);

    const filtered = await api('get', `/api/users?status=suspended&q=${encodeURIComponent(email)}`);
    expect((filtered.body as Body).data.map((u) => u.id)).toEqual([ids.user]);

    await api('post', `/api/users/${ids.user}/unsuspend`).expect(200);
    await api('post', `/api/users/${ids.user}/unsuspend`).expect(409);
    const user = await prisma.user.findUniqueOrThrow({ where: { id: userId } });
    expect(user.status).toBe('ACTIVE');
    expect(user.suspendedReason).toBeNull();
  });

  it('오류 보고 목록은 페이지 모양으로', async () => {
    const res = await api('get', '/api/errors?size=3').expect(200);
    expect((res.body as Body).meta).toMatchObject({ page: 1, size: 3 });
  });

  const got = <T>(r: { body: unknown }) => (r.body as { data: T }).data;
  type Ov = {
    switches: { signup_blocked: boolean; ai_paused: boolean; share_links_paused: boolean };
    drafts: { costThisMonthKrw: number | null };
    settings: { aiProvider: string; mailDriver: string; errorAlertEmail: unknown } | null;
  };

  it('개요: 가입 받는지·서버 설정(소유자만, 비밀값 없음)·이번 달 AI 원가', async () => {
    const d = got<Ov>(await api('get', '/api/overview').expect(200));
    expect(typeof d.switches.signup_blocked).toBe('boolean');
    expect(typeof d.switches.ai_paused).toBe('boolean');
    expect(typeof d.drafts.costThisMonthKrw).toBe('number');
    expect(typeof d.settings?.aiProvider).toBe('string');
    expect(typeof d.settings?.mailDriver).toBe('string');
    // 오류 알림 메일은 주소가 아니라 켜짐 여부만
    expect(typeof d.settings?.errorAlertEmail).toBe('boolean');
    const support = as(
      http,
      await login(http, prisma, await createAdmin(prisma, 'SUPPORT', { tag: 'ov-sup' })),
    );
    const s2 = got<Ov>(await support('get', '/api/overview').expect(200));
    expect(s2.settings).toBeNull();
    expect(s2.drafts.costThisMonthKrw).toBeNull();
  });

  it('사용자 상세: 이번 달 AI 시안 합계와 로그인된 기기 목록', async () => {
    const d = got<{
      aiThisMonth: object;
      sessionList: unknown[];
      sessions: number;
    }>(await api('get', `/api/users/${ids.user}`).expect(200));
    expect(d.aiThisMonth).toEqual({ images: 0, costKrw: 0, billedKrw: 0, creditKrw: 0 });
    expect(Array.isArray(d.sessionList)).toBe(true);
    expect(d.sessionList).toHaveLength(d.sessions);
  });

  it('공유 링크: 지원은 보기만, 운영·소유자가 거두면 다시 열리지 않고 감사 기록 share_link.revoke', async () => {
    const link = await prisma.shareLink.create({
      data: {
        publicId: pid('S'),
        projectId,
        tokenHash: `adminops${run}`.padEnd(64, '0'),
        expiresAt: new Date(Date.now() + 86_400_000),
        createdById: userId,
      },
    });
    const support = as(
      http,
      await login(http, prisma, await createAdmin(prisma, 'SUPPORT', { tag: 'sl-sup' })),
    );
    const listed = got<{ id: string }[]>(
      await support('get', '/api/share-links?active=1&size=200').expect(200),
    );
    expect(listed.find((l) => l.id === link.publicId)).toMatchObject({
      active: true,
      target: 'draft',
    });
    await support('post', `/api/share-links/${link.publicId}/revoke`).expect(403);
    const finance = as(
      http,
      await login(http, prisma, await createAdmin(prisma, 'FINANCE', { tag: 'sl-fin' })),
    );
    await finance('get', '/api/share-links').expect(403);

    expect(got(await api('post', `/api/share-links/${link.publicId}/revoke`).expect(200))).toEqual({
      revoked: true,
    });
    // 두 번째는 이미 거둔 링크: 성공이지만 바뀐 것 없음
    expect(got(await api('post', `/api/share-links/${link.publicId}/revoke`).expect(200))).toEqual({
      revoked: false,
    });
    const row = await prisma.shareLink.findUniqueOrThrow({ where: { id: link.id } });
    expect(row.revokedReason).toBe('ADMIN_REVOKED');
    const audit = await prisma.adminAuditLog.findFirstOrThrow({
      where: { action: 'share_link.revoke' },
      orderBy: { id: 'desc' },
    });
    expect(audit.targetId).toBe(link.publicId);
    await api('post', `/api/share-links/${pid('X')}/revoke`).expect(404);
  });

  it('탈퇴한 사람의 결제 기록: 재무·소유자만 보고 이메일로 찾는다', async () => {
    const mail = `withdrawn.${run}@example.com`;
    await prisma.withdrawnBillingRecord.create({
      data: {
        userPublicId: pid('D'),
        // 서비스가 저장하는 모양 그대로: 암호화한 값 + 색인 (core/common/utils/pii.ts)
        email: sealPii(mail),
        emailIndex: piiIndex(mail),
        name: sealPii('탈퇴'),
        invoiceIds: ['INV1'],
        withdrawnAt: new Date(),
      },
    });
    const support = as(
      http,
      await login(http, prisma, await createAdmin(prisma, 'SUPPORT', { tag: 'wd-sup' })),
    );
    await support('get', '/api/billing/withdrawn').expect(403);
    const res = await api('get', `/api/billing/withdrawn?q=${encodeURIComponent(mail)}`).expect(
      200,
    );
    expect(got(res)).toEqual([
      expect.objectContaining({ userId: pid('D'), email: mail, invoiceIds: ['INV1'] }),
    ]);
  });

  it('개요 그래프: 하루별 숫자(끝이 오늘), 돈 숫자는 재무·소유자만', async () => {
    type S = { days: string[]; signups: number[]; images: number[]; costKrw: number[] | null };
    const s = got<S>(await api('get', '/api/overview/series?days=7').expect(200));
    expect(s.days).toHaveLength(7);
    expect(s.signups).toHaveLength(7);
    // 이 테스트가 오늘 만든 사용자가 있으니 오늘 칸은 1 이상
    expect(s.signups[6]).toBeGreaterThanOrEqual(1);
    expect(s.costKrw).toHaveLength(7);
    await api('get', '/api/overview/series?days=5').expect(400);
    const support = as(
      http,
      await login(http, prisma, await createAdmin(prisma, 'SUPPORT', { tag: 'sr-sup' })),
    );
    expect(got<S>(await support('get', '/api/overview/series').expect(200)).costKrw).toBeNull();
  });

  it('작업실 목록: 요금제로 거르고 팀원·프로젝트 순으로 정렬, 줄마다 대표의 판', async () => {
    type W = { id: string; edition: string }[];
    const free = got<W>(await api('get', `/api/workspaces?plan=FREE&q=${ids.ws}`).expect(200));
    expect(free).toEqual([expect.objectContaining({ id: ids.ws, edition: 'FREE' })]);
    expect(got<W>(await api('get', `/api/workspaces?plan=PRO&q=${ids.ws}`).expect(200))).toEqual(
      [],
    );
    await api('get', '/api/workspaces?sort=projects').expect(200);
    await api('get', '/api/workspaces?plan=TRIAL').expect(400);
  });

  it('쪽지: 사용자 알림으로 가고 감사 기록에 내용이 남는다. 재무는 못 보낸다', async () => {
    await api('post', `/api/users/${ids.user}/message`)
      .send({ title: '안내', body: '확인 부탁드려요' })
      .expect(200);
    const n = await prisma.notification.findFirstOrThrow({
      where: { userId, type: 'admin.message' },
      orderBy: { id: 'desc' },
    });
    expect(n.payload).toEqual({ title: '안내', body: '확인 부탁드려요' });
    const audit = await prisma.adminAuditLog.findFirstOrThrow({
      where: { action: 'user.message', targetId: ids.user },
    });
    expect(audit.summary).toMatchObject({ title: '안내' });
    const finance = as(
      http,
      await login(http, prisma, await createAdmin(prisma, 'FINANCE', { tag: 'msg-fin' })),
    );
    await finance('post', `/api/users/${ids.user}/message`)
      .send({ title: 'x', body: 'y' })
      .expect(403);
  });

  it('사이트 공지: 운영·소유자가 쓰고 고치고 지운다(감사 기록), 지원은 읽기만, 위험한 주소는 400', async () => {
    // 그림 하나 올리기 (1×1 PNG) → 긴 변 1600px 이하 WebP로 줄여 둔다
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64',
    );
    const img = got<{ id: string }>(
      await api('post', '/api/notice-images').attach('file', png, 'a.png').expect(201),
    );
    const view = await api('get', `/api/notice-images/${img.id}`).expect(200);
    expect(view.headers['content-type']).toContain('image/webp');

    const body = {
      title: `새 기능 ${run}`,
      body: '## 견적서가 바뀌었어요\n- 영수증 모양\n- [도움말](/help)',
      display: 'BOTH',
      audience: ['FREE'],
      startsOn: '2026-01-01',
      endsOn: '2099-12-31',
      priority: 5,
      ctaLabel: '보러 가기',
      ctaUrl: '/projects',
      embeds: [
        { kind: 'image', image: img.id, alt: '새 견적서' },
        { kind: 'link', title: '소개 영상', url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' },
        { kind: 'link', title: '자세히', url: 'https://scenarie.xyz/help' },
      ],
    };
    const created = got<{ id: string }>(await api('post', '/api/notices').send(body).expect(201));
    type Row = {
      id: string;
      embeds: object[];
      startsOn: string;
      endsOn: string;
      audience: string[];
      active: boolean;
    };
    const list = () => api('get', '/api/notices').expect(200);
    const row = got<Row[]>(await list()).find((n) => n.id === created.id)!;
    expect(row).toMatchObject({
      startsOn: '2026-01-01',
      endsOn: '2099-12-31',
      audience: ['FREE'],
      active: true,
    });
    expect(row.embeds).toEqual([
      { kind: 'image', image: img.id, alt: '새 견적서' },
      { kind: 'link', title: '소개 영상', url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' },
      { kind: 'link', title: '자세히', url: 'https://scenarie.xyz/help' },
    ]);
    // 그림이 이 공지에 묶였다
    const n = await prisma.siteNotice.findUniqueOrThrow({ where: { publicId: created.id } });
    expect(
      (await prisma.siteNoticeImage.findUniqueOrThrow({ where: { publicId: img.id } })).noticeId,
    ).toBe(n.id);

    // 위험한 주소·모르는 붙임은 400
    for (const bad of [
      { ...body, ctaUrl: 'javascript:alert(1)' },
      { ...body, ctaLabel: null },
      // 영상 칸은 없어졌다 (영상은 링크로)
      { ...body, embeds: [{ kind: 'video', url: 'https://youtu.be/dQw4w9WgXcQ' }] },
      { ...body, embeds: [{ kind: 'link', title: 'x', url: '//evil.com' }] },
      { ...body, audience: ['TRIAL'] },
      { ...body, startsOn: '2026-05-02', endsOn: '2026-05-01' },
    ])
      await api('post', '/api/notices').send(bad).expect(400);

    // 지원: 읽기만
    const support = as(
      http,
      await login(http, prisma, await createAdmin(prisma, 'SUPPORT', { tag: 'nt-sup' })),
    );
    await support('get', '/api/notices').expect(200);
    await support('post', '/api/notices').send(body).expect(403);
    await support('delete', `/api/notices/${created.id}`).expect(403);

    // 고치기(끄기) → 지우기. 지우면 그림도 같이 지워진다
    await api('put', `/api/notices/${created.id}`)
      .send({ ...body, active: false })
      .expect(200);
    expect(got<Row[]>(await list()).find((x) => x.id === created.id)!.active).toBe(false);
    await api('delete', `/api/notices/${created.id}`).expect(204);
    await api('delete', `/api/notices/${created.id}`).expect(404);
    expect(await prisma.siteNoticeImage.findUnique({ where: { publicId: img.id } })).toBeNull();
    const audit = await prisma.adminAuditLog.findFirstOrThrow({
      where: { action: 'notice.delete', targetId: created.id },
    });
    expect(audit.summary).toMatchObject({ title: `새 기능 ${run}` });
  });

  it('긴급 설정: 모두 보고, 바꾸기는 소유자만(감사 기록 system.switch), 없는 키는 404', async () => {
    type Sw = { key: string; on: boolean }[];
    const now = got<Sw>(await api('get', '/api/emergency').expect(200));
    expect(now.map((s) => s.key)).toEqual(['signup_blocked', 'ai_paused', 'share_links_paused']);
    const ops = as(
      http,
      await login(http, prisma, await createAdmin(prisma, 'OPS', { tag: 'em-ops' })),
    );
    await ops('get', '/api/emergency').expect(200);
    await ops('put', '/api/emergency/ai_paused').send({ on: true }).expect(403);
    await api('put', '/api/emergency/nope').send({ on: true }).expect(404);
    // 다른 e2e 파일이 동시에 돈다: 전역 스위치를 실제로 켜지 않고 지금 값 그대로 다시 저장해 경로만 본다
    // (켰을 때 막히는지는 system-settings.service.spec.ts)
    const ai = now.find((s) => s.key === 'ai_paused')!;
    const after = got<Sw>(
      await api('put', '/api/emergency/ai_paused').send({ on: ai.on }).expect(200),
    );
    expect(after.find((s) => s.key === 'ai_paused')?.on).toBe(ai.on);
    await prisma.adminAuditLog.findFirstOrThrow({
      where: { action: 'system.switch', targetId: 'ai_paused' },
    });
  });

  it('감사 기록 거르기: 실패만·기간·IP·내용 글자', async () => {
    type A = { action: string }[];
    const fails = got<A>(await api('get', '/api/audit?result=fail&size=20').expect(200));
    expect(fails.every((a) => a.action.endsWith('.fail'))).toBe(true);
    const oks = got<A>(await api('get', '/api/audit?result=ok&size=20').expect(200));
    expect(oks.every((a) => !a.action.endsWith('.fail'))).toBe(true);
    const today = new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);
    const byText = got<A>(
      await api(
        'get',
        `/api/audit?q=${encodeURIComponent('확인 부탁드려요')}&from=${today}&to=${today}`,
      ).expect(200),
    );
    expect(byText.map((a) => a.action)).toContain('user.message');
    expect(
      got<A>(await api('get', '/api/audit?from=2000-01-01&to=2000-01-02').expect(200)),
    ).toEqual([]);
    await api('get', '/api/audit?from=2026-1-1').expect(400);
  });

  it('신고 목록은 다른 목록과 같은 { data: [], meta } 모양, 재무 역할은 신고(쪽지 본문)를 볼 수 없다', async () => {
    const res = await api('get', '/api/reports').expect(200);
    const body = res.body as Body;
    expect(Array.isArray(body.data)).toBe(true);
    expect(body.meta).toEqual(expect.objectContaining({ page: 1 }));
    const finance = as(
      http,
      await login(http, prisma, await createAdmin(prisma, 'FINANCE', { tag: 'fin' })),
    );
    await finance('get', '/api/reports').expect(403);
    await finance('get', '/api/reports/01NOPE000000000000000000000/context').expect(403);
  });
});
