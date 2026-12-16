// 목록 API 공통 페이지 쿼리. ?page=1&size=20
// 목록 쿼리 DTO는 이 클래스를 상속(extends)해서 검색·필터 조건만 추가한다.
// 응답은 서비스가 { items, page, size, total }을 반환하면 공통 인터셉터가 { data, meta }로 바꾼다.
import { Transform } from 'class-transformer';
import { toIntIfNumeric } from './utils/int-string';
import { IsInt, IsOptional, Max, Min } from 'class-validator';

/** page 최댓값. 이유는 아래 PaginationQuery.page 주석 참고 */
export const MAX_PAGE = 100_000;

export class PaginationQuery {
  /** 1부터 시작 (최대 100000) */
  @IsOptional()
  @Transform(toIntIfNumeric) // 쿼리 값은 문자열이라 정수 표기("2")만 숫자로 바꾼 뒤 검증한다 (int-string.ts)
  @IsInt()
  @Min(1)
  // 상한을 두는 이유: page가 아주 크면(예: 1e20) (page - 1) * size가 DB의 OFFSET 범위(64비트 정수)를 넘어
  // Prisma가 쿼리를 만들지 못하고 서버 오류(500)가 난다. 그런 값은 입력 오류이므로 여기서 400으로 거절한다.
  // 100000 × 최대 size(100) = 1천만 건이라 실제로 넘길 일이 없는 페이지 수이고, 정수 계산도 정확한 범위 안이다.
  @Max(MAX_PAGE)
  page: number = 1;

  /** 한 페이지 개수 (최대 100) */
  @IsOptional()
  @Transform(toIntIfNumeric) // 쿼리 값은 문자열이라 정수 표기("2")만 숫자로 바꾼 뒤 검증한다 (int-string.ts)
  @IsInt()
  @Min(1)
  @Max(100)
  size: number = 20;
}

/** Prisma findMany의 skip/take 값 */
export const toSkipTake = (q: PaginationQuery) => ({ skip: (q.page - 1) * q.size, take: q.size });
