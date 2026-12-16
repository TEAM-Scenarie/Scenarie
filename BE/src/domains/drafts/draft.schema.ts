// AI 시안 API의 요청 형식과 검증 규칙. (2차)
// 검증 방식과 데코레이터 읽는 법은 domains/auth/auth.schema.ts 상단 주석 참고.
import { Transform } from 'class-transformer';
import { IsInt, IsNotEmpty, IsOptional, IsString, Length, Max, Min } from 'class-validator';
import { toIntIfNumeric } from '../../core/common/utils/int-string';
import { MaxCodePoints } from '../../core/common/utils/max-code-points';
import { MaxVisibleChars } from '../../core/common/utils/visible-length';
import { MultiLineText, SingleLineText } from '../../core/common/utils/text-rules';

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

// JSON 본문의 정수 필드(imageCount·imageIndex)는 toIntIfNumeric으로 바꾼다 (core/common/utils/int-string.ts).
// @Type(() => Number)를 쓰면 ""·true/false가 0·1로 바뀌어 정수 검증을 통과한다. 이유는 그 파일 상단 주석.
// 승인에서 imageIndex를 ""로 보내면 "버전 전체 승인"이 아니라 "첫 번째 이미지 승인"으로 되돌릴 수 없게 남는다.

// 한 번에 만드는 이미지 수. 많을수록 비용·시간이 늘어서 4장으로 제한한다
export const MAX_IMAGES_PER_VERSION = 4;
// imageCount를 보내지 않았을 때 만드는 이미지 수
export const DEFAULT_IMAGE_COUNT = 2;

/** POST /projects/:pid/drafts  예: { "title": "따뜻한 자연광 방향", "instructions": "나무 테이블 위", "imageCount": 2 } */
export class CreateDraftDto {
  /** 시안 묶음 이름 (촬영 방향) */
  @Transform(trim)
  @IsString()
  @Length(1, 100)
  @MaxCodePoints(100) // DB 컬럼과 같은 기준(코드 포인트)으로 센 상한
  @SingleLineText() // 줄바꿈·제어 문자·글자 방향 제어 문자, 보이는 글자가 없는 값 거부 (text-rules.ts)
  title: string;

  /** 브리프에 더해 이번 시안에 반영할 요청 (선택) */
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxVisibleChars(1000) // 보이는 글자(그래핌) 기준. 코드 포인트 상한도 함께 본다 (visible-length.ts)
  @MultiLineText() // 줄바꿈·탭 외의 제어 문자, 글자 방향 제어 문자, 보이는 글자가 없는 값 거부 (text-rules.ts)
  instructions?: string;

  /**
   * 만들 이미지 수 (1~4, 기본 2)
   * 생략하거나 null이면 기본값을 쓴다. @IsOptional은 null도 "값 없음"으로 보고 검증을 건너뛰고,
   * 본문에 null이 오면 필드 초기값도 null로 덮이므로, 기본값은 service에서 적용한다. (draft.service.ts createDraft)
   */
  @IsOptional()
  @Transform(toIntIfNumeric) // ""·true/false를 0·1로 바꾸지 않는다 (위 toIntIfNumeric)
  @IsInt()
  @Min(1)
  @Max(MAX_IMAGES_PER_VERSION)
  imageCount?: number | null;

  /**
   * 쓸 AI 모델 (GET /ai-models의 id). 생략하면 기본 모델. 꺼졌거나 없는 모델이면 400.
   * 고쳐서 새로 만들기·다시 만들기는 고를 수 없다: 처음 버전의 모델을 그대로 쓴다 (draft.service.ts)
   */
  @IsOptional()
  @IsString()
  @Length(26, 26)
  modelId?: string;
}

/** POST /drafts/:did/versions  수정 시안 요청. 예: { "instructions": "배경을 더 밝게", "sourceVersionId": "01J..." } */
export class CreateVersionDto {
  /** 수정 지시 (필수: 무엇을 바꿀지 알아야 다시 만들 수 있다) */
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxVisibleChars(1000) // 보이는 글자(그래핌) 기준. 코드 포인트 상한도 함께 본다 (visible-length.ts)
  @MultiLineText() // 줄바꿈·탭 외의 제어 문자, 글자 방향 제어 문자, 보이는 글자가 없는 값 거부 (text-rules.ts)
  instructions: string;

  /**
   * 어느 버전을 고친 것인지. 생략하면 이 묶음에서 이미지가 만들어진(READY) 가장 최근 버전,
   * 그런 버전이 없으면 가장 최근 버전 (이때 실패·취소된 버전의 지시는 이전 방향으로 넘기지 않는다. draft.service.ts findSource)
   */
  @IsOptional()
  @IsString()
  @Length(26, 26)
  sourceVersionId?: string;

