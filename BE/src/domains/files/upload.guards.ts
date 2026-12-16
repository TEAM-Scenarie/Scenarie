// 파일 업로드 API 앞단의 권한 확인과 동시 처리 제한.
//
// [왜 필요한가?]
//   업로드는 multer(FileInterceptor)가 요청 본문을 메모리에 다 받은 뒤에야 컨트롤러·서비스가 실행된다.
//   권한 확인을 서비스에서만 하면 참여자가 아닌 요청의 본문도 끝까지 받게 되므로, 본문을 읽기 전에 확인한다.
//
// [Nest 실행 순서]  가드 → 인터셉터(바깥부터) → 파이프 → 컨트롤러
//   1) ProjectUploadGuard        : 본문을 읽기 전에 프로젝트 참여자인지, 보관 중이 아닌지 확인
//                                  (아니면 404·409 PROJECT_ARCHIVED, 본문은 읽지 않음)
//                                  이어서 Content-Length가 한도를 넘는다고 미리 밝힌 요청도 413 (assertDeclaredSize)
//   2) UploadLimitInterceptor    : 동시에 처리 중인 업로드 수를 서버 전체·사용자별로 제한 (넘으면 429)
//                                  본문이 UPLOAD_IDLE_TIMEOUT_SEC 동안 멈추면 408로 끊고 칸을 돌려준다 (watchUploadIdle)
//   3) FileInterceptor('file')   : 여기서부터 본문을 메모리에 받는다
//   사용: @UseGuards(ProjectUploadGuard) @UseInterceptors(UploadLimitInterceptor, FileInterceptor('file'))
import {
  CallHandler,
  CanActivate,
  ExecutionContext,
  Injectable,
  Logger,
  NestInterceptor,
  PayloadTooLargeException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Request, Response } from 'express';
import { catchError, finalize, Observable, throwError } from 'rxjs';
import { AuthRequest } from '../../core/common/types/auth-user';
import { Env } from '../../core/config/env.validation';
import { AppException, ErrorBody } from '../../core/errors';
import { AccessService } from '../workspaces/access.service';

/**
 * multipart 본문에서 파일 내용 말고 더 붙는 부분(경계 문자열, 파트마다의 머리글, 파일 이름, kind 같은 텍스트 필드)의 여유.
 * 업로드 폼의 파트·필드 수와 크기는 multer 설정으로 작게 묶여 있다 (파트 6개, 텍스트 필드 값 1KB, 필드 이름 100바이트:
 * domains/api.module.ts, delivery-upload.ts). 그래서 정상적인 업로드의 머리글·필드는 몇 KB를 넘지 않는다.
 * 파일 이름이 긴 경우까지 넉넉히 두어 64KB로 잡는다 (파일 한도가 수십 MB 이상이라 이 정도 여유는 판단에 영향이 없다).
 */
export const MULTIPART_OVERHEAD_BYTES = 64 * 1024;

/**
 * 바이트 수를 사람이 읽는 크기로. 1024 단위, 소수 첫째 자리까지 (끝의 .0은 뺀다).
 * 예) 20971520 → "20MB", 524288000 → "500MB", 1572864 → "1.5MB", 2147483648 → "2GB"
 */
export function formatByteSize(bytes: number): string {
  const units: Array<[string, number]> = [
    ['GB', 1024 ** 3],
    ['MB', 1024 ** 2],
    ['KB', 1024],
  ];
  for (const [unit, size] of units) {
    if (bytes >= size) return `${Number((bytes / size).toFixed(1))}${unit}`;
  }
  return `${bytes}B`;
}

/**
 * 일반 파일이 한도를 넘었을 때의 문구. 한도를 같이 알려 줘야 사용자가 얼마나 줄여야 하는지 안다.
 * 본문을 읽기 전(가드의 Content-Length 확인)과 받는 도중(multer 한도, UploadLimitInterceptor)에 같은 문구를 쓴다
 */
export function fileTooLargeMessage(maxBytes: number): string {
  return `파일 크기가 업로드 제한(최대 ${formatByteSize(maxBytes)})을 넘었어요.`;
}

