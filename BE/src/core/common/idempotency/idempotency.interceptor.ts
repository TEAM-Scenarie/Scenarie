// 비용이 드는 요청의 중복 방지 (Idempotency-Key 헤더). @Idempotent()가 붙은 API에만 걸린다 (idempotent.decorator.ts).
//
// [왜 필요한가]
//   시안 생성(POST /projects/:pid/drafts)·새 버전(POST /drafts/:did/versions)·재시도(POST /draft-versions/:vid/retry)는
//   AI 사용량을 예약하고 만든 장수만큼 청구한다.
//   버튼을 두 번 누르거나, 응답을 받기 전에 연결이 끊겨 프론트(또는 프록시)가 같은 요청을 다시 보내면 같은 일이 두 번 일어난다.
//   서버는 두 요청이 "한 번의 클릭"인지 "두 번의 의도"인지 알 수 없으므로, 프론트가 클릭마다 새 키를 만들어 헤더로 보내게 하고
//   같은 사용자 + 같은 키 + 같은 요청이면 처음 응답을 그대로 돌려준다 (일을 다시 하지 않는다).
//
// [흐름]  키가 없으면 지금처럼 매번 처리한다 (헤더는 선택)
//   1) 키 잡기: (사용자, 키 해시)가 UNIQUE인 행을 IN_PROGRESS로 넣는다. 먼저 넣은 요청만 실제로 처리한다.
//   2) 이미 행이 있으면
//        요청 지문(메서드·경로·본문)이 다름 → 422 IDEMPOTENCY_KEY_MISMATCH (같은 키를 다른 요청에 다시 씀)
//        COMPLETED                         → 저장한 상태 코드·응답을 그대로 (헤더 Idempotent-Replayed: true)
//        IN_PROGRESS                       → 첫 요청이 끝나기를 잠시(WAIT_MS) 기다렸다가 결과를 돌려준다.
//                                             그때까지 끝나지 않으면 409 IDEMPOTENCY_IN_PROGRESS (같은 키로 잠시 뒤 다시)
//   3) 처리 결과
//        성공(2xx) → 행을 COMPLETED로 바꾸고 상태 코드·응답을 저장한다 (24시간 동안 같은 키에 그대로 돌려준다)
//        실패(4xx·5xx 예외) → 행을 지운다. 같은 키로 다시 보내면 처음부터 처리한다
//          (권한·검증 오류, 한도 초과처럼 고친 뒤 다시 시도할 수 있는 실패를 키가 막지 않게.
//           일이 이뤄지지 않았으므로 다시 처리해도 중복이 아니다)
//
// [성공한 응답만 저장하는 이유]
//   실패를 저장해 두면, 일시적인 오류(DB 교착, 503) 뒤에 같은 키로 다시 보낸 요청도 같은 실패를 받는다.
//   그러면 프론트가 새 키를 만들어야 하는데, 그 사이 첫 요청이 실제로는 성공했는지 알 수 없어 중복을 막는다는 목적이 흐려진다.
//   단, 시안 생성의 503 QUEUE_UNAVAILABLE은 묶음·버전이 이미 저장된 채(FAILED) 돌아오는 실패다. 같은 키로 다시 보내면
//   새 묶음이 하나 더 생긴다(예약은 반환됐으므로 청구는 없다). 이때는 오류 안내대로 details의 versionId로 retry를 부른다 (API 문서).
//
// [Nest 안에서의 위치]
//   가드(로그인·rate limit) 뒤, 검증(ValidationPipe) 앞에서 돈다. 그래서 로그인한 사용자(req.user)를 알 수 있고,
//   검증 실패(400)도 예외로 지나가 키를 풀어 준다. 전역 응답 인터셉터(ResponseInterceptor)는 이 인터셉터 바깥에 있어,
//   여기서 저장·반환하는 값은 { data }로 감싸기 전의 값이다. 다시 돌려줄 때도 같은 값을 넘기므로 감싼 모양까지 처음과 같다.
//   상태 코드는 Nest가 이 인터셉터보다 먼저 정해 두므로(라우트의 @HttpCode, POST 기본 201) res.statusCode를 저장하고 그대로 돌려준다.
//
// [오래 남은 IN_PROGRESS]
//   처리 중에 서버가 꺼지면 행이 IN_PROGRESS로 남는다. STALE_MS(10분)가 지나면 버려진 것으로 보고 다음 요청이 이어받는다.
//   생성 요청은 몇 초 안에 끝나므로 아직 처리 중인 요청을 가로챌 일은 없다. 응답을 저장하는 쓰기만 실패한 경우(일은 이미 커밋됨)도
//   같은 키는 그동안 409로 막혀 중복 처리를 피한다 (10분 뒤에는 새 요청으로 처리한다).
//
// [잠금]  키 행은 비즈니스 트랜잭션 밖에서 문장 하나씩(자동 커밋) 쓴다. 그래서 처리 트랜잭션의 잠금 순서(워크스페이스 → 프로젝트 …)에
//   끼어들지 않는다. 같은 키의 두 요청은 UNIQUE 인덱스가 한쪽만 넣게 한다.
import { CallHandler, ExecutionContext, Injectable, Logger, NestInterceptor } from '@nestjs/common';
import { Prisma } from '../../../generated/prisma/client';
import type { Request, Response } from 'express';
import { catchError, from, mergeMap, Observable, of, throwError } from 'rxjs';
import { AppException } from '../../errors';
import { PrismaService } from '../../infra/prisma/prisma.service';
import type { AuthUser } from '../types/auth-user';
import {
  hashIdempotencyKey,
  IDEMPOTENCY_HEADER,
  IDEMPOTENCY_TTL_MS,
  IDEMPOTENT_REPLAYED_HEADER,
  parseIdempotencyKey,
  requestFingerprint,
} from './idempotency-key';

