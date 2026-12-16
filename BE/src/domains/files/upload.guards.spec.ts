// 업로드 동시 처리 수 제한 (upload.guards.ts acquireUploadSlot)·본문 크기 미리 확인(assertDeclaredSize)·
// 크기 문구·본문이 멈춘 업로드 감시(watchUploadIdle) 단위 테스트
import { Request, Response } from 'express';
import { EventEmitter } from 'node:events';
import { AppException, ErrorBody } from '../../core/errors';
import {
  acquireUploadSlot,
  assertDeclaredSize,
  fileTooLargeMessage,
  formatByteSize,
  MULTIPART_OVERHEAD_BYTES,
  UPLOAD_RETRY_AFTER_SECONDS,
  uploadDeadlineMs,
  watchUploadIdle,
} from './upload.guards';

describe('assertDeclaredSize', () => {
  const LIMIT = 20 * 1024 * 1024;
  const check = (contentLength: string | undefined) => {
    try {
      assertDeclaredSize({ headers: { 'content-length': contentLength } }, LIMIT, '너무 큼');
      return null;
    } catch (e) {
      const body = (e as AppException).getResponse() as ErrorBody;
      return [(e as AppException).getStatus(), body.code, body.message];
    }
  };

  it('Content-Length가 한도 + multipart 여유를 넘으면 본문을 읽기 전에 413 FILE_TOO_LARGE', () => {
    expect(check(String(LIMIT + MULTIPART_OVERHEAD_BYTES + 1))).toEqual([
      413,
      'FILE_TOO_LARGE',
      '너무 큼',
    ]);
    expect(check(String(10 * LIMIT))).toEqual([413, 'FILE_TOO_LARGE', '너무 큼']);
  });

  it('한도에 딱 맞는 파일(머리글 여유 포함)과 크기를 밝히지 않은 요청은 통과시킨다 (multer가 받으며 확인)', () => {
    expect(check(String(LIMIT + MULTIPART_OVERHEAD_BYTES))).toBeNull();
    expect(check(String(LIMIT))).toBeNull();
    expect(check(undefined)).toBeNull(); // 청크 전송
  });
});

describe('acquireUploadSlot', () => {
  // 각 테스트가 잡은 칸을 모두 돌려줘서 다음 테스트에 숫자가 남지 않게 한다 (모듈 변수라 테스트끼리 공유된다)
  let held: (() => void)[] = [];
  const take = (pool: 'memory' | 'disk', user: string) => {
    const release = acquireUploadSlot(pool, user);
    held.push(release);
    return release;
  };
  const code = (fn: () => unknown) => {
    try {
      fn();
    } catch (e) {
      return ((e as AppException).getResponse() as ErrorBody).code;
    }
    return null;
  };
  afterEach(() => {
    held.forEach((r) => r());
    held = [];
  });

  it('한 사용자는 종류와 관계없이 동시에 2건까지만 올릴 수 있다', () => {
    take('memory', 'u1');
    take('disk', 'u1');
    expect(code(() => take('memory', 'u1'))).toBe('TOO_MANY_REQUESTS');
    expect(code(() => take('disk', 'u1'))).toBe('TOO_MANY_REQUESTS');
    // 다른 사용자는 영향을 받지 않는다
    expect(code(() => take('memory', 'u2'))).toBeNull();
  });

  it('끝난 업로드의 칸을 돌려주면 다시 올릴 수 있고, 두 번 돌려줘도 숫자가 어긋나지 않는다', () => {
    const r1 = take('memory', 'u1');
    take('memory', 'u1');
    r1();
    r1(); // 같은 요청의 정리가 두 번 불려도 한 번만 돌려준다
    expect(code(() => take('memory', 'u1'))).toBeNull();
    expect(code(() => take('memory', 'u1'))).toBe('TOO_MANY_REQUESTS');
  });

  it('큰 납품 업로드가 디스크 칸을 모두 차지해도 일반(메모리) 업로드는 받는다', () => {
    for (let i = 0; i < 4; i++) take('disk', `d${i}`);
    expect(code(() => take('disk', 'other'))).toBe('TOO_MANY_REQUESTS');
    expect(code(() => take('memory', 'other'))).toBeNull();
  });

  it('429에는 다시 시도할 때까지의 초(details[0].retryAfterSeconds)를 담는다 (사용자 한도·서버 전체 한도 모두)', () => {
    const detailsOf = (fn: () => unknown) => {
      try {
        fn();
      } catch (e) {
        return ((e as AppException).getResponse() as ErrorBody).details;
      }
      return null;
    };
    const retry = [{ retryAfterSeconds: UPLOAD_RETRY_AFTER_SECONDS }];
    take('memory', 'u1');
    take('memory', 'u1');
    expect(detailsOf(() => take('memory', 'u1'))).toEqual(retry);
    for (let i = 0; i < 4; i++) take('disk', `d${i}`);
    expect(detailsOf(() => take('disk', 'other'))).toEqual(retry);
  });

  it('종류별 서버 전체 한도(4건)를 넘으면 429', () => {
    for (let i = 0; i < 4; i++) take('memory', `m${i}`);
    expect(code(() => take('memory', 'm9'))).toBe('TOO_MANY_REQUESTS');
  });
});

