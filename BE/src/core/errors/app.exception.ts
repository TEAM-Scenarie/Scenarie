// 비즈니스 오류를 던질 때 쓰는 유일한 예외 클래스. (Spring의 BusinessException 역할)
//
// [왜 예외 클래스를 하나만 두나?]
//   UserNotFoundException, EmailExistsException ... 처럼 오류마다 클래스를 만들면 파일만 늘어난다.
//   "어떤 오류인지"는 code(ErrorCode의 키)가, "몇 번 상태코드인지"는 ErrorCode 표가 알고 있으므로
//   클래스는 하나면 충분하다.
//
// [던지면 어떻게 되나?]
//   서비스나 컨트롤러 어디서든 throw 하면, 중간에 try/catch 할 필요 없이
//   core/errors/all-exceptions.filter.ts가 받아서 공통 오류 형식으로 응답한다.
import { HttpException } from '@nestjs/common';
import { ErrorCode, ErrorCodeKey } from './error-codes';

/** 프론트에 내려가는 error 객체의 모양 */
export interface ErrorBody {
  code: ErrorCodeKey; // 예: 'NOT_FOUND' → 프론트는 이 값으로 분기한다
  message: string; // 사용자에게 그대로 보여줘도 되는 한국어 문장
  details: unknown[]; // 필드별 검증 오류 등 추가 정보 (없으면 빈 배열)
}

/**
 * 예: throw new AppException('NOT_FOUND', '프로젝트를 찾을 수 없어요.')
 */
export class AppException extends HttpException {
  constructor(code: ErrorCodeKey, message: string, details: unknown[] = []) {
    // HttpException(응답 바디, 상태코드). 상태코드는 ErrorCode 표에서 찾아온다.
    // `satisfies ErrorBody`: 객체 모양이 ErrorBody와 맞는지 컴파일러가 검사하게 한다.
    super({ code, message, details } satisfies ErrorBody, ErrorCode[code]);
  }
}
