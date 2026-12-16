// 로그인 없이 호출할 수 있는 API에 붙이는 표시.
//
// [왜 필요한가?]
//   core/common/guards/jwt-auth.guard.ts가 "전역"으로 걸려 있어서, 기본값은 모든 API가 로그인 필수다.
//   (새 API를 만들고 인증을 깜빡해도 막혀 있도록 하기 위함 — 안전한 쪽이 기본값)
//   가입·로그인처럼 로그인 전에 호출해야 하는 API만 @Public()으로 예외 처리한다.
//
// [사용 예]
//   @Public()
//   @Post('login')
//   login() { ... }
import { SetMetadata } from '@nestjs/common';

// 메타데이터 키. JwtAuthGuard가 이 키로 "@Public()이 붙었는지" 조회한다
export const IS_PUBLIC_KEY = 'isPublic';

// SetMetadata: 메서드(또는 클래스)에 { isPublic: true } 라는 꼬리표를 붙인다. 동작은 가드가 결정한다
export const Public = () => SetMetadata(IS_PUBLIC_KEY, true);
