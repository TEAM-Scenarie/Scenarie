// 견적서 요청 본문 (PUT /projects/:pid/quote). 금액·합계는 받지 않는다: 서버가 계산한다 (quote.rules.ts)
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';
import { trimString } from '../../core/common/utils/trim-string';
import { MultiLineText, SingleLineText } from '../../core/common/utils/text-rules';

export class QuoteItemDto {
  @Transform(trimString)
  @IsString()
  @MinLength(1, { message: '항목 이름을 적어 주세요.' })
  @MaxLength(100)
  @SingleLineText()
  name: string;

  @IsInt({ message: '수량은 정수로 적어 주세요.' })
  @Min(1)
  @Max(100_000)
  qty: number;

  // 원 단위. 소수는 받지 않는다 (견적서는 원 단위로 주고받는다)
  @IsInt({ message: '단가는 원 단위 정수로 적어 주세요.' })
  @Min(0)
  @Max(10_000_000_000)
  unitPriceKrw: number;
}

export class SaveQuoteDto {
  @Transform(trimString)
  @IsString()
  @MinLength(1, { message: '견적서 제목을 적어 주세요.' })
  @MaxLength(200)
  @SingleLineText()
  title: string;

  @IsArray()
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => QuoteItemDto)
  items: QuoteItemDto[];

  @IsOptional()
  @Transform(trimString)
  @IsString()
  @MaxLength(2000)
  @MultiLineText()
  note?: string | null;

  @IsBoolean()
  vatIncluded: boolean;
}
