// AI 사용량 API의 요청 형식과 검증 규칙. (3차)
// 검증 방식과 데코레이터 읽는 법은 domains/auth/auth.schema.ts 상단 주석 참고.
import { Transform } from 'class-transformer';
import { toIntIfNumeric } from '../../core/common/utils/int-string';
import { IsInt, IsOptional, IsString, Length, Matches, Max, Min } from 'class-validator';
import { PaginationQuery } from '../../core/common/pagination.schema';
import { MONTH_PATTERN } from '../../core/common/utils/month';
import { MAX_IMAGES_PER_VERSION } from '../drafts/draft.schema';

/** GET /projects/:pid/drafts/estimate?imageCount=2  생성 전 예상 사용량 */
export class EstimateQuery {
  /**
   * 만들 이미지 수 (1~4, 생략하면 기본 장수). 시안 생성 요청(CreateDraftDto)과 같은 규칙.
   * 기본값은 필드 초기값이 아니라 controller에서 적용한다 (drafts.controller.ts estimate).
   * 생성 요청 DTO와 같은 방식으로 두어, 어느 쪽이든 값이 비어 들어와도 기본 장수가 쓰이게 한다
   */
  @IsOptional()
  @Transform(toIntIfNumeric) // 쿼리 값은 문자열이라 정수 표기("2")만 숫자로 바꾼 뒤 검증한다 (int-string.ts)
  @IsInt()
  @Min(1)
  @Max(MAX_IMAGES_PER_VERSION)
  imageCount?: number;

  /** 고른 AI 모델 (GET /ai-models의 id). 생략하면 기본 모델 */
  @IsOptional()
  @IsString()
  @Length(26, 26)
  modelId?: string;

  /**
   * 고쳐서 새로 만들 원본 버전 (GET /draft-versions/:vid의 id). 주면 modelId 대신 그 버전의 모델·단가·배수로 계산한다
   * (고쳐서 새로 만들기는 원본의 모델을 그대로 쓰기 때문, draft.service.ts createVersion)
   */
  @IsOptional()
  @IsString()
  @Length(26, 26)
  versionId?: string;
}

const MONTH_MESSAGE = {
  message: 'month는 YYYY-MM 형식(2000-01 ~ 9999-12)이어야 해요. 예: 2026-10',
};

/** GET /workspaces/:wid/usage?month=2026-10  (생략하면 이번 달, 한국 시간 기준) */
export class UsageQuery {
  @IsOptional()
  @Matches(MONTH_PATTERN, MONTH_MESSAGE)
  month?: string;
}

/**
 * GET /workspaces/:wid/usage/entries?month=2026-10&page=1&size=20  원장 상세 내역
 * month를 생략하면 이번 달. page·size는 PaginationQuery에서 물려받는다
 */
export class UsageEntriesQuery extends PaginationQuery {
  @IsOptional()
  @Matches(MONTH_PATTERN, MONTH_MESSAGE)
  month?: string;
}
