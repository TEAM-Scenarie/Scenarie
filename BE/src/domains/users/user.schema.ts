// 내 정보(/me) API의 요청 형식과 검증 규칙.
// 검증 방식과 데코레이터 읽는 법은 domains/auth/auth.schema.ts 상단 주석 참고.
import { AuthProviderType } from '../../generated/prisma/client';
import { Transform } from 'class-transformer';
import {
  IsBoolean,
  IsEnum,
  IsIn,
  IsOptional,
  IsString,
  Length,
  Matches,
  ValidateBy,
  ValidateIf,
} from 'class-validator';
import { MaxCodePoints } from '../../core/common/utils/max-code-points';
import { IsNewPassword } from '../../core/common/utils/password-policy';
import { IsNotReservedEmail } from '../../core/common/utils/reserved-email';
import { MultiLineText, SingleLineText } from '../../core/common/utils/text-rules';
import { AccountEmail, trim } from '../auth/auth.schema';
import { canonicalPhone, IsCanonicalPhone } from './phone';
import { parseContacts, type Contact } from './profile';
import { PREFERENCE_CHOICES, UserPreferences } from './preferences';
import { UID_PATTERN } from './uid';
import { TEAM_ROLE_COLORS } from '../workspaces/workspace.schema';

// 앞뒤 공백 제거(trim)·이메일 규칙 묶음(AccountEmail)은 가입·로그인과 같은 규칙이어야 하므로 auth.schema.ts의 것을 같이 쓴다.
// trim은 앞뒤 공백을 "검증 전에" 제거한다. (@Transform은 검증 데코레이터보다 먼저 적용된다)
// 저장할 때 자르면 "   "처럼 공백만 보낸 값이 길이 검사를 통과한 뒤 빈 문자열로 저장되기 때문이다.

// 전화번호 형식 오류 문구. 받는 모양과 저장하는 모양을 함께 알려 준다 (규칙은 phone.ts 상단 주석)
const PHONE_MESSAGE =
  '전화번호는 국내 번호(예: 010-1234-5678, 02-123-4567, 1588-1234) 또는 +로 시작하는 해외 번호(예: +1 415 555 2671)로 입력해 주세요. 숫자 사이에는 하이픈·공백·점·괄호를 쓸 수 있어요.';

/** 전화번호 입력을 저장할 모양으로 맞춘다 (phone.ts canonicalPhone). 맞출 수 없는 값은 그대로 두어 아래 검사에서 400이 되게 한다 */
const toCanonicalPhone = ({ value }: { value: unknown }): unknown => {
  if (typeof value !== 'string') return value; // null(삭제)·숫자 등은 그대로 → @IsOptional·@IsString이 처리
  return canonicalPhone(value) ?? value;
};

/**
 * PATCH /me  예: { "name": "홍길동", "phone": "010-1234-5678" }
 * 보낸 필드만 바뀐다. phone을 지우려면 null을 보낸다.
 */
export class UpdateMeDto {
  // @IsOptional()은 null도 "없음"으로 보고 통과시켜 버린다.
  // name은 DB에서 필수(NOT NULL)라 null을 막아야 하므로, "키를 아예 안 보낸 경우"만 건너뛰게 한다.
  /** 앞뒤 공백 제거 후 1~10자 (화면 곳곳 이름 칸이 좁아 잘리지 않게) */
  @Transform(trim)
  @ValidateIf((_, value) => value !== undefined)
  @IsString()
  @Length(1, 10)
  @MaxCodePoints(10) // DB 컬럼과 같은 기준(코드 포인트)으로 센 상한
  @SingleLineText() // 줄바꿈·제어 문자·글자 방향 제어 문자, 보이는 글자가 없는 값 거부 (text-rules.ts)
  name?: string;

  /**
   * 국내 번호 또는 + 해외 번호. 전각 숫자·여러 구분 기호를 받아 한 가지 모양으로 맞춰 저장한다. null이면 삭제
   * 예: "０１０－１２３４－５６７８", "010.1234.5678", "+82 (0)10 1234 5678" → "010-1234-5678" / "(02) 123-4567" → "02-123-4567"
   *     "+1 (415) 555-2671" → "+14155552671"  (규칙: phone.ts 상단 주석)
   * [검사 순서] @Transform이 검증보다 먼저 실행되어 맞춘 값을 만들고, @IsCanonicalPhone은 "맞춘 결과가 저장 모양인지"만 본다.
   *   맞출 수 없는 입력은 원래 값 그대로 남아 저장 모양과 달라 400이 된다. (앞뒤 공백 제거도 맞추는 과정에 들어 있다)
   */
  @Transform(toCanonicalPhone)
  @IsOptional()
  @IsString()
  @IsCanonicalPhone({ message: PHONE_MESSAGE })
  phone?: string | null;

