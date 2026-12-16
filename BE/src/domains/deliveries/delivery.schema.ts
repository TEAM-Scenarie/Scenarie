// 납품 API의 요청 형식과 검증 규칙. (3차)
// 검증 방식과 데코레이터 읽는 법은 domains/auth/auth.schema.ts 상단 주석 참고.
import { Transform } from 'class-transformer';
import { toIntIfNumeric } from '../../core/common/utils/int-string';
import { IsInt, IsNotEmpty, IsOptional, IsString, Length, ValidateIf } from 'class-validator';
import { MaxCodePoints } from '../../core/common/utils/max-code-points';
import { trimString } from '../../core/common/utils/trim-string';
import { MaxVisibleChars } from '../../core/common/utils/visible-length';
import { MultiLineText, SingleLineText } from '../../core/common/utils/text-rules';

/**
 * 회차 설명·결정 메모 같은 선택 메모의 변환: 앞뒤 공백을 자르고, 남는 것이 없으면 null(메모 없음)로 바꾼다.
 *
 * [왜 ""를 null로 바꾸나?]
 *   "설명 없음"을 null로도 ""로도 보낼 수 있는데 그대로 저장하면 같은 뜻이 두 값으로 남는다.
 *   그러면 회차 응답·공유 페이지·메일이 "" 설명을 빈 문단으로 그리거나, 수정(PATCH)에서 ""를 보냈을 때
 *   설명이 지워지지 않고 빈 글자로 남는 것처럼 보인다. 저장 전에 null 하나로 맞춘다.
 *   null은 @IsOptional이 검사를 건너뛰므로, 빈 값은 길이·형식 검사 없이 "메모 없음"으로 처리된다.
 */
const trimToNull = ({ value }: { value: unknown }): unknown => {
  const trimmed = trimString({ value });
  return trimmed === '' ? null : trimmed;
};

/**
 * POST /projects/:pid/deliveries
 * 예: { "title": "최종본", "note": "보정 완료 사진 10장 + 15초 영상", "internalNote": "2번 컷 보정 다시 확인" }
 *
 * [note와 internalNote]
 *   note         : 광고주에게 보이는 설명. 납품하면 광고주의 회차 화면과 공유 페이지에 그대로 보인다 (준비 중에 적어도 납품 뒤 보임)
 *   internalNote : 제작자 팀 전용 메모. 광고주 응답·공유 페이지·메일 어디에도 나가지 않는다 (delivery.model.ts)
 */
export class CreateDeliveryDto {
  @Transform(trimString)
  @IsString()
  @Length(1, 100)
  @MaxCodePoints(100) // DB 컬럼과 같은 기준(코드 포인트)으로 센 상한
  @SingleLineText() // 줄바꿈·제어 문자·글자 방향 제어 문자, 보이는 글자가 없는 값 거부 (text-rules.ts)
  title: string;

  /** 광고주에게 보이는 설명 (선택, 공백뿐이면 설명 없음 = null). 납품하면 광고주 화면·공유 페이지에 보인다 */
  @IsOptional()
  @Transform(trimToNull)
  @IsString()
  @MaxVisibleChars(2000) // 보이는 글자(그래핌) 기준. 코드 포인트 상한도 함께 본다 (visible-length.ts)
  @MultiLineText() // 줄바꿈·탭 외의 제어 문자, 글자 방향 제어 문자, 보이는 글자가 없는 값 거부 (text-rules.ts)
  note?: string | null;

  /** 팀 전용 메모 (선택, 공백뿐이면 메모 없음 = null). 광고주에게는 보이지 않는다 */
  @IsOptional()
  @Transform(trimToNull)
  @IsString()
  @MaxVisibleChars(2000) // 보이는 글자(그래핌) 기준. 코드 포인트 상한도 함께 본다 (visible-length.ts)
  @MultiLineText() // 줄바꿈·탭 외의 제어 문자, 글자 방향 제어 문자, 보이는 글자가 없는 값 거부 (text-rules.ts)
  internalNote?: string | null;
}

/**
 * PATCH /deliveries/:did  회차의 제목·설명·팀 전용 메모 수정. 보낸 필드만 바꾼다
 * 예: { "title": "최종본 (보정 완료)" }, { "note": null } (설명 지우기), { "internalNote": "광고주 통화: 다음 주 재촬영" }
 *   title·note(광고주에게 보이는 값)는 준비 중(PREPARING)인 회차만 바꿀 수 있다 (납품한 뒤 광고주가 본 내용이 바뀌지 않게).
 *   internalNote(팀 전용)는 납품 뒤에도 바꿀 수 있다: 광고주에게 보이지 않으므로 납품 뒤의 통화 내용·후속 작업도 적어 둘 수 있게.
 */
export class UpdateDeliveryDto {
  // null을 보내면 @IsOptional이 검증을 건너뛰므로, 제목은 값이 왔으면(null 포함) 반드시 문자열인지 본다
  @ValidateIf((o: UpdateDeliveryDto) => o.title !== undefined)
  @Transform(trimString)
  @IsString()
  @Length(1, 100)
  @MaxCodePoints(100) // DB 컬럼과 같은 기준(코드 포인트)으로 센 상한
  @SingleLineText() // 줄바꿈·제어 문자·글자 방향 제어 문자, 보이는 글자가 없는 값 거부 (text-rules.ts)
  title?: string;