/**
 * 요청의 Content-Length가 "파일 한도 + multipart 여유"를 넘으면 본문을 읽기 전에 413 FILE_TOO_LARGE.
 *
 * [왜 따로 확인하나?]
 *   multer의 크기 제한(limits.fileSize)은 파일 내용을 받는 도중에 한도에 닿아야 끊는다. 그래서 한도보다 훨씬 큰 파일을
 *   올리면 한도만큼은 다 받은 뒤에야(큰 납품 파일이면 수백 MB, 몇 분) 413이 나가고, 그동안 업로드 칸(동시 처리 수)과
 *   메모리·임시 디스크를 차지한다. 본문 크기를 Content-Length로 미리 밝힌 요청은 그 값만 보고 바로 거절할 수 있다.
 *
 * [Content-Length를 넘기지 않으면]
 *   청크 전송(Transfer-Encoding: chunked)처럼 크기를 밝히지 않은 요청은 여기서 알 수 없어 그대로 통과하고, 지금처럼 multer가
 *   받는 도중에 한도에서 끊는다. Content-Length는 본문 전체(파일 + multipart 머리글·필드) 크기라 파일 한도에 여유를 더해 비교한다.
 *   값 형식이 틀린 Content-Length는 Node HTTP 서버가 요청을 받을 때 이미 400으로 거절하므로 여기까지 오지 않는다.
 */
export function assertDeclaredSize(
  req: { headers: Record<string, string | string[] | undefined> },
  maxFileBytes: number,
  message: string,
): void {
  const raw = req.headers['content-length'];
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) return;
  if (Number(raw) > maxFileBytes + MULTIPART_OVERHEAD_BYTES) {
    throw new AppException('FILE_TOO_LARGE', message);
  }
}

/**
 * URL의 :pid 프로젝트에 참여자(VIEW) 권한이 있고 보관 중이 아닌지 본문을 읽기 전에 확인한다.
 * 이어서 Content-Length가 파일 한도(FILE_MAX_BYTES)를 넘는다고 밝힌 요청도 본문을 읽기 전에 413으로 거절한다 (assertDeclaredSize).
 * 권한 확인을 먼저 한다: 참여자가 아닌 사람에게는 크기와 관계없이 404여야 프로젝트가 있다는 사실이 드러나지 않는다.
 * 전역 JwtAuthGuard가 먼저 실행되므로 req.user는 이미 채워져 있다.
 * (서비스의 upload()도 다시 확인하지만, 그건 본문을 다 받은 뒤라 메모리 보호가 되지 않는다)
 */
@Injectable()
export class ProjectUploadGuard implements CanActivate {
  constructor(
    private readonly access: AccessService,
    private readonly config: ConfigService<Env, true>,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest<AuthRequest>();
    await this.access.requireProject(req.user.id, String(req.params.pid), 'VIEW', { write: true });
    // 문구는 multer가 받는 도중 한도에 닿았을 때(UploadLimitInterceptor가 바꾸는 413 문구)와 같게 둔다
    const maxBytes = this.config.get('FILE_MAX_BYTES', { infer: true });
    assertDeclaredSize(req, maxBytes, fileTooLargeMessage(maxBytes));
    return true;
  }
}

