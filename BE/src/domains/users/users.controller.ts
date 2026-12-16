// 다른 사람 찾기 API. 지금은 UID 찾기 하나뿐이다 (users/uid.ts).
// 내 정보는 /me (me.controller.ts). 로그인 필수 (@Public 없음 → 전역 JwtAuthGuard)
import { Controller, Get, Param } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { UserCard } from './user.model';
import { UidParamDto } from './user.schema';
import { UserService } from './user.service';

/**
 * UID 찾기 요청 횟수 제한: 같은 IP에서 분당 20회.
 * [왜 기본값(분당 120회)보다 좁히나]
 *   UID는 9자리 숫자라 차례로 넣어 보면 가입한 사람의 이름·사진을 모을 수 있다. 사람이 친구 코드를 넣고 확인하는 화면은
 *   분당 몇 번이면 충분하므로 좁게 둬서 이렇게 훑는 것을 느리게 만든다.
 */
const UID_LOOKUP_LIMIT = { default: { limit: 20, ttl: 60_000 } };

@ApiTags('users')
@ApiBearerAuth()
@Controller('users')
export class UsersController {
  constructor(private readonly users: UserService) {}

  /**
   * UID로 사람 찾기 (초대하기 전에 이름·사진으로 확인)
   * 성공 200: { data: { uid, displayName, avatar } }  — 이메일·실명 필드는 없다
   * 실패: 400 VALIDATION_FAILED (형식), 404 USER_NOT_FOUND (없음·탈퇴·정지·미인증), 429 TOO_MANY_REQUESTS
   */
  @Get('by-uid/:uid')
  @Throttle(UID_LOOKUP_LIMIT)
  findByUid(@Param() { uid }: UidParamDto): Promise<UserCard> {
    return this.users.findByUid(uid);
  }
}
