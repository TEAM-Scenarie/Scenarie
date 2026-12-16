// 인증(auth) API의 요청 body 형식과 검증 규칙. (Spring의 Request DTO + @Valid 역할)
//
// [어떻게 검증되나?]
//   main.ts에 등록된 전역 ValidationPipe가 컨트롤러의 @Body() 타입을 보고 자동으로 검사한다.
//   규칙을 어기면 컨트롤러까지 오지 않고 400 VALIDATION_FAILED로 응답한다.
//     예) { "error": { "code": "VALIDATION_FAILED", "message": "입력값이 올바르지 않습니다.",
//                     "details": ["email must be an email"] } }
//
// [데코레이터 읽는 법]
//   @Transform  : 검증 전에 값을 먼저 가공 (예: 이메일 소문자로)
//   @IsString 등 : 검증 규칙 (class-validator. 이메일은 core/common/utils/account-email.ts의 @IsAccountEmail)
//   정의되지 않은 필드가 오면 거부한다 (main.ts의 forbidNonWhitelisted: true)
//
// [Swagger 문서]
//   nest-cli.json의 @nestjs/swagger 플러그인이 이 클래스들을 읽어 /api/docs에 자동으로 표시한다.
//   그래서 @ApiProperty()를 따로 붙이지 않는다. 필드 위 /** */ 주석은 문서의 설명으로 들어간다.
//   (예외: 이메일 필드 묶음 @AccountEmail()은 플러그인이 안쪽 검사를 읽지 못하므로 형식·길이를 직접 적는다. 아래 주석)
//
// [상속한 필드를 자식 클래스에서 다시 선언하지 않는다]
//   class-validator는 부모의 규칙을 자식에게 물려줄 때, 자식이 "같은 필드에 같은 종류(type)의 규칙"을 하나라도 직접 달면
//   그 종류의 부모 규칙을 모두 버린다 (MetadataStorage.getTargetValidationMetadatas의 중복 제거: 필드 이름 + 종류로 비교).
//   직접 만든 검사(@IsAccountEmail 등 ValidateBy)와 @MaxLength 같은 기본 검사는 모두 같은 종류(customValidation)라서,
//   자식에서 email에 검사 하나만 더 달아도 부모의 형식·길이 검사가 통째로 빠진다. (예전 SignupDto가 그랬다)
//   그래서 규칙이 다른 필드는 상속하지 않고, 그 클래스에서 필요한 규칙을 모두 직접 단다 (SignupDto 참고).
//   이 규칙은 auth.schema.spec.ts가 모든 *.schema.ts 클래스를 대상으로 확인한다.
import { applyDecorators } from '@nestjs/common';
import { ApiProperty } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  Equals,
  IsBoolean,
  IsNotEmpty,
  IsOptional,
  IsString,
  Length,
  MaxLength,
} from 'class-validator';
import { canonicalEmail, IsAccountEmail } from '../../core/common/utils/account-email';
import { MaxCodePoints } from '../../core/common/utils/max-code-points';
import { IsNewPassword } from '../../core/common/utils/password-policy';
import { IsNotReservedEmail } from '../../core/common/utils/reserved-email';
import { SingleLineText } from '../../core/common/utils/text-rules';

// 이메일은 항상 한 가지 표기(NFKC 정규화 + 앞뒤 공백 제거 + 소문자)로 맞춘 뒤 저장·비교한다.
// (Test@Example.com 과 test@example.com, 전각 "ｔest@example.com"을 같은 계정으로 취급하기 위함)
// 규칙과 이유는 core/common/utils/account-email.ts 참고. 형식 검사는 @IsEmail() 대신 @IsAccountEmail()로 한다
// (@ 앞부분의 ASCII가 아닌 글자, 보이지 않는 글자가 든 주소를 받지 않음).
// 이메일 변경(users/user.schema.ts ChangeEmailDto)도 가입·로그인과 같은 규칙이어야 하므로 이 함수를 같이 쓴다.
export const normalizeEmail = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? canonicalEmail(value) : value;

// 앞뒤 공백을 "검증 전에" 제거한다. (@Transform은 검증 데코레이터보다 먼저 적용된다)
// 저장할 때 자르면 "   "처럼 공백만 보낸 값이 길이 검사를 통과한 뒤 빈 문자열로 저장되기 때문이다.
// 내 정보 수정(users/user.schema.ts)도 같은 함수를 쓴다.
export const trim = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;

/**
 * 계정 이메일 필드의 규칙 한 묶음. 가입·로그인·인증 메일 재발송·비밀번호 찾기·이메일 변경이 모두 이것을 쓴다.
 *   1) @Transform(normalizeEmail) : 검증 전에 한 가지 표기로 맞춘다 (NFKC → 앞뒤 공백 제거 → 소문자)
 *   2) @IsAccountEmail()          : 형식 + @ 앞부분 ASCII만 + 보이지 않는 글자 없음 (account-email.ts).
 *                                   쉼표·세미콜론으로 이은 여러 주소, "이름 <주소>" 표기, 줄바꿈·탭이 든 값,
 *                                   점 없는 도메인(x@localhost), 끝에 점이 붙은 도메인(a@b.com.)도 여기서 거부된다.
 *   3) @MaxLength(255)            : users.email 컬럼 길이
 *   4) @MaxCodePoints(255)        : DB 컬럼과 같은 기준(코드 포인트)으로 센 상한
 *
 * [필드마다 따로 적지 않고 묶는 이유]
 *   같은 규칙을 여러 곳에 손으로 옮겨 적으면, 한 곳에서 빠져도 알아채기 어렵다.
 *   묶어 두면 "이메일을 받는 필드는 @AccountEmail() 하나"만 확인하면 된다.
 *   가입·이메일 변경처럼 새 주소를 받는 필드는 여기에 @IsNotReservedEmail()만 더 단다.
 *
 * [Swagger]
 *   플러그인은 필드에 직접 달린 데코레이터만 읽어 형식·길이를 문서에 적는다. 묶음 안의 검사는 읽지 못하므로
 *   @ApiProperty로 형식(email)과 길이를 직접 적는다. (설명·필수 여부는 플러그인이 필드 주석에서 그대로 채운다)
 */
