// 납품 파일 업로드 앞단: 권한 확인 가드와 "임시 파일로 받는" 업로드 인터셉터. (3차)
//
// [일반 업로드(api/files/)와 다른 점]
//   일반 업로드는 최대 20MB라 메모리로 받는다. 납품에는 영상이 있어 수백 MB까지 받아야 하는데,
//   메모리로 받으면 동시에 몇 건만 와도 서버 메모리가 부족해진다.
//   그래서 multer의 디스크 저장소로 OS 임시 폴더에 받고, 서비스가 저장소로 복사한 뒤 임시 파일을 지운다.
//
// [왜 FileInterceptor 대신 직접 만드나?]
//   Nest의 FileInterceptor('file', 옵션)는 옵션을 데코레이터에 고정값으로 넣어야 해서
//   .env의 DELIVERY_FILE_MAX_BYTES를 읽을 수 없다. 여기서는 ConfigService로 한도를 읽어 multer를 만든다.
//
// 사용: @UseGuards(DeliveryUploadGuard) @UseInterceptors(DiskUploadLimitInterceptor, DeliveryFileInterceptor)
//   가드(본문 읽기 전 권한·상태 확인) → 동시 처리 수 제한 → 여기서 본문을 임시 파일로 받음 → 컨트롤러
import {
  CallHandler,
  CanActivate,
  ExecutionContext,
  Injectable,
  Logger,
  NestInterceptor,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Request, RequestHandler, Response } from 'express';
import multer, { MulterError } from 'multer';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { finalize, Observable } from 'rxjs';
import { AuthRequest } from '../../core/common/types/auth-user';
import { Env } from '../../core/config/env.validation';
import { AppException } from '../../core/errors';
import { assertPreparing, DeliveryService } from './delivery.service';
import { assertDeclaredSize, formatByteSize } from '../files/upload.guards';
import { hashingDiskStorage } from './hashing-disk-storage';

/**
 * 납품 파일이 한도를 넘을 때의 문구. 본문을 읽기 전(가드)과 받는 도중(multer, toAppException) 모두 같은 문구를 쓴다.
 * 한도(DELIVERY_FILE_MAX_BYTES)를 같이 알려 줘야 영상을 얼마나 줄여야 하는지 안다
 */
export function deliveryTooLargeMessage(maxBytes: number): string {
  return `납품 파일 크기 한도(최대 ${formatByteSize(maxBytes)})를 넘었어요.`;
}

// OS 임시 폴더 아래 전용 폴더. multer가 없으면 만든다
const TEMP_DIR = join(tmpdir(), 'scenarie-uploads');

/**
 * URL의 :did 회차에 파일을 올릴 수 있는지(MANAGER·담당자 + 아직 납품 전) 본문을 읽기 전에 확인한다.
 * 큰 파일을 다 받은 뒤에 거절하면 그만큼의 전송·디스크가 낭비된다.
 * 마지막으로 Content-Length가 납품 파일 한도(DELIVERY_FILE_MAX_BYTES)를 넘는다고 밝힌 요청을 413으로 거절한다
 * (files/upload.guards.ts assertDeclaredSize). 권한·상태 확인 뒤에 보는 이유는 일반 업로드 가드와 같다 (404·403이 먼저)
 */
@Injectable()
export class DeliveryUploadGuard implements CanActivate {
  constructor(
    private readonly deliveries: DeliveryService,
    private readonly config: ConfigService<Env, true>,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest<AuthRequest>();
    const { delivery } = await this.deliveries.requireDelivery(
      req.user.id,
      String(req.params.did),
      'EDIT',
      { write: true }, // 보관된 프로젝트면 본문을 받기 전에 409 PROJECT_ARCHIVED
    );
    // 서비스(addFile)와 같은 함수로 확인해 본문 수신 전·후의 오류 코드·문구를 맞춘다
    assertPreparing(delivery.status);
    const maxBytes = this.config.get('DELIVERY_FILE_MAX_BYTES', { infer: true });
    assertDeclaredSize(req, maxBytes, deliveryTooLargeMessage(maxBytes));
    return true;
  }
}