describe('formatByteSize · fileTooLargeMessage', () => {
  it('바이트 수를 읽기 쉬운 크기로', () => {
    expect(formatByteSize(20 * 1024 * 1024)).toBe('20MB');
    expect(formatByteSize(500 * 1024 * 1024)).toBe('500MB');
    expect(formatByteSize(1.5 * 1024 * 1024)).toBe('1.5MB');
    expect(formatByteSize(2 * 1024 ** 3)).toBe('2GB');
    expect(formatByteSize(64 * 1024)).toBe('64KB');
    expect(formatByteSize(10)).toBe('10B');
  });

  it('413 문구에 한도를 넣는다', () => {
    expect(fileTooLargeMessage(20 * 1024 * 1024)).toBe(
      '파일 크기가 업로드 제한(최대 20MB)을 넘었어요.',
    );
  });
});

describe('watchUploadIdle', () => {
  /** setTimeout을 기록하는 가짜 소켓 + 요청·응답 */
  function fakes(opts: { complete?: boolean } = {}) {
    const socket = Object.assign(new EventEmitter(), {
      timeout: undefined as number | undefined,
      destroyed: false,
      setTimeout(ms: number) {
        this.timeout = ms;
        return this;
      },
      destroy() {
        this.destroyed = true;
      },
    });
    const req = Object.assign(new EventEmitter(), {
      complete: opts.complete ?? false,
      socket,
      method: 'POST',
      originalUrl: '/api/v1/projects/p/files?x=1',
    });
    const sent: { status?: number; body?: unknown; headers: Record<string, string> } = {
      headers: {},
    };
    const emitter = new EventEmitter();
    const res = Object.assign(emitter, {
      headersSent: false,
      setTimeout(ms: number, cb: () => void) {
        emitter.on('timeout', cb);
        socket.setTimeout(ms);
        return this;
      },
      status(code: number) {
        sent.status = code;
        return this;
      },
      setHeader(name: string, value: string) {
        sent.headers[name] = value;
        return this;
      },
      json(body: unknown) {
        sent.body = body;
        this.headersSent = true;
        return this;
      },
    });
    return {
      socket,
      req,
      res,
      sent,
      watch: (ms: number) =>
        watchUploadIdle(req as unknown as Request, res as unknown as Response, ms),
    };
  }

  it('본문이 멈춰 시간이 다 되면 408 REQUEST_TIMEOUT을 Connection: close로 보낸다', () => {
    const f = fakes();
    f.watch(60_000);
    expect(f.socket.timeout).toBe(60_000); // 연결에 "멈춘 시간" 제한을 건다
    f.res.emit('timeout');
    expect(f.sent.status).toBe(408);
    expect(f.sent.headers.Connection).toBe('close');
    expect((f.sent.body as { error: ErrorBody }).error.code).toBe('REQUEST_TIMEOUT');
    expect((f.sent.body as { error: ErrorBody }).error.message).toContain('60초');
    expect(f.socket.timeout).toBe(0); // 감시는 끝나고 원래 값(없음)으로 돌아간다
  });

  it('본문을 다 받으면(end) 감시를 멈춘다: 그 뒤의 처리 시간은 재지 않는다', () => {
    const f = fakes();
    f.watch(60_000);
    f.req.emit('end');
    expect(f.socket.timeout).toBe(0);
    expect(f.res.listenerCount('timeout')).toBe(0);
    f.res.emit('timeout');
    expect(f.sent.status).toBeUndefined();
  });

  it('본문은 다 받았는데 아직 읽히지 않은 상태의 timeout은 끊지 않는다', () => {
    const f = fakes();
    f.watch(60_000);
    f.req.complete = true;
    f.res.emit('timeout');
    expect(f.sent.status).toBeUndefined();
    expect(f.socket.destroyed).toBe(false);
  });

  it('이미 다 받은 요청·설정이 없는 경우는 감시하지 않는다', () => {
    const done = fakes({ complete: true });
    done.watch(60_000);
    expect(done.socket.timeout).toBeUndefined();
    const noConfig = fakes();
    noConfig.watch(NaN);
    expect(noConfig.socket.timeout).toBeUndefined();
  });

  it('멈추는 함수는 여러 번 불러도 되고, 다른 곳에서 건 연결 시간 제한을 되돌린다', () => {
    const f = fakes();
    f.socket.timeout = 120_000;
    const stop = f.watch(5_000);
    expect(f.socket.timeout).toBe(5_000);
    stop();
    stop();
    expect(f.socket.timeout).toBe(120_000);
  });
});

describe('uploadDeadlineMs: 선언한 크기에 맞춘 업로드 마감 (최저 50KB/s + 60초)', () => {
  it('크기가 없으면 60초, 20MB면 약 7분 20초', () => {
    expect(uploadDeadlineMs(0)).toBe(60_000);
    expect(uploadDeadlineMs(20 * 1024 * 1024)).toBe(((20 * 1024) / 50 + 60) * 1000);
  });
});