/** 같은 키의 첫 요청이 처리 중일 때 기다리는 최대 시간. 생성 요청(트랜잭션 + 큐 등록)은 보통 1초 안에 끝난다 */
export const WAIT_MS = 5_000;
/** 기다리는 동안 다시 확인하는 간격 */
const POLL_MS = 100;
/** 이보다 오래 IN_PROGRESS로 남은 행은 버려진 것으로 본다 (파일 상단 [오래 남은 IN_PROGRESS]) */
export const STALE_MS = 10 * 60_000;

type Claim =
  | { kind: 'owner'; id: bigint } // 이 요청이 실제로 처리한다
  | { kind: 'replay'; status: number; body: unknown }; // 저장한 응답을 돌려준다

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const isUniqueViolation = (e: unknown) =>
  e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002';

@Injectable()
export class IdempotencyInterceptor implements NestInterceptor {
  private readonly logger = new Logger(IdempotencyInterceptor.name);

  constructor(private readonly prisma: PrismaService) {}

  async intercept(ctx: ExecutionContext, next: CallHandler): Promise<Observable<unknown>> {
    const http = ctx.switchToHttp();
    const req = http.getRequest<Request & { user?: AuthUser }>();
    const res = http.getResponse<Response>();
    const key = parseIdempotencyKey(req.headers[IDEMPOTENCY_HEADER]);
    // 키가 없으면 지금처럼 매번 처리한다. 로그인이 필요한 API에만 붙이므로 사용자는 늘 있다 (없으면 키를 쓰지 않는다)
    if (key === null || !req.user) return next.handle();

    const userId = req.user.id;
    const keyHash = hashIdempotencyKey(key);
    const requestHash = requestFingerprint(req.method, req.originalUrl, req.body);
    const claim = await this.claim(userId, keyHash, requestHash);

    if (claim.kind === 'replay') {
      res.status(claim.status);
      res.setHeader(IDEMPOTENT_REPLAYED_HEADER, 'true');
      // 본문이 없는 응답(204)은 null로 저장했다 → undefined로 돌려야 공통 응답 인터셉터가 본문 없이 보낸다
      return of(claim.body ?? undefined);
    }

    return next.handle().pipe(
      mergeMap(async (result: unknown) => {
        await this.complete(claim.id, res.statusCode, result);
        return result;
      }),
      // 실패(예외)는 키를 풀고 같은 예외를 그대로 던진다 (공통 오류 필터가 평소처럼 응답한다)
      catchError((err: unknown) =>
        from(this.release(claim.id)).pipe(mergeMap(() => throwError(() => err))),
      ),
    );
  }

