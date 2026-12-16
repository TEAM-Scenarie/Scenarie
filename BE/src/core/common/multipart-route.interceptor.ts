// 업로드 API가 아닌 곳으로 온 multipart/form-data 본문을 415로 거절하는 전역 인터셉터. (app.setup.ts에서 등록)
//
// [왜 미들웨어가 아니라 인터셉터인가?]
//   요청 본문 형식 확인(core/common/request-input.ts)은 라우팅 전에 도는 Express 미들웨어라 어느 API로 가는 요청인지 모른다.
//   인터셉터는 실행할 컨트롤러 메서드를 알고, 전역 인터셉터는 메서드에 붙은 인터셉터(FileInterceptor 등 multer가 본문을 읽는 곳)보다
//   먼저 돈다. 그래서 @MultipartUpload()가 없는 API로 온 multipart 본문을 읽기 전에 끊을 수 있다.
//   인증·권한 가드는 인터셉터보다 먼저 돌므로, 로그인하지 않은 요청은 지금처럼 401·404가 먼저 나간다.
//
// [그냥 두면?]
//   multer가 붙지 않은 API는 multipart 본문을 읽지 않는다. 본문이 비어 있는 것처럼 처리되어
//   예) PATCH /projects/:pid 에 multipart로 title을 보내면 아무것도 바뀌지 않은 채 200이 된다.
import { CallHandler, ExecutionContext, Injectable, NestInterceptor } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Request } from 'express';
import { Observable } from 'rxjs';
import { MULTIPART_UPLOAD_KEY } from './decorators/multipart-upload.decorator';
import { unsupportedBody } from './request-input';

@Injectable()
export class MultipartRouteInterceptor implements NestInterceptor {
  constructor(private readonly reflector: Reflector) {}

  intercept(ctx: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (ctx.getType() !== 'http') return next.handle();
    const req = ctx.switchToHttp().getRequest<Request>();
    // req.is: 본문이 없으면 null, 형식이 다르면 false. 본문이 있는 multipart일 때만 값이 나온다
    if (req.is('multipart/form-data')) {
      const allowed = this.reflector.getAllAndOverride<boolean>(MULTIPART_UPLOAD_KEY, [
        ctx.getHandler(),
        ctx.getClass(),
      ]);
      if (!allowed) {
        // 본문 형식 미들웨어(request-input.ts)의 415와 같은 응답
        throw unsupportedBody();
      }
    }
    return next.handle();
  }
}