  /** 만들 이미지 수 (1~4, 기본: 원본 버전과 같게). 생략·null이면 원본 버전과 같게 (draft.service.ts createVersion) */
  @IsOptional()
  @Transform(toIntIfNumeric) // ""·true/false를 0·1로 바꾸지 않는다 (위 toIntIfNumeric)
  @IsInt()
  @Min(1)
  @Max(MAX_IMAGES_PER_VERSION)
  imageCount?: number | null;
}

/** POST /draft-versions/:vid/request-changes  광고주의 수정 요청 */
export class RequestChangesDto {
  /** 무엇을 바꿔 달라는지 (의견으로도 남는다) */
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxVisibleChars(2000) // 보이는 글자(그래핌) 기준. 코드 포인트 상한도 함께 본다 (visible-length.ts)
  @MultiLineText() // 줄바꿈·탭 외의 제어 문자, 글자 방향 제어 문자, 보이는 글자가 없는 값 거부 (text-rules.ts)
  note: string;
}

/** POST /draft-versions/:vid/approve  광고주 승인. 예: { "note": "2번째 컷으로 갑니다", "imageIndex": 1 } */
export class ApproveDto {
  /** 승인하며 남길 말 (선택) */
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxVisibleChars(2000) // 보이는 글자(그래핌) 기준. 코드 포인트 상한도 함께 본다 (visible-length.ts)
  @MultiLineText() // 줄바꿈·탭 외의 제어 문자, 글자 방향 제어 문자, 보이는 글자가 없는 값 거부 (text-rules.ts)
  note?: string;

  /**
   * 촬영 기준으로 고른 이미지 번호 (0부터, 선택). 생략·null이면 버전 전체를 승인한 것
   * 형식 범위(0~3)는 여기서, 이 버전에 실제로 있는 이미지인지는 service에서 확인한다 (draft-review.service.ts approve)
   */
  @IsOptional()
  @Transform(toIntIfNumeric) // ""·true/false를 0·1로 바꾸지 않는다 (위 toIntIfNumeric)
  @IsInt()
  @Min(0)
  @Max(MAX_IMAGES_PER_VERSION - 1)
  imageIndex?: number | null;
}

/**
 * POST /draft-versions/:vid/unapprove  MANAGER의 승인 취소. 예: { "note": "광고주 요청으로 다른 컷을 다시 검토합니다" }
 * 본문은 생략할 수 있다 (이유 없이 취소)
 */
export class UnapproveDto {
  /** 취소 이유 (선택). 활동 기록과 광고주에게 가는 알림 메일에 들어간다 */
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxVisibleChars(1000) // 보이는 글자(그래핌) 기준. 코드 포인트 상한도 함께 본다 (visible-length.ts)
  @MultiLineText() // 줄바꿈·탭 외의 제어 문자, 글자 방향 제어 문자, 보이는 글자가 없는 값 거부 (text-rules.ts)
  note?: string;
}

/** POST /draft-versions/:vid/comments */
export class CreateCommentDto {
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxVisibleChars(2000) // 보이는 글자(그래핌) 기준. 코드 포인트 상한도 함께 본다 (visible-length.ts)
  @MultiLineText() // 줄바꿈·탭 외의 제어 문자, 글자 방향 제어 문자, 보이는 글자가 없는 값 거부 (text-rules.ts)
  body: string;

  /**
   * 특정 이미지에 대한 의견이면 그 이미지 번호 (0부터). 생략·null이면 버전 전체에 대한 의견 (승인의 imageIndex와 같은 규칙).
   * 의견 응답(CommentView)도 버전 전체 의견을 null로 내려주므로, 받은 값을 그대로 다시 보내도 같은 뜻이 된다.
   * 이 버전에 실제로 있는 이미지인지는 service에서 확인한다 (draft-review.service.ts createComment)
   */
  @IsOptional()
  @Transform(toIntIfNumeric) // ""·true/false를 0·1로 바꾸지 않는다 (위 toIntIfNumeric)
  @IsInt()
  @Min(0)
  @Max(MAX_IMAGES_PER_VERSION - 1)
  imageIndex?: number | null;
}

/** 시안 목록 한 페이지 기본·최대 개수. 반복 조회(진행 상태 확인)마다 묶음 전체를 읽지 않게 나눠 준다 */
export const DRAFT_PAGE_DEFAULT = 30;
export const DRAFT_PAGE_MAX = 100;

/** GET /projects/:pid/drafts?cursor=&limit=  cursor는 앞 페이지 응답의 nextCursor를 그대로 넘긴다 */
export class DraftListQuery {
  @IsOptional()
  @IsString()
  @Length(1, 200)
  cursor?: string;

  @IsOptional()
  @Transform(toIntIfNumeric) // 쿼리 값은 문자열이라 정수 표기만 숫자로 바꾼 뒤 검증한다 (int-string.ts)
  @IsInt()
  @Min(1)
  @Max(DRAFT_PAGE_MAX)
  limit?: number;
}