/** multipart의 "file" 필드를 임시 파일로 받아 req.file에 넣고, 요청이 끝나면 임시 파일을 지운다 */
@Injectable()
export class DeliveryFileInterceptor implements NestInterceptor {
  private readonly logger = new Logger(DeliveryFileInterceptor.name);
  private readonly receive: RequestHandler;
  private readonly tooLargeMessage: string;

  constructor(config: ConfigService<Env, true>) {
    const maxBytes = config.get('DELIVERY_FILE_MAX_BYTES', { infer: true });
    this.tooLargeMessage = deliveryTooLargeMessage(maxBytes);
    this.receive = multer({
      // 받으면서 SHA-256·CRC-32를 같이 계산한다 → 저장할 때 해시를 위해 다시 읽지 않는다 (hashing-disk-storage.ts, #18)
      storage: hashingDiskStorage(TEMP_DIR),
      // 일반 업로드와 같은 이유로 필드·파트 수를 작게 제한한다 (domains/api.module.ts)
      limits: {
        fileSize: maxBytes,
        files: 1,
        fields: 5,
        parts: 6,
        fieldSize: 1024,
        fieldNameSize: 100,
      },
    }).single('file');
  }

  async intercept(ctx: ExecutionContext, next: CallHandler): Promise<Observable<unknown>> {
    const http = ctx.switchToHttp();
    const req = http.getRequest<Request>();
    // multer는 Express 미들웨어 형식(req, res, next)이라 Promise로 감싸서 기다린다
    await new Promise<void>((resolve, reject) =>
      this.receive(req, http.getResponse<Response>(), (err: unknown) =>
        err ? reject(toAppException(err, this.tooLargeMessage)) : resolve(),
      ),
    );
    const tempPath = req.file?.path;
    // 성공·실패 어느 쪽이든 응답이 끝나면 임시 파일을 지운다 (저장소에는 이미 복사됨)
    return next.handle().pipe(
      finalize(() => {
        if (tempPath) void removeTempFile(tempPath, this.logger);
      }),
    );
  }
}

/**
 * 임시 파일 지우기. 실패해도 오류를 던지지 않고 경고 로그만 남긴다.
 *
 * [왜 실패를 여기서 받아 두나?]
 *   이 함수는 응답이 끝난 뒤(finalize)에 기다리는 쪽 없이 불린다. rm의 force는 "파일이 이미 없음"(ENOENT)만 무시하고,
 *   그 밖의 실패(Windows에서 백신·색인 프로그램이 방금 쓴 큰 파일을 잡고 있을 때의 EPERM·EBUSY, 임시 폴더 디스크 오류 등)는
 *   Promise를 실패로 끝낸다. 받는 쪽이 없는 실패는 Node 기본 설정(--unhandled-rejections=throw)에서 처리되지 않은 예외가 되어
 *   서버 프로세스 전체(API와 같은 프로세스의 큐 워커까지)를 내린다. 임시 파일 하나를 못 지운 것은 요청 결과와 관계없고,
 *   남은 파일은 OS 임시 폴더 정리에 맡기면 되므로 로그만 남긴다.
 */
export async function removeTempFile(path: string, logger: Pick<Logger, 'warn'>): Promise<void> {
  try {
    await rm(path, { force: true });
  } catch (e) {
    logger.warn(`납품 업로드 임시 파일을 지우지 못했습니다 (${path}): ${String(e)}`);
  }
}

/** multer 오류 → 공통 오류 형식. 받다가 끊긴 임시 파일은 multer가 스스로 지운다 */
function toAppException(err: unknown, tooLargeMessage: string): AppException {
  if (err instanceof MulterError) {
    if (err.code === 'LIMIT_FILE_SIZE') {
      return new AppException('FILE_TOO_LARGE', tooLargeMessage);
    }
    return new AppException('VALIDATION_FAILED', `올린 파일 형식이 맞지 않아요. (${err.code})`);
  }
  return new AppException('VALIDATION_FAILED', '파일을 올리지 못했어요.');
}
