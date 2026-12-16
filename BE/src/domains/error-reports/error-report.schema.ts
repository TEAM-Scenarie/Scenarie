import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsObject, IsOptional, IsString, MinLength } from 'class-validator';

/**
 * POST /client-errors 본문. 화면에서 난 오류 하나.
 * 글자 수는 여기서 거절하지 않고 서버가 잘라서 저장한다 (error-scrub.ts ERROR_LIMITS).
 * 오류 보고를 거절하면 화면은 다시 보낼 방법이 없고 그 오류는 영영 모른다. 대신 본문 전체를 8KB로 묶는다 (컨트롤러).
 */
export class ClientErrorDto {
  /** 오류 메시지 (Error.message) */
  @ApiProperty()
  @IsString()
  @MinLength(1)
  message!: string;

  /** 스택 (Error.stack). 앞 4,000자만 저장 */
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  stack?: string;

  /** 오류가 난 화면 주소 (location.href). 쿼리·# 뒤는 저장하지 않는다 */
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  url?: string;

  /** 화면 판 (빌드 번호 등). 어느 배포에서 난 오류인지 가르는 데 쓴다 */
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  release?: string;

  /**
   * 상황 정보: 오류 이름·종류·화면 조각 오류 여부·쿼리 이름·직전 화면 3개·화면 크기·온라인 여부·화면을 연 뒤 지난 시간.
   * 형식은 서버가 칸마다 골라 다듬는다 (error-scrub.ts cleanContext). 모르는 칸은 버린다
   */
  @ApiPropertyOptional({ type: 'object', additionalProperties: true })
  @IsOptional()
  @IsObject()
  context?: Record<string, unknown>;
}
