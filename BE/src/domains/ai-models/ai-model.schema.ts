// AI 모델 목록 관리자 API의 요청 형식 (src/admin/admin-plans.controller.ts). 단가 범위·소수 자리는 서비스가 요금제 단가와 같은 함수로 본다
import { Transform } from 'class-transformer';
import {
  IsBoolean,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  Length,
  Max,
  Min,
  ValidateIf,
} from 'class-validator';
import { SingleLineText } from '../../core/common/utils/text-rules';

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

/** POST /api/ai-models  예: { "model": "openai/gpt-image-2.6-flare", "label": "GPT 이미지 2.6", "unitPriceKrw": 120 } */
export class AdminCreateAiModelDto {
  /** 공급사 모델 이름 (AI_BASE_URL에 그대로 보낸다) */
  @Transform(trim)
  @IsString()
  @Length(1, 100)
  @SingleLineText()
  model: string;

  /** 팀원이 고를 때 보이는 이름 */
  @Transform(trim)
  @IsString()
  @Length(1, 40)
  @SingleLineText()
  label: string;

  // 빈 값·null = 설명 없음 (서비스가 null로 저장). 글자가 있을 때만 한 줄 글 규칙을 본다
  @ValidateIf((_, v) => typeof v === 'string' && v.trim() !== '')
  @Transform(trim)
  @IsString()
  @Length(0, 200)
  @SingleLineText()
  description?: string | null;

  /** 장당 단가 (원). null·생략 = 요금제 단가 */
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @IsNumber({}, { message: '단가는 숫자로 적어 주세요.' })
  unitPriceKrw?: number | null;

  /** 기준 단가 (원). 단가를 비워 두면 이 금액으로 청구한다. null·생략 = 없음 (요금제 단가) */
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @IsNumber({}, { message: '기준 단가는 숫자로 적어 주세요.' })
  listPriceKrw?: number | null;

  @IsOptional()
  @IsBoolean()
  enabled?: boolean;

  /** 고르지 않았을 때 쓰는 모델로 정한다 (다른 모델의 기본 표시는 꺼진다) */
  @IsOptional()
  @IsBoolean()
  isDefault?: boolean;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(1000)
  sortOrder?: number;
}

/** PATCH /api/ai-models/:id  보낸 칸만 바꾼다 (모델 이름도 바꿀 수 있다: 공급사가 이름을 바꾼 경우) */
export class AdminUpdateAiModelDto {
  @IsOptional()
  @Transform(trim)
  @IsString()
  @Length(1, 100)
  @SingleLineText()
  model?: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @Length(1, 40)
  @SingleLineText()
  label?: string;

  // 빈 값·null = 설명 없음 (서비스가 null로 저장). 글자가 있을 때만 한 줄 글 규칙을 본다
  @ValidateIf((_, v) => typeof v === 'string' && v.trim() !== '')
  @Transform(trim)
  @IsString()
  @Length(0, 200)
  @SingleLineText()
  description?: string | null;

  @ValidateIf((_, v) => v !== null && v !== undefined)
  @IsNumber({}, { message: '단가는 숫자로 적어 주세요.' })
  unitPriceKrw?: number | null;

  /** 기준 단가 (원). 단가를 비워 두면 이 금액으로 청구한다. null·생략 = 없음 (요금제 단가) */
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @IsNumber({}, { message: '기준 단가는 숫자로 적어 주세요.' })
  listPriceKrw?: number | null;

  @IsOptional()
  @IsBoolean()
  enabled?: boolean;

  @IsOptional()
  @IsBoolean()
  isDefault?: boolean;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(1000)
  sortOrder?: number;
}
