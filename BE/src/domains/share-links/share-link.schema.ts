// 공유 링크 API의 요청 형식과 검증 규칙. (3차)
// 검증 방식과 데코레이터 읽는 법은 domains/auth/auth.schema.ts 상단 주석 참고.
import { Transform } from 'class-transformer';
import { IsInt, IsOptional, IsString, Length, Max, Min } from 'class-validator';
import { toIntIfNumeric } from '../../core/common/utils/int-string';

// 링크 유효 기간 상한. 링크는 누구에게나 전달될 수 있어서 영구 링크는 만들지 않는다
const MAX_SHARE_DAYS = 90;
// 유효 기간을 보내지 않았을 때 쓰는 값
export const DEFAULT_SHARE_DAYS = 30;

// 열람 비밀번호 길이. 링크와 함께 따로 전달하는 짧은 암호(예: 숫자 4자리)도 쓸 수 있게 4자부터 받는다.
// 토큰(256비트)을 가진 사람만 비밀번호를 시도할 수 있고, 링크별 실패 횟수를 누적해 막는 시간을 늘려 가므로(unlock-lockout.ts)
// 최대 유효 기간(90일) 동안 시도할 수 있는 수가 1천 번 안팎이다. 숫자 4자리(1만 가지)도 모두 시도해 볼 수는 없지만,
// 그 정도의 확률은 남으므로 중요한 결과물에는 더 긴 비밀번호를 권한다 (API 문서 공유 링크)
const SHARE_PASSWORD_MIN = 4;
const SHARE_PASSWORD_MAX = 64;

/** POST /deliveries/:did/share-links, POST /draft-versions/:vid/share-links  예: { "expiresInDays": 30, "password": "0412" } */
export class CreateShareLinkDto {
  /**
   * 며칠 동안 열 수 있는지 (1~90, 기본 30)
   * 생략하거나 null이면 기본값을 쓴다. @IsOptional은 null도 "값 없음"으로 보고 검증을 건너뛰고,
   * 본문에 null이 오면 필드 초기값도 null로 덮이므로, 기본값은 service에서 적용한다. (share-link.service.ts create)
   * 숫자와 정수 모양의 문자열("7")만 받는다. @Type(() => Number)를 쓰면 true가 1로, ""·false가 0으로 바뀌어
   * true를 보낸 요청이 400 대신 1일짜리 링크가 된다. (core/common/utils/int-string.ts)
   */
  @IsOptional()
  @Transform(toIntIfNumeric)
  @IsInt()
  @Min(1)
  @Max(MAX_SHARE_DAYS)
  expiresInDays?: number | null;

  /**
   * 열람 비밀번호 (선택, 4~64자). 있으면 링크를 연 사람이 비밀번호를 입력해야 내용을 볼 수 있다.
   * 해시(argon2id)만 저장하고 다시 보여주지 않는다. 앞뒤 공백도 비밀번호의 일부로 본다 (자르지 않음).
   * 생략하거나 null이면 비밀번호 없는 링크
   */
  @IsOptional()
  @IsString()
  @Length(SHARE_PASSWORD_MIN, SHARE_PASSWORD_MAX)
  password?: string | null;
}

/** POST /shared/:token/unlock  예: { "password": "0412" } */
export class UnlockShareLinkDto {
  // 길이가 틀린 값도 "비밀번호가 틀림"과 같은 응답을 받도록 여기서는 형식(문자열, 상한)만 본다
  @IsString()
  @Length(1, 200)
  password: string;
}
