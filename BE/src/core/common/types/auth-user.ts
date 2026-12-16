// 인증된 요청에서 쓰는 타입 모음.
import { Request } from 'express';

/**
 * JwtAuthGuard가 req.user에 넣어주는 로그인 사용자 정보.
 * 매 요청 DB에서 다시 읽은 값이므로, 정지·탈퇴된 사용자는 여기까지 오지 못한다.
 */
export interface AuthUser {
  id: bigint; // 내부 PK (DB 조회용). 응답에는 절대 넣지 않는다
  publicId: string; // 외부 노출용 ID (ULID). 응답·URL에는 이 값을 쓴다
  email: string;
  // 이메일 소유가 확인됐는지. 초대 수락처럼 "이 이메일의 주인"이어야 하는 작업에서 확인한다
  // (이메일 인증을 알려주지 않는 소셜 제공자로 가입한 계정은 false일 수 있다)
  emailVerified: boolean;
  // 이 요청의 Access Token을 발급한 로그인 세션(refresh family) ID. 로그인된 기기 목록의 "지금 기기" 표시와
  // "다른 기기 모두 로그아웃"에서 지금 기기를 빼는 데 쓴다. 가드는 세션 ID가 있는 토큰만 받으므로 늘 있다
  sessionId: string;
}

/** express Request에 user가 붙은 타입. 가드·데코레이터 안에서만 사용 */
export type AuthRequest = Request & { user: AuthUser };
