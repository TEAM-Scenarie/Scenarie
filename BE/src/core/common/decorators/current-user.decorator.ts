// 컨트롤러 메서드 파라미터로 "지금 로그인한 사용자"를 받는 데코레이터.
//
// [사용 예]
//   @Get('me')
//   me(@CurrentUser() user: AuthUser) {
//     return this.users.findMe(user.id);
//   }
//
// [값은 어디서 오나?]
//   core/common/guards/jwt-auth.guard.ts가 토큰을 검증한 뒤 req.user에 넣어둔 값을 꺼내는 것뿐이다.
//   그래서 @Public() API에서는 req.user가 없으므로 이 데코레이터를 쓰면 안 된다.
import { createParamDecorator, ExecutionContext } from '@nestjs/common';
import { AuthRequest, AuthUser } from '../types/auth-user';

export const CurrentUser = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext): AuthUser =>
    ctx.switchToHttp().getRequest<AuthRequest>().user,
);
