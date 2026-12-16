// 모든 API에 공통으로 걸리는 요청 입력 규칙 e2e 테스트. (core/common/request-input.ts, core/common/utils/text-rules.ts 등)
// 실제 앱·DB로 실제 경로에 요청을 보내 확인한다. 메일 발송만 가짜로 바꾼다.
// 실행: npm run test:e2e   (MySQL 필요)
import { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import sharp from 'sharp';
import request, { Response } from 'supertest';
import type { App } from 'supertest/types';
import { MailService } from '../src/core/infra/mail/mail.service';
import { PrismaService } from '../src/core/infra/prisma/prisma.service';
import { AuthService } from '../src/domains/auth/auth.service';

const run = Date.now();
let seq = 0;
const publicId = () => `01INR${String(run).slice(-12)}${String(++seq).padStart(9, '0')}`;
const email = (name: string) => `inr-${name}.${run}@example.com`;

// 보이지 않는 글자는 소스에 그대로 적지 않고 코드 포인트로 만든다 (편집기·도구가 바꾸거나 숨기지 않게)
const ch = (...cps: number[]) => String.fromCodePoint(...cps);
const LONE = String.fromCharCode(0xd800); // 짝이 없는 상위 서로게이트
const ZWSP = ch(0x200b);
const RLO = ch(0x202e);
const NUL = ch(0);

type ErrorBody = { error: { code: string; message: string; details: unknown[] } };
const errorOf = (res: Response) => (res.body as ErrorBody).error;
const data = <T>(res: Response) => (res.body as { data: T }).data;

describe('요청 입력 공통 규칙 (e2e)', () => {
  let app: NestExpressApplication;
  let http: App;
  let prisma: PrismaService;
  let token = '';
  let pid = '';

  const auth = (req: request.Test) => req.set('Authorization', `Bearer ${token}`);

  beforeAll(async () => {
    const { AppModule } = await import('../src/app.module');
    const { setupApp } = await import('../src/app.setup');
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication<NestExpressApplication>();
    setupApp(app);
    await app.init();
    http = app.getHttpServer();
    prisma = app.get(PrismaService);
    jest.spyOn(MailService.prototype, 'send').mockResolvedValue(undefined);

    const user = await prisma.user.create({
      data: {
        publicId: publicId(),
        email: email('owner'),
        name: '소유자',
        emailVerifiedAt: new Date(),
      },
    });
    token = (await app.get(AuthService).startSession(user, {})).accessToken;
    const ws = await auth(request(http).post('/api/v1/workspaces'))
      .send({ name: '입력 규칙', businessType: 'STUDIO' })
      .expect(201);
    const wid = data<{ id: string }>(ws).id;
    const p = await auth(request(http).post(`/api/v1/workspaces/${wid}/projects`))
      .send({ title: '원래 제목', clientName: '광고주' })
      .expect(201);
    pid = data<{ id: string }>(p).id;
  });

  afterAll(async () => {
    jest.restoreAllMocks();
    await app?.close();
  });

  const projectTitle = async () =>
    (await prisma.project.findUniqueOrThrow({ where: { publicId: pid } })).title;

  // ---------- 인증 없이 부를 수 있는 API ----------

  it('짝이 맞지 않는 서로게이트가 든 이메일은 로그인·가입·비밀번호 찾기·인증 메일 재발송 모두 400 (500 아님)', async () => {
    const bad = `a${LONE}b@example.com`;
    for (const [path, body] of [
      ['/auth/login', { email: bad, password: 'whatever1' }],
      [
        '/auth/signup',
        { email: bad, password: 'Str0ng-pass!', name: '홍', agreeTerms: true, agreePrivacy: true },
      ],
      ['/auth/password/forgot', { email: bad }],
      ['/auth/verify-email/resend', { email: bad }],
    ] as const) {
      const res = await request(http).post(`/api/v1${path}`).send(body);
      expect(res.status).toBe(400);
      expect(errorOf(res).code).toBe('VALIDATION_FAILED');
    }
  });

  it('아주 깊게 중첩된 JSON은 로그인 API에서도 400 (DTO에 없는 필드여도)', async () => {
    const deep = '['.repeat(4000) + ']'.repeat(4000);
    const res = await request(http)
      .post('/api/v1/auth/login')
      .set('Content-Type', 'application/json')
      .send(`{"email":"${email('deep')}","password":"x","extra":${deep}}`);
    expect(res.status).toBe(400);
    expect(errorOf(res).code).toBe('VALIDATION_FAILED');
  });

  it('__proto__·constructor 키는 다른 모르는 필드처럼 400', async () => {
    for (const key of ['__proto__', 'constructor']) {
      const res = await request(http)
        .post('/api/v1/auth/login')
        .set('Content-Type', 'application/json')
        .send(`{"email":"${email('proto')}","password":"x","${key}":{"admin":true}}`);
      expect(res.status).toBe(400);
      expect(errorOf(res).code).toBe('VALIDATION_FAILED');
    }
  });

  it('깨진 JSON·없는 경로는 라이브러리 원문 대신 한국어 문장', async () => {
    const broken = await request(http)
      .post('/api/v1/auth/login')
      .set('Content-Type', 'application/json')
      .send('{"email":');
    expect(errorOf(broken).message).toBe('요청 본문은 올바른 JSON 객체(또는 배열)여야 해요.');
    const nope = await request(http).get('/api/v1/nope').expect(404);
    expect(errorOf(nope)).toEqual({
      code: 'NOT_FOUND',
      message: '요청한 API를 찾을 수 없어요.',
      details: [],
    });
  });

  // ---------- 본문 형식 ----------

  it('폼(urlencoded) 본문은 읽지 않고 415, 값도 바뀌지 않는다', async () => {
    const res = await auth(request(http).patch(`/api/v1/projects/${pid}`))
      .type('form')
      .send('title=x');
    expect(res.status).toBe(415);
    expect(errorOf(res).code).toBe('VALIDATION_FAILED');
    expect(await projectTitle()).toBe('원래 제목');
  });

  it('text/plain·XML 본문은 무시된 채 200이 되지 않고 415', async () => {
    for (const [type, body] of [
      ['text/plain', '{"title":"x"}'],
      ['application/xml', '<title>x</title>'],
    ]) {
      const res = await auth(request(http).patch(`/api/v1/projects/${pid}`))
        .set('Content-Type', type)
        .send(body);
      expect(res.status).toBe(415);
    }
    expect(await projectTitle()).toBe('원래 제목');
  });

  it('업로드 API가 아닌 곳으로 보낸 multipart 본문은 415', async () => {
    const res = await auth(request(http).patch(`/api/v1/projects/${pid}`)).field('title', 'x');
    expect(res.status).toBe(415);
    expect(await projectTitle()).toBe('원래 제목');
  });

  // ---------- 인증 헤더·캐시 ----------

  it('Authorization의 인증 방식 이름은 대소문자를 가리지 않는다 (bearer·BEARER)', async () => {
    for (const scheme of ['Bearer', 'bearer', 'BEARER']) {
      await request(http).get('/api/v1/me').set('Authorization', `${scheme} ${token}`).expect(200);
    }
    await request(http).get('/api/v1/me').set('Authorization', `Basic ${token}`).expect(401);
  });

  it('내 정보·로그인 실패 같은 API 응답은 Cache-Control: no-store', async () => {
    const me = await auth(request(http).get('/api/v1/me')).expect(200);
    expect(me.headers['cache-control']).toBe('no-store');
    const login = await request(http)
      .post('/api/v1/auth/login')
      .send({ email: email('nobody'), password: 'wrong-pass1' });
    expect(login.headers['cache-control']).toBe('no-store');
  });

  // ---------- 한 줄 글·여러 줄 글 ----------

  it('이름·제목에 줄바꿈·NUL·글자 방향 제어 문자, 보이는 글자가 없는 값은 400', async () => {
    // supertest 요청은 보낼 때 서버를 열고 끝나면 닫으므로, 요청 객체는 보낼 때 하나씩 만든다
    const cases: Array<[() => request.Test, object]> = [
      [() => request(http).patch(`/api/v1/projects/${pid}`), { title: `a${NUL}b` }],
      [() => request(http).patch(`/api/v1/projects/${pid}`), { title: 'a\nb' }],
      [() => request(http).patch(`/api/v1/projects/${pid}`), { title: `${RLO}abc` }],
      [() => request(http).patch(`/api/v1/projects/${pid}`), { clientName: ZWSP }],
      [() => request(http).patch('/api/v1/me'), { name: ZWSP }],
      [() => request(http).post('/api/v1/workspaces'), { name: 'a\tb', businessType: 'STUDIO' }],
    ];
    for (const [req, body] of cases) {
      const res = await auth(req()).send(body);
      expect(res.status).toBe(400);
      expect(errorOf(res).code).toBe('VALIDATION_FAILED');
    }
    expect(await projectTitle()).toBe('원래 제목');
  });

  it('가입 이름에 줄바꿈이 들어가면 400 (메일 제목·본문에 그대로 들어가는 값)', async () => {
    const res = await request(http)
      .post('/api/v1/auth/signup')
      .send({
        email: email('crlf'),
        password: 'Str0ng-pass!',
        name: 'a\r\nBcc: x',
        agreeTerms: true,
        agreePrivacy: true,
      });
    expect(res.status).toBe(400);
    expect(errorOf(res).code).toBe('VALIDATION_FAILED');
    expect(await prisma.user.findUnique({ where: { email: email('crlf') } })).toBeNull();
  });

  it('필수 필드를 빼고 보내면 형식 오류가 아니라 "꼭 보내야 해요"로 안내한다', async () => {
    const res = await auth(request(http).post(`/api/v1/projects/${pid}/deliveries`)).send({});
    expect(res.status).toBe(400);
    expect(errorOf(res).details).toEqual(['제목은 꼭 보내야 해요.']);
  });

  it('납품 회차: 메모의 줄바꿈은 받고, 제목의 역슬래시는 그대로 저장된다', async () => {
    // 납품은 시안 승인 뒤에만 시작할 수 있어 상태만 맞춘다 (흐름 자체는 billing-delivery.e2e-spec.ts)
    await prisma.project.update({ where: { publicId: pid }, data: { status: 'APPROVED' } });

    const bad = await auth(request(http).post(`/api/v1/projects/${pid}/deliveries`)).send({
      title: `a${NUL}b`,
    });
    expect(bad.status).toBe(400);

    const created = await auth(request(http).post(`/api/v1/projects/${pid}/deliveries`))
      .send({ title: 'x\\y', note: '첫 줄\n둘째 줄\r\n\t셋째 줄' })
      .expect(201);
    const delivery = data<{ id: string; title: string; note: string }>(created);
    expect(delivery.title).toBe('x\\y');
    expect(delivery.note).toBe('첫 줄\n둘째 줄\n\t셋째 줄'); // \r\n도 \n으로 맞춰 저장한다
    const listed = data<Array<{ id: string; title: string }>>(
      await auth(request(http).get(`/api/v1/projects/${pid}/deliveries`)).expect(200),
    );
    expect(listed.find((d) => d.id === delivery.id)?.title).toBe('x\\y');
    const stored = await prisma.delivery.findUniqueOrThrow({ where: { publicId: delivery.id } });
    expect(stored.title).toBe('x\\y');

    // 여러 줄 글이라도 줄바꿈·탭 외의 제어 문자와 글자 방향 제어 문자는 받지 않는다
    for (const note of [`a${NUL}b`, `a${RLO}b`]) {
      const res = await auth(request(http).patch(`/api/v1/deliveries/${delivery.id}`)).send({
        note,
      });
      expect(res.status).toBe(400);
    }
  });

  it('JSON 값이지만 객체·배열이 아닌 본문(null)은 "JSON 객체여야 한다"로 안내한다', async () => {
    const res = await auth(request(http).post(`/api/v1/projects/${pid}/archive`))
      .set('Content-Type', 'application/json')
      .send('null');
    expect(res.status).toBe(400);
    expect(errorOf(res).message).toBe('요청 본문은 올바른 JSON 객체(또는 배열)여야 해요.');
  });

  it('쿼리의 정수 값도 본문과 같은 표기만 받는다 (페이지·비용 미리 보기의 imageCount)', async () => {
    for (const bad of ['02', '+1', '1.0', '%201']) {
      const res = await auth(request(http).get(`/api/v1/projects/${pid}/activities?page=${bad}`));
      expect([bad, res.status]).toEqual([bad, 400]);
    }
    await auth(request(http).get(`/api/v1/projects/${pid}/activities?page=1`)).expect(200);
    for (const bad of ['02', '%202', '2.0']) {
      const res = await auth(
        request(http).get(`/api/v1/projects/${pid}/drafts/estimate?imageCount=${bad}`),
      );
      expect([bad, res.status]).toEqual([bad, 400]);
    }
  });

  it('형식이 틀린 숫자에는 형식 오류 문장만 나오고 범위 문장은 섞이지 않는다', async () => {
    const res = await auth(
      request(http).get(`/api/v1/projects/${pid}/drafts/estimate?imageCount=02`),
    ).expect(400);
    expect(errorOf(res).details).toEqual(['imageCount 항목은 정수여야 해요.']);
  });

  it('이름·제목의 방향 표시 문자(LRM·RLM·ALM)도 400', async () => {
    for (const mark of [ch(0x200e), ch(0x200f), ch(0x061c)]) {
      const res = await auth(request(http).patch(`/api/v1/projects/${pid}`)).send({
        title: `ab${mark}`,
      });
      expect(res.status).toBe(400);
    }
  });

  it('업로드한 파일 이름의 제어 문자·글자 방향 제어 문자는 거절하지 않고 지워서 저장한다', async () => {
    const png = await sharp({
      create: { width: 8, height: 8, channels: 3, background: '#0af' },
    })
      .png()
      .toBuffer();
    const res = await auth(request(http).post(`/api/v1/projects/${pid}/files`))
      .field('kind', 'ETC')
      .attach('file', png, `${RLO}gnp\t.png`)
      .expect(201);
    expect(data<{ originalName: string }>(res).originalName).toBe('gnp.png');
  });
});