// [업로드 동시 처리 수]  서버 한 대 기준. 리버스 프록시의 요청 본문 크기 제한(client_max_body_size 등)과 함께 쓴다.
//   메모리 업로드(일반 파일, 최대 FILE_MAX_BYTES 20MB)와 디스크 업로드(납품 파일, 임시 파일로 받음, 최대 수백 MB)는
//   따로 센다. 한 칸은 본문을 다 받고 저장소에 넣을 때까지(수백 MB 영상이면 몇 분) 차 있으므로, 한 숫자를 같이 쓰면
//   큰 납품 영상 몇 건이 올라가는 동안 1MB짜리 제품 사진 업로드까지 모두 429가 된다.
//     메모리 업로드 : 최악의 메모리 사용량 ≈ MAX_MEMORY_UPLOADS × 20MB
//     디스크 업로드 : 최악의 임시 디스크 사용량 ≈ MAX_DISK_UPLOADS × DELIVERY_FILE_MAX_BYTES
//   한 사용자가 동시에 진행할 수 있는 업로드는 두 종류를 합쳐 MAX_UPLOADS_PER_USER건이다.
//   한 사람(광고주 포함 프로젝트 참여자)이 느린 업로드 여러 건으로 서버 전체의 칸을 다 차지해 다른 워크스페이스의
//   업로드까지 막는 일이 없게 한다. 프론트는 여러 파일을 올릴 때 한 번에 2건씩 차례로 보낸다.
//   (본문을 아주 느리게 보내는 연결은 리버스 프록시가 본문을 다 받은 뒤 넘기게(nginx proxy_request_buffering on, 기본값)
//    하거나 본문 수신 시간 제한(client_body_timeout)을 두어 막는다. README의 배포 안내 참고)
//   프록시 없이 받거나 프록시가 본문을 그대로 흘려보내도, 본문이 멈춘 업로드는 앱이 직접 끊는다 (아래 watchUploadIdle).
const MAX_MEMORY_UPLOADS = 4;
const MAX_DISK_UPLOADS = 4;
const MAX_UPLOADS_PER_USER = 2;

/**
 * 업로드 칸이 없어 429를 줄 때 "이만큼 기다렸다 다시 보내라"고 알리는 시간(초). details[0].retryAfterSeconds와 Retry-After 헤더.
 * 칸은 앞선 업로드가 끝나는 대로 비지만 언제 끝날지는 알 수 없다. 프론트가 바로 다시 보내 같은 429를 반복하지 않으면서도
 * 사용자가 오래 기다리지 않게 짧게 둔다 (사진 몇 MB는 보통 몇 초 안에 끝난다)
 */
export const UPLOAD_RETRY_AFTER_SECONDS = 5;

/** 업로드 종류별 진행 중인 수 + 사용자별 진행 중인 수. 인스턴스가 여러 개 생겨도 같은 숫자를 쓰도록 모듈 변수로 둔다 */
const activeByPool = { memory: 0, disk: 0 };
const activeByUser = new Map<string, number>();

type UploadPool = keyof typeof activeByPool;

/**
 * 지금 진행 중인 업로드 수 (읽기 전용). 칸을 잡고 돌려주는 일은 아래 인터셉터만 한다.
 * 운영 상태를 볼 때나, 테스트가 "멈춘 업로드들이 실제로 칸을 다 잡았는지"를 시간에 기대지 않고 확인할 때 쓴다
 * (요청이 권한 확인을 마치고 칸을 잡기까지 걸리는 시간은 부하에 따라 달라서, 잠깐 기다리는 방식은 결과가 흔들린다).
 */
export function activeUploadCount(pool: UploadPool): number {
  return activeByPool[pool];
}
const POOL_LIMIT: Record<UploadPool, number> = {
  memory: MAX_MEMORY_UPLOADS,
  disk: MAX_DISK_UPLOADS,
};

/**
 * 업로드 한 건의 칸을 잡는다. 서버 전체(종류별) 또는 이 사용자의 한도를 넘으면 429.
 * 성공하면 칸을 돌려주는 함수를 준다 (요청이 어떻게 끝나든 정확히 한 번 불러야 한다).
 */
