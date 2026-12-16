// 관리자 로그인·계정 관리 요청의 형식과 검증 규칙. 검증 방식은 domains/auth/auth.schema.ts 상단 주석 참고.
import { applyDecorators } from '@nestjs/common';
import { AdminRole } from '../generated/prisma/client';
import { Transform } from 'class-transformer';
import {
  IsIn,
  IsNotEmpty,
  IsOptional,
  IsString,
  Length,
  Matches,
  MaxLength,
  MinLength,
} from 'class-validator';
import { canonicalEmail, IsAccountEmail } from '../core/common/utils/account-email';
import { MaxCodePoints } from '../core/common/utils/max-code-points';
import { IsNewPassword } from '../core/common/utils/password-policy';
import { SingleLineText } from '../core/common/utils/text-rules';
import { trimString } from '../core/common/utils/trim-string';
import { AdminPageQuery } from './admin.schema';
import { ADMIN_ROLES } from './admin-policy';

// 관리자 비밀번호는 사용자 규칙(8자 이상, 흔한 비밀번호 거부)에 더해 12자 이상: 고객 데이터 전체를 다루는 계정이라 한 단계 길게
const ADMIN_PASSWORD_MIN = 12;
const NewAdminPassword = () =>
  applyDecorators(
    IsNewPassword(),
    MinLength(ADMIN_PASSWORD_MIN, {
      message: `비밀번호는 ${ADMIN_PASSWORD_MIN}자 이상이어야 해요.`,
    }),
  );

// 관리자 로그인 아이디: 소문자·숫자·마침표·밑줄·하이픈 4~32자. 들어올 때 앞뒤 공백을 빼고 소문자로 맞춘다
// (대소문자만 다른 두 아이디가 생기지 않게, 로그인할 때 대소문자를 신경 쓰지 않게 — admin-auth.service.ts adminUsername)
export const ADMIN_USERNAME = /^[a-z0-9._-]{4,32}$/;
const USERNAME_MESSAGE = '아이디는 영문 소문자·숫자·._- 4~32자로 정해 주세요.';
const lowerId = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.normalize('NFKC').trim().toLowerCase() : value;
const UsernameField = () =>
  applyDecorators(
    Transform(lowerId),
    IsString(),
    Matches(ADMIN_USERNAME, { message: USERNAME_MESSAGE }),
  );
// 연락용 이메일 (선택): 빈 문자열은 '없음'(null)으로 받는다
const emptyToNull = ({ value }: { value: unknown }) =>
  typeof value === 'string' && value.trim() === ''
    ? null
    : typeof value === 'string'
      ? canonicalEmail(value)
      : value;
const OptionalEmailField = () =>
  applyDecorators(IsOptional(), Transform(emptyToNull), IsAccountEmail(), MaxLength(255));

/** POST /api/auth/login. 로그인에서는 비밀번호 규칙을 알려주지 않는다 (auth.schema.ts LoginDto와 같은 이유) */
export class AdminLoginDto {
  // 형식 검사는 하지 않는다: 틀린 형식이어도 '아이디 또는 비밀번호가 맞지 않아요' 한 가지로 답해 계정 유무를 드러내지 않는다
  @Transform(lowerId)
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  username: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(1024)
  password: string;
}

const CODE = /^\d{6}$/;
const CODE_MESSAGE = '인증 앱에 보이는 6자리 숫자를 넣어 주세요.';
// 휴대폰에서 복사하면 '123 456'처럼 가운데 띄어 쓴 값이 올 수 있어 공백을 뺀 뒤 본다
const digits = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.replace(/\s/g, '') : value;

/** POST /api/auth/totp */
export class AdminTotpDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  challenge: string;

  @Transform(digits)
  @IsString()
  @Matches(CODE, { message: CODE_MESSAGE })
  code: string;
}

/** POST /api/auth/totp/enable */
export class AdminTotpEnableDto {
  @Transform(digits)
  @IsString()
  @Matches(CODE, { message: CODE_MESSAGE })
  code: string;
}

class AdminNameField {
  @Transform(trimString)
  @IsString()
  @Length(1, 50)
  @MaxCodePoints(50)
  @SingleLineText()
  name: string;
}

/** POST /api/auth/bootstrap  관리자가 없을 때만. token = .env ADMIN_TOKEN */
export class AdminBootstrapDto extends AdminNameField {
  @IsString()
  @IsNotEmpty({ message: 'ADMIN_TOKEN을 넣어 주세요.' })
  @MaxLength(512)
  token: string;

  @UsernameField()
  username: string;

  @OptionalEmailField()
  email?: string | null;

  @NewAdminPassword()
  password: string;
}

/** POST /api/auth/password */
export class AdminChangePasswordDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(1024)
  currentPassword: string;

  @NewAdminPassword()
  newPassword: string;
}

/** POST /api/admins  비밀번호는 서버가 임시로 만들어 응답에 한 번만 준다 */
export class AdminCreateDto extends AdminNameField {
  @UsernameField()
  username: string;

  @OptionalEmailField()
  email?: string | null;

  @IsIn(ADMIN_ROLES)
  role: AdminRole;
}

/** PATCH /api/admins/:id  { name?, role? } */
export class AdminUpdateDto {
  @IsOptional()
  @Transform(trimString)
  @IsString()
  @Length(1, 50)
  @MaxCodePoints(50)
  @SingleLineText()
  name?: string;

  @IsOptional()
  @IsIn(ADMIN_ROLES)
  role?: AdminRole;
}

/** PATCH /api/auth/me  내 아이디·연락용 이메일 바꾸기 (둘 다 선택. email: null 또는 '' = 지우기) */
export class AdminProfileDto {
  @IsOptional()
  @UsernameField()
  username?: string;

  @OptionalEmailField()
  email?: string | null;
}

/** GET /api/audit?adminId=&action=&target=&page=&size= */
export class AdminAuditQuery extends AdminPageQuery {
  @IsOptional()
  @IsString()
  @Length(26, 26)
  adminId?: string;

  /** 앞부분 일치 (예: 'order.' = 주문 동작 모두) */
  @IsOptional()
  @Transform(trimString)
  @IsString()
  @MaxLength(64)
  action?: string;

  /** 대상 id 정확히 (사용자·작업실·주문 id, 코드 등) */
  @IsOptional()
  @Transform(trimString)
  @IsString()
  @MaxLength(100)
  target?: string;

  /** 기간 (한국 날짜, 포함). 예: from=2026-11-01&to=2026-11-15 */
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: '날짜는 YYYY-MM-DD로 적어 주세요.' })
  from?: string;

  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: '날짜는 YYYY-MM-DD로 적어 주세요.' })
  to?: string;

  /** 결과: ok = 성공한 동작만, fail = 실패(동작 이름이 .fail로 끝남)만. 감사 기록에만 쓴다 */
  @IsOptional()
  @IsIn(['ok', 'fail'])
  result?: 'ok' | 'fail';

  /** 접속 주소 앞부분 일치 (예: 10.254.) */
  @IsOptional()
  @Transform(trimString)
  @IsString()
  @MaxLength(45)
  ip?: string;

  // q(AdminPageQuery) = 내용(요약)·대상 글자 일부. 감사 기록에만 쓴다
}