  /** 계정 별명 1~10자. 이름 대신 화면에 보인다 (profile.ts). null 또는 빈 값이면 지운다 */
  @Transform(trimToNull)
  @IsOptional()
  @IsString()
  @Length(1, 10)
  @MaxCodePoints(10)
  @SingleLineText()
  nickname?: string | null;

  /** 직함 1~50자 (예: 촬영 감독). null 또는 빈 값이면 지운다 */
  @Transform(trimToNull)
  @IsOptional()
  @IsString()
  @Length(1, 50)
  @MaxCodePoints(50)
  @SingleLineText()
  title?: string | null;

  /** 소개 300자까지, 여러 줄. null 또는 빈 값이면 지운다 */
  @Transform(trimToNull)
  @IsOptional()
  @IsString()
  @MaxCodePoints(300)
  @MultiLineText()
  bio?: string | null;

  /**
   * 연락처 더 두기: 보낸 목록으로 통째로 바꾼다. [] 이면 모두 지운다.
   * 예: [{ "kind": "email", "label": "업무용", "value": "me@studio.kr" }, { "kind": "phone", "label": "사무실", "value": "02-123-4567" }]
   * 규칙(종류별 5개, 이메일 모양, 전화 저장 모양)은 profile.ts parseContacts
   */
  @ValidateIf((_, value) => value !== undefined)
  @ValidateBy({
    name: 'contactList',
    validator: {
      validate: (value: unknown) => typeof parseContacts(value) !== 'string',
      defaultMessage: (args) => parseContacts(args?.value) as string,
    },
  })
  contacts?: Contact[];

  /** 프로필 카드 배경색. 팀 역할과 같은 팔레트 중 하나, null이면 기본색으로 돌아간다 */
  @ValidateIf((_, value) => value !== undefined && value !== null)
  @IsIn(TEAM_ROLE_COLORS, { message: 'bannerColor는 정해진 색 중 하나여야 해요.' })
  bannerColor?: string | null;
}

/** 앞뒤 공백을 지우고, 빈 값이면 null(지우기)로 */
function trimToNull({ value }: { value: unknown }): unknown {
  if (typeof value !== 'string') return value;
  const t = value.trim();
  return t === '' ? null : t;
}

/**
 * PATCH /workspaces/:wid/me  이 작업실에서 쓸 내 별명. 예: { "nickname": "촬영팀 지호" }
 * null 또는 빈 값이면 지운다 (계정 별명·이름이 보인다)
 */
export class UpdateWorkspaceNicknameDto {
  @Transform(trimToNull)
  @ValidateIf((_, value) => value !== null)
  @IsString()
  @Length(1, 10)
  @MaxCodePoints(10)
  @SingleLineText()
  nickname: string | null;
}

/** PATCH /me/password */
export class ChangePasswordDto {
  @IsString()
  @Length(1, 128)
  currentPassword: string;

  /** 8~128자, 너무 흔하거나 단순한(한 글자 반복 등) 비밀번호 불가 (core/common/utils/password-policy.ts) */
  @IsNewPassword()
  newPassword: string;
}

/** POST /me/password  비밀번호가 없는 소셜 전용 계정의 비밀번호 설정 */
export class SetPasswordDto {
  /** 8~128자, 너무 흔하거나 단순한(한 글자 반복 등) 비밀번호 불가 (core/common/utils/password-policy.ts) */
  @IsNewPassword()
  newPassword: string;
}

/**
 * POST /me/email  이메일 주소 변경 요청
 * 예: { "newEmail": "new@company.com", "currentPassword": "..." }
 */
export class ChangeEmailDto {
  /** 바꿀 이메일. 가입과 같은 규칙으로 맞춘 뒤 검사한다 (NFKC·공백 제거·소문자, @ 앞부분은 ASCII만, 예약된 .invalid 도메인 불가) */
  // 가입과 같은 규칙 묶음(정규화·형식·길이, auth.schema.ts의 AccountEmail) + 가입처럼 새 주소에만 거는 예약 도메인 검사.
  // 묶음을 같이 써서 가입·로그인과 이메일 변경의 규칙이 서로 어긋나지 않게 한다.
  @AccountEmail()
  @IsNotReservedEmail() // core/common/utils/reserved-email.ts
  newEmail: string;

