// 계정 이메일로 쓸 수 없는 예약 도메인과, 탈퇴한 계정에 넣는 익명 이메일 주소.
//
// [.invalid 도메인]
//   RFC 2606·6761이 "실제로 존재할 수 없는 도메인"으로 예약한 최상위 도메인이다. 이 도메인으로는 메일이 가지 않는다.
//   - 탈퇴한 계정의 이메일을 이 도메인 주소로 바꾼다 (users.email이 UNIQUE라 원래 주소를 비워 두어 재가입할 수 있게).
//   - 그래서 가입·이메일 변경으로는 이 도메인 주소를 받지 않는다. 메일이 가지 않아 인증을 마칠 수 없는 주소이고,
//     탈퇴 처리가 쓰는 주소 공간을 다른 계정이 차지하지 않게 하기 위해서다.
import { ValidateBy, ValidationOptions } from 'class-validator';
import { randomToken } from './crypto';

const RESERVED_TLD = 'invalid';

/** 이메일의 도메인 부분이 예약된 .invalid 최상위 도메인인지 (대소문자 무시) */
export function isReservedEmailDomain(email: string): boolean {
  const domain = email.slice(email.lastIndexOf('@') + 1).toLowerCase();
  return domain === RESERVED_TLD || domain.endsWith(`.${RESERVED_TLD}`);
}

/**
 * 탈퇴한 계정에 넣는 이메일: "withdrawn+<publicId>.<임의 문자열>@deleted.invalid"
 *
 * [임의 문자열을 붙이는 이유]
 *   publicId는 멤버 목록·활동 기록 등에서 다른 사용자에게 보이는 값이다. 주소가 publicId만으로 정해지면,
 *   그 주소를 다른 계정이 미리 쓰고 있을 때 users.email UNIQUE 제약 때문에 탈퇴가 계속 실패할 수 있다.
 *   추측할 수 없는 값을 붙여 주소가 미리 정해지지 않게 한다. (가입·이메일 변경은 .invalid를 받지 않으므로 이중으로 막힌다)
 *   publicId는 운영자가 어느 계정이었는지 알아볼 수 있게 남긴다.
 */
export function withdrawnEmail(publicId: string): string {
  // randomToken(9): base64url 12자 (영문 대소문자·숫자·-·_ → 이메일 local part에 쓸 수 있는 문자)
  return `withdrawn+${publicId}.${randomToken(9)}@deleted.${RESERVED_TLD}`;
}

/** 가입·이메일 변경의 새 이메일 필드용: 예약된 .invalid 도메인 주소를 거부한다 (형식 검사는 @IsEmail이 따로 한다) */
export function IsNotReservedEmail(options?: ValidationOptions): PropertyDecorator {
  return ValidateBy(
    {
      name: 'isNotReservedEmail',
      validator: {
        validate: (value: unknown) => typeof value === 'string' && !isReservedEmailDomain(value),
        defaultMessage: () => '사용할 수 없는 이메일 도메인이에요.',
      },
    },
    options,
  );
}
