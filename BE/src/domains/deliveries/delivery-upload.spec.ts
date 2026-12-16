// 납품 업로드 인터셉터(delivery-upload.ts)의 임시 파일 정리 단위 테스트
import { CallHandler, ExecutionContext } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { rm } from 'node:fs/promises';
import { lastValueFrom, of } from 'rxjs';
import { DeliveryFileInterceptor, removeTempFile } from './delivery-upload';

// 임시 파일 삭제가 실패하는 상황(Windows에서 다른 프로그램이 파일을 잡고 있음 등)을 만들기 위해 rm만 바꾼다
jest.mock('node:fs/promises', () => ({
  ...jest.requireActual<typeof import('node:fs/promises')>('node:fs/promises'),
  rm: jest.fn(),
}));
const rmMock = rm as jest.MockedFunction<typeof rm>;

const busy = () => Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });

describe('removeTempFile', () => {
  beforeEach(() => rmMock.mockReset());

  it('지우지 못해도 오류를 던지지 않고 경고 로그만 남긴다', async () => {
    rmMock.mockRejectedValueOnce(busy());
    const logger = { warn: jest.fn() };
    await expect(removeTempFile('/tmp/x', logger)).resolves.toBeUndefined();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('EBUSY'));
  });

  it('지우면 로그를 남기지 않는다', async () => {
    rmMock.mockResolvedValueOnce(undefined);
    const logger = { warn: jest.fn() };
    await removeTempFile('/tmp/x', logger);
    expect(rmMock).toHaveBeenCalledWith('/tmp/x', { force: true });
    expect(logger.warn).not.toHaveBeenCalled();
  });
});

describe('DeliveryFileInterceptor', () => {
  beforeEach(() => rmMock.mockReset());

  it('응답이 끝난 뒤 임시 파일 삭제가 실패해도 처리되지 않은 Promise 실패로 남지 않는다', async () => {
    rmMock.mockRejectedValueOnce(busy());
    const interceptor = new DeliveryFileInterceptor(
      new ConfigService({ DELIVERY_FILE_MAX_BYTES: 1024 }),
    );
    const warn = jest.spyOn(interceptor['logger'], 'warn').mockImplementation(() => undefined);
    // multer 대신 "임시 파일을 받았다"고만 표시한다
    Object.assign(interceptor, {
      receive: (req: { file?: { path: string } }, _res: unknown, cb: () => void) => {
        req.file = { path: '/tmp/scenarie-uploads/abc' };
        cb();
      },
    });
    const req = {};
    const ctx = {
      switchToHttp: () => ({ getRequest: () => req, getResponse: () => ({}) }),
    } as unknown as ExecutionContext;
    const next: CallHandler = { handle: () => of('ok') };

    const unhandled = jest.fn();
    process.on('unhandledRejection', unhandled);
    try {
      await expect(lastValueFrom(await interceptor.intercept(ctx, next))).resolves.toBe('ok');
      // finalize에서 시작한 삭제가 끝나고, 처리되지 않은 실패가 보고될 시간을 준다
      await new Promise((r) => setTimeout(r, 20));
    } finally {
      process.off('unhandledRejection', unhandled);
    }
    expect(rmMock).toHaveBeenCalledWith('/tmp/scenarie-uploads/abc', { force: true });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('EBUSY'));
    expect(unhandled).not.toHaveBeenCalled();
  });
});