  /** 비밀번호가 있는 계정은 필수. 비밀번호가 없는 소셜 전용 계정은 보내지 않는다 (대신 최근 로그인 확인) */
  @IsOptional()
  @IsString()
  @Length(1, 128)
  currentPassword?: string;
}

/**
 * POST /me/providers/:provider  로그인 중 소셜 계정 연결 시작
 * 예: { "currentPassword": "..." }  (본문 없이 보내도 된다)
 */
export class StartProviderLinkDto {
  /** 비밀번호가 있는 계정은 필수. 비밀번호가 없는 소셜 전용 계정은 보내지 않는다 (대신 최근 로그인 확인) */
  @IsOptional()
  @IsString()
  @Length(1, 128)
  currentPassword?: string;
}

/**
 * DELETE /me  회원 탈퇴
 * 예: { "currentPassword": "..." }  (비밀번호가 없는 소셜 전용 계정은 본문 없이 보내도 된다)
 */
export class WithdrawDto {
  /** 비밀번호가 있는 계정은 필수. 비밀번호가 없는 소셜 전용 계정은 보내지 않는다 (대신 최근 로그인 확인) */
  @IsOptional()
  @IsString()
  @Length(1, 128)
  currentPassword?: string;
}

/** GET /users/by-uid/:uid 의 경로 값 (9자리 숫자 UID, users/uid.ts) */
export class UidParamDto {
  @Matches(UID_PATTERN, { message: 'UID는 첫 자리가 0이 아닌 9자리 숫자예요.' })
  uid: string;
}

/** DELETE /me/sessions/:id 의 경로 값. 세션 ID는 ULID(26자, Crockford base32) */
export class SessionParamDto {
  @Matches(/^[0-9A-HJKMNP-TV-Z]{26}$/, { message: '세션 ID 형식이 올바르지 않아요.' })
  id: string;
}

/**
 * POST·DELETE /me/providers/:provider 의 경로 값.
 * URL에는 소문자(google)로 쓰고, DB enum은 대문자(GOOGLE)라서 검증 전에 대문자로 바꾼다.
 */
export class ProviderParamDto {
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.toUpperCase() : value,
  )
  @IsEnum(AuthProviderType, { message: 'provider는 google이어야 해요.' })
  provider: AuthProviderType;
}

// 보낸 키만 검사한다. null은 "기본값으로 되돌리기"가 아니라 잘못된 값이다 (되돌리려면 기본값을 그대로 보낸다).
// @IsOptional()은 null도 건너뛰므로 "키를 안 보낸 경우(undefined)"만 건너뛰게 한다 (UpdateMeDto.name과 같은 이유)
const sent = ValidateIf((_, value) => value !== undefined);

/**
 * PATCH /me/preferences  예: { "theme": "dark", "emailDeliveryReminders": false }
 * 보낸 키만 바뀐다. 값의 뜻과 기본값은 preferences.ts
 */
export class UpdatePreferencesDto {
  @sent @IsIn(PREFERENCE_CHOICES.theme) theme?: UserPreferences['theme'];
  @sent @IsIn(PREFERENCE_CHOICES.text) text?: UserPreferences['text'];
  @sent @IsIn(PREFERENCE_CHOICES.motion) motion?: UserPreferences['motion'];
  @sent @IsBoolean() underline?: boolean;
  @sent @IsIn(PREFERENCE_CHOICES.clock) clock?: UserPreferences['clock'];
  @sent @IsIn(PREFERENCE_CHOICES.weekStart) weekStart?: UserPreferences['weekStart'];
  @sent @IsIn(PREFERENCE_CHOICES.start) start?: UserPreferences['start'];
  @sent @IsBoolean() wing?: boolean;
  @sent @IsBoolean() emailReviewRequests?: boolean;
  @sent @IsBoolean() emailDeliveryDecisions?: boolean;
  @sent @IsBoolean() emailDeliveryReminders?: boolean;
  @sent @IsBoolean() emailPlanReminders?: boolean;
}

/** PUT /me/project-mutes/:pid 의 :pid (프로젝트 public id, 26자) */
export class ProjectMuteParamDto {
  @Matches(/^[0-9A-Z]{26}$/, { message: '프로젝트를 찾을 수 없어요.' })
  pid: string;
}

/** PUT /me/project-mutes/:pid  { muted } */
export class ProjectMuteDto {
  @IsBoolean()
  muted: boolean;
}