export function acquireUploadSlot(pool: UploadPool, userKey: string): () => void {
  // 다른 429(로그인 실패 제한 등)와 같이 기다릴 시간을 details로 준다. Retry-After 헤더는 전역 예외 필터가 이 값으로 단다
  const retry = [{ retryAfterSeconds: UPLOAD_RETRY_AFTER_SECONDS }];
  if (activeByPool[pool] >= POOL_LIMIT[pool]) {
    throw new AppException(
      'TOO_MANY_REQUESTS',
      '지금 올리는 사람이 많아요. 잠시 뒤 다시 해 주세요.',
      retry,
    );
  }
  const mine = activeByUser.get(userKey) ?? 0;
  if (mine >= MAX_UPLOADS_PER_USER) {
    throw new AppException(
      'TOO_MANY_REQUESTS',
      `한 번에 ${MAX_UPLOADS_PER_USER}개까지 올릴 수 있어요. 앞선 올리기가 끝난 뒤 다시 해 주세요.`,
      retry,
    );
  }
  activeByPool[pool]++;
  activeByUser.set(userKey, mine + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    activeByPool[pool]--;
    const left = (activeByUser.get(userKey) ?? 1) - 1;
    // 0이 된 사용자는 지운다 (업로드한 적 있는 사용자 수만큼 Map이 계속 커지지 않게)
    if (left <= 0) activeByUser.delete(userKey);
    else activeByUser.set(userKey, left);
  };
}

const idleLogger = new Logger('UploadIdleTimeout');

/**
 * 업로드 본문이 idleMs 동안 한 바이트도 오지 않으면 408 REQUEST_TIMEOUT으로 응답하고 연결을 닫는다. 감시를 멈추는 함수를 돌려준다.
 *
 * [왜 필요한가]
 *   본문 일부만 보내고 멈춘 채 연결만 열어 둔 업로드는 multer가 나머지 본문을 끝없이 기다려 요청이 끝나지 않는다.
 *   그동안 업로드 칸(사용자당 2건, 서버 전체 종류별 4건)이 차 있어서, 멈춘 업로드 2건이면 그 사용자의, 4건이면 서버 전체의
 *   업로드가 429로 막힌다. 전체 요청 시간 제한(HTTP_REQUEST_TIMEOUT_SEC, 기본 1시간)은 큰 납품 파일 때문에 길어서 이 경우를 풀지 못한다.
 *
 * [어떻게 재나]
 *   연결(소켓)에 "아무것도 오가지 않은 시간" 제한을 건다 (Node socket.setTimeout). 바이트가 들어올 때마다 처음부터 다시 세므로
 *   느려도 조금씩 계속 올라오는 업로드(예: 8KB/s로 3MB, 약 6분)는 끊지 않고, 완전히 멈춘 업로드만 끊는다.
 *   본문을 다 받으면(req 'end') 감시를 멈춘다. 그 뒤의 저장소 복사·썸네일 만들기는 연결이 조용해도 정상이다.
 *   시간이 다 되면 Node가 응답(res)에 timeout 이벤트를 보낸다. 이 이벤트를 받는 쪽이 있으면 Node가 연결을 바로 끊지 않아
 *   408 응답을 보낼 수 있다 (받는 쪽이 없으면 Node는 응답 없이 연결을 끊는다).
 *
 * [끊는 순서]
 *   1) 408 응답을 Connection: close로 보낸다. 응답이 나가면 Node가 연결을 닫고, 닫힌 뒤 요청 스트림도 직접 닫는다
 *   2) 연결이 닫히면 multer가 본문 읽기를 오류("Request aborted")로 끝내고, 인터셉터의 finalize가 업로드 칸을 돌려준다
 *      (그 오류는 응답을 이미 보낸 뒤라 전역 예외 필터가 오류 로그 없이 넘긴다, core/errors/all-exceptions.filter.ts)
 *   3) 받는 쪽이 응답도 읽지 않아 연결이 닫히지 않으면 잠시 뒤 강제로 닫는다
 *
 * [알고 쓰는 한계]
 *   본문을 받는 쪽(multer → 임시 파일)이 디스크 쓰기를 기다리느라 소켓 읽기를 멈추면 그동안은 바이트가 들어오지 않은 것으로 센다.
 *   디스크 쓰기가 idleMs(기본 60초)만큼 멈추는 일은 디스크 장애 수준이라 따로 구분하지 않는다.
 */