  /**
   * 키를 잡는다. 먼저 넣은 요청이 처리하고, 나머지는 저장된 응답을 받거나 기다린다 (파일 상단 [흐름])
   * 실패: 422 IDEMPOTENCY_KEY_MISMATCH, 409 IDEMPOTENCY_IN_PROGRESS
   */
  private async claim(userId: bigint, keyHash: string, requestHash: string): Promise<Claim> {
    const deadline = Date.now() + WAIT_MS;
    // 키를 넣어 볼 차례인지. 첫 요청이 처리 중(IN_PROGRESS)인 것을 본 뒤로는 행만 다시 읽는다
    // (기다리는 동안 POLL_MS마다 삭제·INSERT를 되풀이하면 요청 하나가 DB 문장을 수십 개 보낸다)
    let insert = true;
    for (;;) {
      if (insert) {
        const owned = await this.tryInsert(userId, keyHash, requestHash);
        if (owned) return owned;
      }

      const existing = await this.prisma.idempotencyKey.findUnique({
        where: { userId_keyHash: { userId, keyHash } },
      });
      // 넣으려던 사이 첫 요청이 실패해 키를 풀었다 → 다시 넣어 본다 (이번에는 이 요청이 처리한다)
      insert = !existing;
      if (!existing) continue;
      if (existing.requestHash !== requestHash) {
        throw new AppException(
          'IDEMPOTENCY_KEY_MISMATCH',
          '이 Idempotency-Key는 다른 요청에 이미 쓰였어요. 요청마다 새 키를 만들어 보내 주세요.',
        );
      }
      if (existing.status === 'COMPLETED') {
        return {
          kind: 'replay',
          status: existing.responseStatus ?? 200,
          body: existing.responseBody,
        };
      }
      if (Date.now() >= deadline) {
        throw new AppException(
          'IDEMPOTENCY_IN_PROGRESS',
          '같은 요청을 아직 처리하고 있어요. 잠시 뒤 다시 시도해 주세요.',
        );
      }
      await sleep(POLL_MS);
    }
  }

  /** 키 행을 넣어 본다. 넣었으면 이 요청이 처리하고(owner), 이미 있으면 null */
  private async tryInsert(
    userId: bigint,
    keyHash: string,
    requestHash: string,
  ): Promise<Claim | null> {
    const now = new Date();
    // 기한(24시간)이 지난 행과 버려진 IN_PROGRESS 행은 없는 키로 본다. 조건부 삭제라 여러 요청이 함께 와도 한 번만 지워진다
    await this.prisma.idempotencyKey.deleteMany({
      where: {
        userId,
        keyHash,
        OR: [
          { expiresAt: { lte: now } },
          { status: 'IN_PROGRESS', createdAt: { lte: new Date(now.getTime() - STALE_MS) } },
        ],
      },
    });
    try {
      const row = await this.prisma.idempotencyKey.create({
        data: {
          userId,
          keyHash,
          requestHash,
          expiresAt: new Date(now.getTime() + IDEMPOTENCY_TTL_MS),
        },
        select: { id: true },
      });
      return { kind: 'owner', id: row.id };
    } catch (e) {
      if (!isUniqueViolation(e)) throw e;
      return null;
    }
  }

  /**
   * 성공한 응답을 저장한다. 저장에 실패해도(DB 오류) 일은 이미 끝났으므로 응답은 그대로 보낸다.
   * 그 경우 행이 IN_PROGRESS로 남아 같은 키는 STALE_MS 동안 409로 막힌다 (다시 처리해 중복이 생기는 쪽보다 안전하다)
   */
  private async complete(id: bigint, status: number, result: unknown): Promise<void> {
    try {
      // JSON으로 저장할 수 있는 값으로 바꾼다 (Date → ISO 문자열 등, 응답으로 나갈 때와 같은 모양)
      const body =
        result === undefined
          ? Prisma.JsonNull
          : (JSON.parse(JSON.stringify(result)) as Prisma.InputJsonValue);
      await this.prisma.idempotencyKey.update({
        where: { id },
        data: { status: 'COMPLETED', responseStatus: status, responseBody: body },
      });
    } catch (e) {
      this.logger.error(`Idempotency-Key 응답 저장 실패 (id ${id}): ${String(e)}`);
    }
  }

  /** 실패한 요청의 키를 푼다 (같은 키로 다시 시도할 수 있게). 지우지 못해도 STALE_MS 뒤에는 이어받을 수 있다 */
  private async release(id: bigint): Promise<void> {
    try {
      await this.prisma.idempotencyKey.deleteMany({ where: { id, status: 'IN_PROGRESS' } });
    } catch (e) {
      this.logger.error(`Idempotency-Key 해제 실패 (id ${id}): ${String(e)}`);
    }
  }
}
