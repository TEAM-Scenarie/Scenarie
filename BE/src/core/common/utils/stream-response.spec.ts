// 파일 스트림 응답의 정리·오류 처리 (stream-response.ts) 단위 테스트.
// 실제 HTTP 서버를 띄우고 받는 쪽이 중간에 끊는 상황을 만들어, 열어 둔 파일이 닫히는지 확인한다.
import express from 'express';
import { createReadStream } from 'node:fs';
import { mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import { get, IncomingMessage, Server } from 'node:http';
import { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { zipStream } from './zip';
import { pipeToResponse, releaseOnClose } from './stream-response';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** 조건이 맞을 때까지 잠깐씩 기다린다 (최대 2초) */
async function waitFor(check: () => boolean): Promise<boolean> {
  for (let i = 0; i < 100 && !check(); i++) await sleep(20);
  return check();
}

describe('stream-response', () => {
  let dir: string;
  let bigFile: string;
  let server: Server | undefined;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'stream-response-'));
    bigFile = join(dir, 'big.bin');
    // 소켓 버퍼 + 스트림 버퍼보다 훨씬 커서, 받는 쪽이 끊을 때 아직 다 읽지 않은 상태가 되는 크기
    await writeFile(bigFile, Buffer.alloc(16 * 1024 * 1024, 7));
  });

  afterEach(async () => {
    await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
    server = undefined;
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  /** 서버를 띄우고 주소를 돌려준다 */
  async function listen(app: express.Express): Promise<string> {
    server = app.listen(0);
    await new Promise((r) => server!.once('listening', r));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  }

  /** 응답의 첫 조각을 받은 뒤 연결을 끊는다 (다운로드 취소, 이미지 로드 취소와 같은 상황) */
  function abortAfterFirstChunk(url: string): Promise<void> {
    return new Promise((resolve) => {
      const req = get(url, (res) => {
        res.once('data', () => {
          req.destroy();
          resolve();
        });
      });
      req.on('error', () => undefined);
    });
  }

  /** 응답 전체(상태·헤더·본문)를 받는다. 연결이 중간에 끊기면 aborted: true */
  function fetchAll(
    url: string,
  ): Promise<{ res: IncomingMessage; body: Buffer; aborted: boolean }> {
    return new Promise((resolve) => {
      const req = get(url, (res) => {
        const chunks: Buffer[] = [];
        let aborted = false;
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('aborted', () => (aborted = true));
        res.on('error', () => (aborted = true));
        res.on('close', () => resolve({ res, body: Buffer.concat(chunks), aborted }));
      });
      req.on('error', () => undefined);
    });
  }

  it('받는 쪽이 중간에 끊으면 원본 파일 스트림을 닫는다 (pipeToResponse)', async () => {
    let source: Readable | undefined;
    const app = express();
    app.get('/', (_req, res) => {
      source = createReadStream(bigFile);
      res.setHeader('Content-Length', 16 * 1024 * 1024);
      pipeToResponse(res, source, () => undefined);
    });
    await abortAfterFirstChunk(await listen(app));
    expect(await waitFor(() => source?.destroyed === true)).toBe(true);
    // 파일 디스크립터까지 닫혔다 ('close'는 fd를 닫은 뒤에 온다)
    expect(await waitFor(() => source?.closed === true)).toBe(true);
  });

  it('응답이 이미 닫혀 있으면(처리하는 사이 끊김) 바로 닫는다', () => {
    const source = new PassThrough();
    const res = { writableFinished: false, destroyed: true, once: jest.fn() };
    releaseOnClose(res as never, source);
    expect(source.destroyed).toBe(true);
    expect(res.once).not.toHaveBeenCalled();
  });

  it('끝까지 보낸 응답에서는 원본을 따로 닫지 않는다 (스스로 끝난다)', async () => {
    let source: PassThrough | undefined;
    const app = express();
    app.get('/', (_req, res) => {
      source = new PassThrough();
      pipeToResponse(res, source, () => undefined);
      source.end('hello');
    });
    const { res, body, aborted } = await fetchAll(await listen(app));
    expect(res.statusCode).toBe(200);
    expect(body.toString()).toBe('hello');
    expect(aborted).toBe(false);
  });

  it('ZIP을 받다 끊으면 ZIP 스트림과 읽던 항목의 파일이 모두 닫힌다 (releaseOnClose + zipStream)', async () => {
    let entryStream: Readable | undefined;
    let zip: Readable | undefined;
    const app = express();
    app.get('/', (_req, res) => {
      zip = Readable.from(
        zipStream([
          {
            name: 'big.bin',
            size: 16 * 1024 * 1024,
            modifiedAt: new Date(),
            open: () => (entryStream = createReadStream(bigFile)),
          },
        ]),
      );
      // 컨트롤러가 하는 것과 같다: Nest가 pipe하기 전에 닫힘 처리를 붙인다
      releaseOnClose(res, zip);
      zip.pipe(res);
    });
    await abortAfterFirstChunk(await listen(app));
    expect(await waitFor(() => zip?.destroyed === true)).toBe(true);
    expect(await waitFor(() => entryStream?.closed === true)).toBe(true);
  });

  it('보내기 전 읽기 오류는 JSON 500 (파일 헤더를 떼고, 캐시하지 않고, 원문을 내보내지 않음)', async () => {
    const logged: string[] = [];
    const app = express();
    app.get('/', (_req, res) => {
      res.setHeader('Content-Type', 'image/png');
      res.setHeader('Content-Disposition', 'inline; filename="a.png"');
      res.setHeader('Content-Length', 100);
      res.setHeader('Cache-Control', 'private, max-age=600');
      const source = new Readable({
        read() {
          this.destroy(new Error("EIO: i/o error, read '/srv/uploads/a.png'"));
        },
      });
      pipeToResponse(res, source, (e) => logged.push(e.message));
    });
    const { res, body } = await fetchAll(await listen(app));
    expect(res.statusCode).toBe(500);
    expect(res.headers['content-type']).toContain('application/json');
    expect(res.headers['content-disposition']).toBeUndefined();
    expect(res.headers['cache-control']).toBe('no-store');
    expect(JSON.parse(body.toString())).toEqual({
      error: {
        code: 'INTERNAL_ERROR',
        message: '서버에 문제가 생겼어요. 잠시 뒤 다시 해 주세요.',
        details: [],
      },
    });
    expect(body.toString()).not.toContain('/srv/uploads');
    expect(logged[0]).toContain('EIO'); // 원문은 서버 로그에만
  });

  it('보내는 도중의 읽기 오류는 연결을 끊는다 (잘린 응답을 정상 종료로 보내지 않음)', async () => {
    const app = express();
    app.get('/', (_req, res) => {
      res.setHeader('Content-Length', 1000);
      const source = new PassThrough();
      pipeToResponse(res, source, () => undefined);
      source.write(Buffer.alloc(10));
      setTimeout(() => source.destroy(new Error('EIO')), 50);
    });
    const { res, body, aborted } = await fetchAll(await listen(app));
    expect(res.statusCode).toBe(200);
    expect(body.length).toBeLessThan(1000);
    expect(aborted).toBe(true);
  });

  it('파일 핸들에서 만든 스트림도 끊기면 핸들이 닫힌다 (저장소 read와 같은 방식)', async () => {
    let source: Readable | undefined;
    const app = express();
    app.get('/', (_req, res) => {
      void open(bigFile, 'r').then((h) => {
        source = h.createReadStream();
        pipeToResponse(res, source, () => undefined);
      });
    });
    await abortAfterFirstChunk(await listen(app));
    expect(await waitFor(() => source?.closed === true)).toBe(true);
  });
});
