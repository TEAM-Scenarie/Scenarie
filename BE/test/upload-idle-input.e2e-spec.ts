// 업로드 앞단(멈춘 업로드 끊기·업로드 칸 429·크기 문구·연결 끊김 로그)과 입력 정규화(NFC·날짜 공백·한국어 검증 문구),
// 진행 상태 조회 API의 요청 한도 e2e 테스트. 실제 앱·DB로 실제 소켓에 요청을 보내 확인한다. 메일 발송만 가짜로 바꾼다.
// 실행: npm run test:e2e   (MySQL 필요)
//
// [테스트용 설정]  이 파일은 앱을 만들기 전에 아래 값을 process.env에 넣는다 (Jest는 테스트 파일마다 process.env를 따로 쓴다)
//   UPLOAD_IDLE_TIMEOUT_SEC=10 : 멈춘 업로드를 10초 만에 끊어 테스트를 짧게 한다 (기본 60초).
//     너무 짧으면 여러 테스트 파일이 함께 돌아 DB가 느릴 때, 멈춘 업로드 넷이 칸을 다 잡기 전에 먼저 잡은 것이 끊겨
//     "칸이 모두 찬 상태"를 만들 수 없다
//   FILE_MAX_BYTES=102400     : 받는 도중 한도에 닿는 업로드를 작은 본문으로 만들기 위해 100KB로 줄인다
import { Logger } from '@nestjs/common';
import { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import sharp from 'sharp';
import request, { Response } from 'supertest';
import { connect, AddressInfo, Socket } from 'node:net';
import { Server } from 'node:http';
import { MailService } from '../src/core/infra/mail/mail.service';
import { PrismaService } from '../src/core/infra/prisma/prisma.service';
import { AuthService } from '../src/domains/auth/auth.service';
import { sendDeclaredUpload } from './declared-upload';
import { activeUploadCount } from '../src/domains/files/upload.guards';

const IDLE_SEC = 10;
process.env.UPLOAD_IDLE_TIMEOUT_SEC = String(IDLE_SEC);
process.env.FILE_MAX_BYTES = String(100 * 1024);

const run = Date.now();
let seq = 0;
const publicId = () => `01UPI${String(run).slice(-12)}${String(++seq).padStart(9, '0')}`;
const nfd = (s: string) => s.normalize('NFD');

type ErrorBody = { error: { code: string; message: string; details: unknown[] } };
const errorOf = (res: Response) => (res.body as ErrorBody).error;
const data = <T>(res: Response) => (res.body as { data: T }).data;

const BOUNDARY = 'upload-idle-boundary';

/** kind + file 파트로 된 multipart 본문 */
function multipartBody(file: Buffer, filename: string): Buffer {
  return Buffer.concat([
    Buffer.from(
      `--${BOUNDARY}\r\nContent-Disposition: form-data; name="kind"\r\n\r\nPRODUCT_PHOTO\r\n` +
        `--${BOUNDARY}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\n` +
        `Content-Type: image/png\r\n\r\n`,
      'utf8',
    ),
    file,
    Buffer.from(`\r\n--${BOUNDARY}--\r\n`, 'utf8'),
  ]);
}

interface RawResult {
  status: number;
  headers: string;
  body: ErrorBody & { data?: unknown };
  closedByServer: boolean;
}

/**
 * 소켓으로 업로드 요청을 직접 보낸다 (supertest는 본문을 한 번에 보내서 "보내다 멈춘" 요청을 만들 수 없다).
 *   sendBytes : 본문 중 실제로 보낼 바이트 수 (그보다 적으면 나머지는 보내지 않고 멈춘다)
 *   chunks·intervalMs : 보낼 부분을 몇 조각으로 나눠 얼마 간격으로 보낼지 (느리지만 계속 올라오는 업로드)
 *   chunked : Content-Length 대신 Transfer-Encoding: chunked로 보낸다 (크기를 미리 밝히지 않는 업로드)
 * 응답을 받고 서버가 연결을 닫으면(또는 waitMs가 지나면) 끝난다. 결과와 함께 소켓을 돌려준다.
 */
function rawUpload(
  port: number,
  path: string,
  token: string,
  body: Buffer,
  opts: { sendBytes?: number; chunks?: number; intervalMs?: number; chunked?: boolean } = {},
): { socket: Socket; done: (waitMs: number) => Promise<RawResult> } {
  const socket = connect(port, '127.0.0.1');
  const head =
    `POST ${path} HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer ${token}\r\n` +
    `Content-Type: multipart/form-data; boundary=${BOUNDARY}\r\n` +
    (opts.chunked ? 'Transfer-Encoding: chunked\r\n' : `Content-Length: ${body.length}\r\n`) +
    '\r\n';
  const sendBytes = opts.sendBytes ?? body.length;
  const chunks = opts.chunks ?? 1;
  const piece = Math.ceil(sendBytes / chunks);
  let received = Buffer.alloc(0);
  let closed = false;
  socket.on('data', (d: Buffer) => (received = Buffer.concat([received, d])));
  socket.on('error', () => undefined); // 서버가 먼저 닫아 보내던 쓰기가 실패해도 결과는 응답으로 판단한다
  const closedPromise = new Promise<void>((resolve) =>
    socket.on('close', () => {
      closed = true;
      resolve();
    }),
  );
  socket.on('connect', () => {
    socket.write(head);
    let offset = 0;
    const sendNext = () => {
      if (socket.destroyed || offset >= sendBytes) {
        if (opts.chunked && !socket.destroyed && sendBytes >= body.length)
          socket.write('0\r\n\r\n');
        return;
      }
      const part = body.subarray(offset, Math.min(offset + piece, sendBytes));
      offset += part.length;
      socket.write(
        opts.chunked
          ? Buffer.concat([
              Buffer.from(`${part.length.toString(16)}\r\n`),
              part,
              Buffer.from('\r\n'),
            ])
          : part,
      );
      if (offset < sendBytes) setTimeout(sendNext, opts.intervalMs ?? 0);
      else sendNext();
    };
    sendNext();
  });
  const done = async (waitMs: number): Promise<RawResult> => {
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([closedPromise, new Promise((r) => (timer = setTimeout(r, waitMs)))]);
    clearTimeout(timer); // 남은 대기 타이머 때문에 테스트 프로세스가 끝나지 않는 일이 없게
    const text = received.toString('utf8');
    const [headers, ...rest] = text.split('\r\n\r\n');
    const status = Number(/^HTTP\/1\.1 (\d{3})/.exec(headers)?.[1] ?? 0);
    let payload = rest.join('\r\n\r\n');
    // Content-Length 응답이 아니면(chunked) 본문의 조각 길이 줄을 걷어낸다
    if (/transfer-encoding: chunked/i.test(headers)) {
      payload = payload.replace(/(^|\r\n)[0-9a-f]+\r\n/gi, '');
    }
    let parsed: RawResult['body'] = { error: { code: '', message: '', details: [] } };
    try {
      parsed = JSON.parse(payload.trim() || '{}') as RawResult['body'];
    } catch {
      /* 응답이 없거나 JSON이 아니면 status 0 등으로 드러난다 */
    }
    return { status, headers, body: parsed, closedByServer: closed };
  };
  return { socket, done };
}

describe('업로드 앞단·입력 정규화·조회 한도 (e2e)', () => {
  let app: NestExpressApplication;
  let http: Server;
  let port = 0;
  let prisma: PrismaService;
  let errorLog: jest.SpyInstance;

  // 업로드 칸은 사용자별로 세므로 사용자 셋을 만든다 (각자 자기 워크스페이스·프로젝트의 OWNER)
  type Who = 'a' | 'b' | 'c';
  const users = {} as Record<Who, { token: string; wid: string; pid: string }>;
  let png: Buffer;

  const auth = (who: Who, req: request.Test) =>
    req.set('Authorization', `Bearer ${users[who].token}`);
  const filesPath = (who: Who) => `/api/v1/projects/${users[who].pid}/files`;
  const upload = (who: Who, name = 'photo.png') =>
    auth(who, request(http).post(filesPath(who)))
      .field('kind', 'PRODUCT_PHOTO')
      .attach('file', png, name);

  beforeAll(async () => {
    const { AppModule } = await import('../src/app.module');
    const { setupApp } = await import('../src/app.setup');
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication<NestExpressApplication>();
    setupApp(app);
    await app.listen(0, '127.0.0.1');
    http = app.getHttpServer();
    port = (http.address() as AddressInfo).port;
    prisma = app.get(PrismaService);
    jest.spyOn(MailService.prototype, 'send').mockResolvedValue(undefined);
    errorLog = jest.spyOn(Logger.prototype, 'error');
    // DB 연결을 미리 여러 개 열어 둔다. 동시에 온 업로드 요청이 새 연결을 여느라 권한 확인이 늦어지면(개발 PC의 Docker MySQL은
    // 새 연결에 2초 가까이 걸리기도 한다) 멈춘 업로드들이 동시에 칸을 잡는 순간을 만들기 어렵다
    await Promise.all(Array.from({ length: 8 }, () => prisma.$queryRaw`SELECT SLEEP(0.2)`));
    png = await sharp({ create: { width: 16, height: 16, channels: 3, background: '#fa0' } })
      .png()
      .toBuffer();

    for (const who of ['a', 'b', 'c'] as const) {
      const user = await prisma.user.create({
        data: {
          publicId: publicId(),
          email: `upi-${who}.${run}@example.com`,
          name: `사용자${who}`,
          emailVerifiedAt: new Date(),
        },
      });
      const token = (await app.get(AuthService).startSession(user, {})).accessToken;
      const ws = await request(http)
        .post('/api/v1/workspaces')
        .set('Authorization', `Bearer ${token}`)
        .send({ name: `업로드 ${who}`, businessType: 'STUDIO' })
        .expect(201);
      const wid = data<{ id: string }>(ws).id;
      const p = await request(http)
        .post(`/api/v1/workspaces/${wid}/projects`)
        .set('Authorization', `Bearer ${token}`)
        .send({ title: `프로젝트 ${who}`, clientName: '광고주', dueDate: '2026-11-20' })
        .expect(201);
      users[who] = { token, wid, pid: data<{ id: string }>(p).id };
    }
  });

  afterAll(async () => {
    jest.restoreAllMocks();
    await app?.close();
  });

  // ---------- 멈춘 업로드 ----------

  it('본문을 보내다 멈춘 업로드는 멈춘 시간이 지나면 408로 끊기고, 차지하던 칸(사용자·서버 전체)이 풀린다', async () => {
    const body = multipartBody(png, 'stall.png');
    const stall = (who: Who) =>
      rawUpload(port, filesPath(who), users[who].token, body, { sendBytes: 120 });
    // a 2건 + b 2건 = 메모리 업로드 서버 전체 4칸이 모두 찬다
    const stalled = [stall('a'), stall('a'), stall('b'), stall('b')];

    // 칸이 없으면 429 + details[0].retryAfterSeconds + Retry-After 헤더
    // 네 요청이 권한 확인을 마치고 칸을 실제로 잡을 때까지 기다린다. 시간을 정해 두고 기다리면 부하가 큰 실행(첫 실행,
    // 여러 테스트 파일이 함께 도는 경우)에서 칸을 다 잡기 전에 확인해 결과가 흔들리므로, 진행 중인 수를 직접 본다
    for (let i = 0; i < 200 && activeUploadCount('memory') < 4; i++) {
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(activeUploadCount('memory')).toBe(4);
    const full = await upload('c');
    expect(full.status).toBe(429);
    expect(errorOf(full).code).toBe('TOO_MANY_REQUESTS');
    expect(errorOf(full).details).toEqual([{ retryAfterSeconds: 5 }]);
    expect(full.headers['retry-after']).toBe('5');

    // 멈춘 업로드는 IDLE_SEC 뒤 408 REQUEST_TIMEOUT을 받고 서버가 연결을 닫는다
    const results = await Promise.all(stalled.map((s) => s.done((IDLE_SEC + 4) * 1000)));
    for (const r of results) {
      expect(r.status).toBe(408);
      expect(r.body.error.code).toBe('REQUEST_TIMEOUT');
      expect(r.headers.toLowerCase()).toContain('connection: close');
      expect(r.closedByServer).toBe(true);
    }

    // 칸이 풀려 같은 사용자도, 다른 사용자도 바로 올릴 수 있다
    await upload('a').expect(201);
    await upload('c').expect(201);
    // 멈춘 업로드를 끊으며 난 multer 오류는 오류 로그로 남기지 않는다
    expect(errorLog.mock.calls.map((c: unknown[]) => String(c[0]))).not.toEqual(
      expect.arrayContaining([expect.stringContaining('Request aborted')]),
    );
  }, 60_000);

  it('느려도 계속 올라오는 업로드는 멈춘 시간 제한보다 오래 걸려도 끝까지 받는다', async () => {
    const body = multipartBody(png, 'slow.png');
    // 13조각을 1초 간격으로: 전체 약 12초 (멈춘 시간 제한 10초보다 김), 조각 사이는 10초보다 훨씬 짧다
    const slow = rawUpload(port, filesPath('a'), users.a.token, body, {
      chunks: 13,
      intervalMs: 1000,
    });
    const started = Date.now();
    const r = await slow.done(40_000);
    slow.socket.destroy();
    expect(Date.now() - started).toBeGreaterThan(IDLE_SEC * 1000);
    expect(r.status).toBe(201);
    expect((r.body.data as { originalName: string }).originalName).toBe('slow.png');
  }, 60_000);

  it('업로드 중 클라이언트가 연결을 끊으면 오류 로그(스택) 없이 칸만 돌려준다', async () => {
    errorLog.mockClear();
    const body = multipartBody(png, 'abort.png');
    // 하나는 머리글·본문 일부를 보내자마자(권한 확인 중에), 하나는 본문을 받기 시작한 뒤에 끊는다
    const aborted = [1, 2].map(() =>
      rawUpload(port, filesPath('b'), users.b.token, body, { sendBytes: 120 }),
    );
    await new Promise((r) => setTimeout(r, 30));
    aborted[0].socket.destroy();
    await new Promise((r) => setTimeout(r, 1500));
    aborted[1].socket.destroy();
    await new Promise((r) => setTimeout(r, 500));
    expect(errorLog).not.toHaveBeenCalled();
    await upload('b').expect(201); // 두 칸 모두 풀렸다
  });

  // ---------- 크기 한도 문구 ----------

  it('413 FILE_TOO_LARGE 문구에 한도가 들어 있다 (본문 전 Content-Length 확인·받는 도중 한도 모두)', async () => {
    const declared = await sendDeclaredUpload(
      http,
      filesPath('a'),
      users.a.token,
      50 * 1024 * 1024,
    );
    expect(declared.status).toBe(413);
    expect(declared.body.error?.message).toBe('파일 크기가 업로드 제한(최대 100KB)을 넘었어요.');

    // 크기를 밝히지 않은(chunked) 업로드는 multer가 받는 도중 한도에서 끊는다
    const big = multipartBody(Buffer.concat([png, Buffer.alloc(150 * 1024)]), 'big.png');
    const r = await rawUpload(port, filesPath('a'), users.a.token, big, {
      chunked: true,
      chunks: 4,
    }).done(10_000);
    expect(r.status).toBe(413);
    expect(r.body.error.code).toBe('FILE_TOO_LARGE');
    expect(r.body.error.message).toBe('파일 크기가 업로드 제한(최대 100KB)을 넘었어요.');
  });

  // ---------- 입력 정규화 ----------

  it('NFD 한글 제목·검색어·파일 이름은 NFC로 저장·검색된다 (비교·글자 수도 NFC 기준)', async () => {
    const title = '맥에서 만든 캔들 촬영';
    const created = await auth(
      'a',
      request(http).post(`/api/v1/workspaces/${users.a.wid}/projects`),
    )
      .send({ title: nfd(title), clientName: nfd('빛솔 캔들') })
      .expect(201);
    const project = data<{ id: string; title: string; clientName: string }>(created);
    expect(project.title).toBe(title);
    expect(project.clientName).toBe('빛솔 캔들');
    const row = await prisma.project.findUniqueOrThrow({ where: { publicId: project.id } });
    expect(row.title).toBe(title);

    // NFD 검색어로도, NFC 검색어로도 찾는다
    for (const q of [nfd('캔들 촬영'), '캔들 촬영']) {
      const found = await auth('a', request(http).get(`/api/v1/workspaces/${users.a.wid}/projects`))
        .query({ q })
        .expect(200);
      expect(data<{ id: string }[]>(found).map((p) => p.id)).toContain(project.id);
    }

    // 보이는 글자 200자(NFC)는 NFD로 보내도 받는다 (NFD 그대로면 코드 포인트가 늘어 상한에 걸린다)
    await auth('a', request(http).post(`/api/v1/workspaces/${users.a.wid}/projects`))
      .send({ title: nfd('캔'.repeat(200)), clientName: '광고주' })
      .expect(201);

    // 파일 이름: NFD + 끝 공백 → NFC, 확장자를 다시 붙이지 않음
    const uploaded = await upload('a', nfd('최종본.png '));
    expect(uploaded.status).toBe(201);
    expect(data<{ originalName: string }>(uploaded).originalName).toBe('최종본.png');
  });

  it('날짜 필터·납기는 앞뒤 공백을 지워 받는다', async () => {
    const list = await auth('a', request(http).get(`/api/v1/workspaces/${users.a.wid}/projects`))
      .query({ dueBefore: ' 2026-12-01 ' })
      .expect(200);
    expect(data<{ id: string }[]>(list).map((p) => p.id)).toContain(users.a.pid);
    const patched = await auth('a', request(http).patch(`/api/v1/projects/${users.a.pid}`))
      .send({ dueDate: '2026-12-24 ' })
      .expect(200);
    expect(data<{ dueDate: string }>(patched).dueDate).toContain('2026-12-24');
    await auth('a', request(http).get(`/api/v1/workspaces/${users.a.wid}/activities`))
      .query({ from: ' 2026-01-01', to: '2026-12-31 ' })
      .expect(200);
  });

  it('검증 오류 details는 영어 기본 문구 대신 필드 이름이 든 한국어 문장', async () => {
    const res = await auth(
      'a',
      request(http).post(`/api/v1/workspaces/${users.a.wid}/projects`),
    ).send({
      title: 'x'.repeat(201),
      clientName: 3,
      unknownField: 1,
    });
    expect(res.status).toBe(400);
    const details = errorOf(res).details as string[];
    expect(details).toEqual(
      expect.arrayContaining([
        '제목은 200자 이하여야 해요.',
        '광고주 회사 이름은 문자열이어야 해요.',
        '알 수 없는 항목(unknownField)은 보낼 수 없어요.',
      ]),
    );
    expect(details.filter((d) => /must|should/.test(d))).toEqual([]);
  });

  // ---------- 진행 상태 조회 API의 요청 한도 ----------

  it('시안 버전·묶음·납품 회차 조회는 기본 한도(분당 120회)를 넘겨 불러도 429가 나지 않는다', async () => {
    for (const path of [
      '/api/v1/draft-versions/01NOTEXIST0000000000000000',
      '/api/v1/drafts/01NOTEXIST0000000000000000',
      `/api/v1/projects/${users.c.pid}/drafts`,
      '/api/v1/deliveries/01NOTEXIST0000000000000000',
    ]) {
      const statuses = new Set<number>();
      for (let i = 0; i < 130; i++) {
        statuses.add((await auth('c', request(http).get(path))).status);
      }
      expect([...statuses]).not.toContain(429);
    }
  }, 60_000);
});