export function watchUploadIdle(req: Request, res: Response, idleMs: number): () => void {
  // 설정 값이 없거나(설정 검증을 거치지 않은 테스트용 설정) 본문을 이미 다 받았으면 감시할 것이 없다
  if (!(idleMs > 0) || req.complete) return () => undefined;
  const socket = req.socket;
  // 다른 곳에서 건 연결 시간 제한이 있으면 감시가 끝난 뒤 그대로 되돌린다 (Node 기본은 0 = 없음)
  const previous = typeof socket.timeout === 'number' ? socket.timeout : 0;
  let stopped = false;

  const stop = () => {
    if (stopped) return;
    stopped = true;
    res.removeListener('timeout', onTimeout);
    req.removeListener('end', stop);
    if (!socket.destroyed) socket.setTimeout(previous);
  };

  const onTimeout = () => {
    // 본문은 이미 다 받았는데 아직 읽히지 않은 경우(멈춘 것이 아님)는 끊지 않는다
    const complete = req.complete;
    stop();
    if (!complete) abortIdleUpload(req, res, idleMs);
  };

  res.setTimeout(idleMs, onTimeout);
  req.once('end', stop);
  return stop;
}

/** 멈춘(또는 너무 느린) 업로드에 408을 보내고 연결을 닫는다 (위 [끊는 순서]) */
function abortIdleUpload(req: Request, res: Response, idleMs: number, slow = false): void {
  const socket = req.socket;
  const seconds = Math.round(idleMs / 1000);
  // 경로만 남긴다 (쿼리스트링은 로그에 남기지 않는다)
  idleLogger.warn(
    `업로드 본문이 ${slow ? `${seconds}초 안에 다 오지 않아` : `${seconds}초 동안 오지 않아`} 끊었습니다: ${req.method} ${req.originalUrl.split('?')[0]}`,
  );
  if (res.headersSent) {
    socket.destroy();
    return;
  }
  res.status(408).setHeader('Connection', 'close');
  res.json({
    error: {
      code: 'REQUEST_TIMEOUT',
      message: slow
        ? '업로드가 너무 느려 중단했어요. 네트워크 연결을 확인한 뒤 다시 올려 주세요.'
        : `업로드가 ${seconds}초 동안 진행되지 않아 중단했어요. 네트워크 연결을 확인한 뒤 다시 올려 주세요.`,
      details: [],
    } satisfies ErrorBody,
  });
  const force = setTimeout(() => socket.destroy(), 5000);
  force.unref(); // 이 타이머 때문에 서버 종료가 늦어지지 않게
  socket.once('close', () => {
    clearTimeout(force);
    // 응답을 마친 요청은 Node가 연결에서 떼어 내므로, 연결이 닫혀도 요청 스트림에는 끊김(aborted·close)이 전해지지 않는다.
    // 그대로 두면 multer가 오지 않을 나머지 본문을 계속 기다려 업로드 칸이 풀리지 않는다.
    // 응답이 다 나간 뒤(연결이 닫힌 뒤) 요청 스트림을 직접 닫아 multer가 "Request aborted"로 끝나게 한다
    if (!req.destroyed) req.destroy();
  });
}

/**
 * 업로드 본문을 다 받아야 하는 마감 시간 = 선언한 크기 ÷ 최저 속도(50KB/s) + 60초.
 * 멈춘 시간 감시(watchUploadIdle)는 1바이트만 와도 처음부터 다시 세서, 50초마다 1바이트씩 보내는 연결은 끊지 못한다.
 * 그런 연결 몇 개로 서버 전체의 업로드 칸(종류별 4건)을 한 시간 내내 잡아 두지 못하게 크기에 맞춘 절대 마감을 둔다.
 * 50KB/s는 느린 모바일 망보다도 한참 느린 값이라 정상 업로드는 걸리지 않는다 (20MB 사진 ≈ 7분)
 */
const MIN_UPLOAD_BYTES_PER_SEC = 50 * 1024;
export function uploadDeadlineMs(declaredBytes: number): number {
  return (Math.max(0, declaredBytes) / MIN_UPLOAD_BYTES_PER_SEC + 60) * 1000;
}

/** 본문을 읽기 전에 칸을 잡고, 요청이 끝나면 돌려주는 인터셉터의 공통 부분. 본문이 멈추거나 너무 느린 업로드도 끊는다 */
@Injectable()
abstract class UploadSlotInterceptor implements NestInterceptor {
  protected abstract readonly pool: UploadPool;

