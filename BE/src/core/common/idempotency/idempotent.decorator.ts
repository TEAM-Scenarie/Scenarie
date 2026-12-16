// 중복 요청 방지(Idempotency-Key 헤더)를 받는 API 표시. 처리는 idempotency.interceptor.ts.
//
// [어디에 붙이나]  같은 요청이 두 번 처리되면 비용이 두 번 드는 생성 API (API 문서 공통 "중복 요청 방지")
//   POST /projects/:pid/drafts, POST /drafts/:did/versions, POST /draft-versions/:vid/retry
//   로그인이 필요한 API에만 붙인다: 키는 사용자마다 따로 센다(req.user).
//
// Swagger 문서에 선택 헤더(Idempotency-Key)도 함께 적는다. 문서와 실제 동작이 어긋나지 않게 하나로 묶었다.
//
// [사용 예]
//   @Idempotent()
//   @Post('projects/:pid/drafts')
//   request() { ... }
import { applyDecorators, UseInterceptors } from '@nestjs/common';
import { ApiHeader } from '@nestjs/swagger';
import { IDEMPOTENCY_KEY_MAX } from './idempotency-key';
import { IdempotencyInterceptor } from './idempotency.interceptor';

export const Idempotent = () =>
  applyDecorators(
    UseInterceptors(IdempotencyInterceptor),
    ApiHeader({
      name: 'Idempotency-Key',
      required: false,
      description:
        `중복 요청 방지 키 (선택, 공백 없는 ASCII 1~${IDEMPOTENCY_KEY_MAX}자). 클릭마다 새 UUID를 보낸다. ` +
        '같은 사용자·같은 키·같은 요청이면 24시간 동안 처음 응답을 그대로 돌려준다 (헤더 Idempotent-Replayed: true). ' +
        '처리 중이면 409 IDEMPOTENCY_IN_PROGRESS, 같은 키를 다른 요청에 쓰면 422 IDEMPOTENCY_KEY_MISMATCH. 실패한 요청의 키는 다시 쓸 수 있다.',
    }),
  );