  /** 광고주에게 보이는 설명 (준비 중인 회차만). null·""(공백뿐인 값 포함)이면 지운다 */
  @IsOptional()
  @Transform(trimToNull)
  @IsString()
  @MaxVisibleChars(2000) // 보이는 글자(그래핌) 기준. 코드 포인트 상한도 함께 본다 (visible-length.ts)
  @MultiLineText() // 줄바꿈·탭 외의 제어 문자, 글자 방향 제어 문자, 보이는 글자가 없는 값 거부 (text-rules.ts)
  note?: string | null;

  /** 팀 전용 메모 (회차 상태와 관계없이). null·""(공백뿐인 값 포함)이면 지운다. 광고주에게는 보이지 않는다 */
  @IsOptional()
  @Transform(trimToNull)
  @IsString()
  @MaxVisibleChars(2000) // 보이는 글자(그래핌) 기준. 코드 포인트 상한도 함께 본다 (visible-length.ts)
  @MultiLineText() // 줄바꿈·탭 외의 제어 문자, 글자 방향 제어 문자, 보이는 글자가 없는 값 거부 (text-rules.ts)
  internalNote?: string | null;
}

/** GET /deliveries/:did/content?exp=&sig=  (회차 ZIP 서명 URL. GET /deliveries/:did/download 가 만들어 준다) */
export class ArchiveContentQuery {
  /** 만료 시각 (유닉스 초) */
  @Transform(toIntIfNumeric) // 쿼리 값은 문자열이라 정수 표기("2")만 숫자로 바꾼 뒤 검증한다 (int-string.ts)
  @IsInt()
  exp: number;

  /** 서명 */
  @IsString()
  @Length(1, 100)
  sig: string;
}

/**
 * POST /deliveries/:did/send  납품하면서 회차 설명을 바꾸고 싶을 때만 note를 보낸다.
 * note는 회차 설명(deliveries.note)을 바꾼다: 광고주가 회차 응답·공유 페이지에서 보는 설명이 이 값이다.
 * 팀 전용 메모(internalNote)는 납품해도 광고주에게 보이지 않는다. 고치려면 PATCH /deliveries/:did 를 쓴다.
 * 생략하면 준비할 때 적은 설명 그대로, null·""(공백뿐인 값 포함)이면 설명 없이 납품한다 (수정 PATCH의 note와 같은 규칙)
 */
export class SendDeliveryDto {
  @IsOptional()
  @Transform(trimToNull)
  @IsString()
  @MaxVisibleChars(2000) // 보이는 글자(그래핌) 기준. 코드 포인트 상한도 함께 본다 (visible-length.ts)
  @MultiLineText() // 줄바꿈·탭 외의 제어 문자, 글자 방향 제어 문자, 보이는 글자가 없는 값 거부 (text-rules.ts)
  note?: string | null;
}

/** POST /deliveries/:did/accept  광고주 수령 확인 */
export class AcceptDeliveryDto {
  // 공백뿐인 메모는 메모 없음(null)으로 저장한다 (위 trimToNull)
  @IsOptional()
  @Transform(trimToNull)
  @IsString()
  @MaxVisibleChars(2000) // 보이는 글자(그래핌) 기준. 코드 포인트 상한도 함께 본다 (visible-length.ts)
  @MultiLineText() // 줄바꿈·탭 외의 제어 문자, 글자 방향 제어 문자, 보이는 글자가 없는 값 거부 (text-rules.ts)
  note?: string | null;
}

/** POST /deliveries/:did/request-revision  광고주 수정 요청 (무엇을 고칠지 필수) */
export class RequestRevisionDto {
  @Transform(trimString)
  @IsString()
  @IsNotEmpty()
  @MaxVisibleChars(2000) // 보이는 글자(그래핌) 기준. 코드 포인트 상한도 함께 본다 (visible-length.ts)
  @MultiLineText() // 줄바꿈·탭 외의 제어 문자, 글자 방향 제어 문자, 보이는 글자가 없는 값 거부 (text-rules.ts)
  note: string;
}

/**
 * POST /deliveries/:did/comments (회차 의견. 시안 의견 CreateCommentDto와 같은 규칙)
 * 예: { "body": "3번 컷 색감이 조금 어두워요", "fileId": "01H..." }
 */
export class CreateDeliveryCommentDto {
  @Transform(trimString)
  @IsString()
  @IsNotEmpty()
  @MaxVisibleChars(2000) // 보이는 글자(그래핌) 기준. 코드 포인트 상한도 함께 본다 (visible-length.ts)
  @MultiLineText() // 줄바꿈·탭 외의 제어 문자, 글자 방향 제어 문자, 보이는 글자가 없는 값 거부 (text-rules.ts)
  body: string;

  /**
   * 이 회차의 특정 파일에 대한 의견이면 그 파일 id. 생략·null이면 회차 전체에 대한 의견.
   * 이 회차에 지금 있는 파일인지는 service에서 확인한다 (delivery-comment.service.ts create)
   */
  @IsOptional()
  @IsString()
  @Length(26, 26)
  fileId?: string | null;
}