  constructor(protected readonly config: ConfigService<Env, true>) {}

  /** 본문을 받는 단계(multer)의 오류를 응답 오류로 바꿀 곳. 기본은 그대로 */
  protected mapError(e: unknown): unknown {
    return e;
  }

  intercept(ctx: ExecutionContext, next: CallHandler): Observable<unknown> {
    const http = ctx.switchToHttp();
    // 전역 JwtAuthGuard가 먼저 실행되므로 req.user는 이미 채워져 있다
    const req = http.getRequest<AuthRequest>();
    const release = acquireUploadSlot(this.pool, String(req.user.id));
    // 가드가 권한을 확인하는 사이(DB 조회) 클라이언트가 이미 연결을 끊었으면 본문을 받으러 가지 않는다.
    // 끊긴 요청은 연결 종료 이벤트가 이미 지나가서, 이대로 multer에 넘기면 끝나지 않는 본문을 기다리며 칸을 계속 차지한다
    // (멈춘 시간 감시도 닫힌 연결에서는 울리지 않는다). 칸을 바로 돌려주고 연결 끊김 오류로 끝낸다 (전역 예외 필터가 debug 한 줄로 남김)
    if (req.destroyed || req.socket.destroyed) {
      release();
      throw new Error('Request aborted');
    }
    const stopWatching = watchUploadIdle(
      req,
      http.getResponse<Response>(),
      this.config.get('UPLOAD_IDLE_TIMEOUT_SEC', { infer: true }) * 1000,
    );
    // 크기를 밝히지 않은 본문(chunked)은 그 종류의 최대 크기로 마감을 정한다 (아주 느린 전송이 칸을 계속 쥐지 못하게)
    const maxKey = this.pool === 'disk' ? 'DELIVERY_FILE_MAX_BYTES' : 'FILE_MAX_BYTES';
    const declared =
      Number(req.headers['content-length']) ||
      Number(this.config.get(maxKey, { infer: true })) ||
      500 * 1024 * 1024;
    const deadlineMs = uploadDeadlineMs(declared);
    const deadline = setTimeout(() => {
      if (!req.complete) abortIdleUpload(req, http.getResponse<Response>(), deadlineMs, true);
    }, deadlineMs);
    deadline.unref(); // 이 타이머 때문에 서버 종료가 늦어지지 않게
    return next.handle().pipe(
      catchError((e: unknown) => throwError(() => this.mapError(e))),
      // finalize: 성공·실패·중단 어떤 경우든 끝나면 한 번 실행된다 → 숫자가 새지 않는다
      finalize(() => {
        clearTimeout(deadline);
        stopWatching();
        release();
      }),
    );
  }
}

/** 일반 파일 업로드(메모리로 받음)의 동시 처리 수 제한. 넘으면 바로 429를 돌려주고 본문은 읽지 않는다 */
@Injectable()
export class UploadLimitInterceptor extends UploadSlotInterceptor {
  protected readonly pool = 'memory';

  /**
   * multer가 받는 도중 FILE_MAX_BYTES에 닿으면 Nest의 FileInterceptor가 PayloadTooLargeException("File too large")을 던진다.
   * 전역 예외 필터는 한도를 모르므로 여기서 한도가 든 문구(가드의 Content-Length 거절과 같은 문구)로 바꾼다
   */
  protected override mapError(e: unknown): unknown {
    if (e instanceof PayloadTooLargeException) {
      return new AppException(
        'FILE_TOO_LARGE',
        fileTooLargeMessage(this.config.get('FILE_MAX_BYTES', { infer: true })),
      );
    }
    return e;
  }
}

/** 납품 파일 업로드(임시 파일로 받음, domains/deliveries/delivery-upload.ts)의 동시 처리 수 제한 */
@Injectable()
export class DiskUploadLimitInterceptor extends UploadSlotInterceptor {
  protected readonly pool = 'disk';
}