export function AccountEmail(): PropertyDecorator {
  return applyDecorators(
    ApiProperty({ format: 'email', maxLength: 255, example: 'user@example.com' }),
    Transform(normalizeEmail),
    IsAccountEmail(),
    MaxLength(255),
    MaxCodePoints(255),
  );
}

/** POST /auth/verify-email/resend, /auth/password/forgot  예: { "email": "a@b.com" } */
export class EmailDto {
  // 이 클래스를 상속한 DTO(LoginDto)에서 email을 다시 선언하지 않는다 (파일 상단 "상속한 필드" 주석)
  @AccountEmail()
  email: string;
}

/** POST /auth/login  예: { "email": "a@b.com", "password": "..." } */
export class LoginDto extends EmailDto {
  // 로그인에서는 길이 규칙을 검사하지 않는다.
  // 규칙을 알려주면 "이 길이의 비밀번호는 없다"는 힌트가 되므로, 틀리면 그냥 INVALID_CREDENTIALS로 응답한다.
  @IsString()
  @IsNotEmpty()
  @MaxLength(1024) // 규칙이 아니라 지나치게 긴 입력의 해시 계산을 막는 상한 (힌트가 되지 않을 만큼 크게)
  password: string;
}

/**
 * 약관·개인정보 수집·이용 동의 (domains/auth/terms.ts). 둘 다 true만 허용.
 * POST /auth/oauth/complete-signup의 body 그대로이고, 이메일 가입(SignupDto)은 이것을 상속해 같은 규칙을 쓴다.
 */
export class TermsConsentDto {
  /** 서비스 이용약관 동의 (true만 허용) */
  @IsBoolean()
  @Equals(true, {
    message: '이용약관에 동의해야 가입할 수 있어요.',
  })
  agreeTerms: boolean;

  /** 개인정보 수집·이용 동의 (true만 허용). 약관과 따로 받는다 (terms.ts) */
  @IsBoolean()
  @Equals(true, {
    message: '개인정보 수집·이용에 동의해야 가입할 수 있어요.',
  })
  agreePrivacy: boolean;
}

/** POST /auth/signup */
// EmailDto를 상속하지 않는다. email에 검사를 하나 더 달아야 하는데, 상속한 필드에 검사를 더 달면
// 부모의 형식·길이 검사가 빠지기 때문이다 (파일 상단 "상속한 필드" 주석). 그래서 규칙 묶음을 직접 단다.
// 동의 필드(agreeTerms·agreePrivacy)는 규칙이 같으므로 TermsConsentDto를 상속한다 (다시 선언하지 않는다).
export class SignupDto extends TermsConsentDto {
  /** 소문자로 저장. 형식·길이 규칙은 로그인과 같고, 예약된 .invalid 도메인 주소는 받지 않는다 (core/common/utils/reserved-email.ts) */
  // 로그인·비밀번호 찾기 등 기존 계정을 찾는 요청에는 @IsNotReservedEmail을 붙이지 않는다. 그런 주소의 정상 계정은 없어 그대로 실패한다.
  @AccountEmail()
  @IsNotReservedEmail()
  email: string;

  /** 8~128자, 너무 흔하거나 단순한(한 글자 반복 등) 비밀번호 불가 (core/common/utils/password-policy.ts) */
  @IsNewPassword()
  password: string;

  /** 앞뒤 공백 제거 후 1~10자 */
  // 검증 전에 앞뒤 공백을 제거한다. 저장할 때 자르면 "   "가 길이 검사를 통과한 뒤 빈 이름으로 저장되기 때문이다
  @Transform(trim)
  @IsString()
  @Length(1, 10) // 이름은 10자까지 (화면 곳곳 이름 칸이 좁아 잘리지 않게. DB 컬럼은 50자라 여유)
  @MaxCodePoints(10) // DB 컬럼과 같은 기준(코드 포인트)으로 센 상한
  @SingleLineText() // 줄바꿈·제어 문자·글자 방향 제어 문자, 보이는 글자가 없는 값 거부 (text-rules.ts)
  name: string;
}

/** POST /auth/verify-email  예: { "token": "메일 링크의 token 값" } */
export class VerifyEmailDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(100) // 메일 토큰은 43자 (32바이트 base64url)
  token: string;
}

/** POST /auth/verify-email  비밀번호로 가입한 미인증 계정은 password가 필요하다 */
export class VerifySignupEmailDto extends VerifyEmailDto {
  @IsOptional()
  @IsString()
  @MaxLength(128)
  password?: string;
}

/** POST /auth/change-email/confirm  예: { "token": "새 주소로 간 메일 링크의 token 값" } */
export class ConfirmEmailChangeDto extends VerifyEmailDto {}

/** POST /auth/password/reset */
export class ResetPasswordDto {
  /** 비밀번호 재설정 메일 링크의 token 값 */
  @IsString()
  @IsNotEmpty()
  @MaxLength(100) // 메일 토큰은 43자 (32바이트 base64url)
  token: string;

  /** 8~128자, 너무 흔하거나 단순한(한 글자 반복 등) 비밀번호 불가 */
  @IsNewPassword()
  newPassword: string;
}
