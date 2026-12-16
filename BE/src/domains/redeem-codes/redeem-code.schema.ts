// 코드 등록(프로모션 코드·제품 키) API의 요청 형식과 검증 규칙.
// 사용자 API(POST /me/codes)와 로컬 관리자 API(src/admin, /api/codes)가 같이 쓴다.
// 검증 방식과 데코레이터 읽는 법은 domains/auth/auth.schema.ts 상단 주석 참고.
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsDateString,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { MultiLineText } from '../../core/common/utils/text-rules';
import { trimString } from '../../core/common/utils/trim-string';
import {
  BENEFIT_LIMITS,
  BENEFIT_TYPES,
  BenefitType,
  Edition,
  EDITIONS,
  MAX_BENEFITS,
} from './benefit.rules';
import { KEY_EDITIONS, KeyEdition, PERIOD_LIMITS, PERIOD_UNITS, PeriodUnit } from './license.rules';
import { CodeKind, normalizeCode, PROMO_PATTERN } from './redeem-code.rules';

const KINDS: CodeKind[] = ['promo', 'key'];
// 검증 전에 저장 모양으로 맞춘다 (대문자, '-'·공백 없음). 문자열이 아니면 그대로 두어 @IsString이 400으로 거절한다
const toCode = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? normalizeCode(value) : value;

/**
 * POST /me/codes  코드 등록. 예: { "kind": "promo", "code": "WELCOME2026" }
 * 혜택(프로모션 코드)과 라이선스(제품 키)는 등록한 계정에 붙는다 (요금제는 계정 단위, 그 계정이 대표인 작업실 전부에 적용).
 * 여기서는 두 종류에 공통인 모양(영문·숫자 4~32자)만 보고, 종류별 길이(제품 키 25자)는 서비스가 본다
 * (class-validator로는 kind 값에 따라 규칙을 바꾸기 번거롭다. redeem-code.service.ts redeem).
 */
export class RedeemCodeDto {
  /** promo = 프로모션 코드, key = 제품 키 */
  @IsIn(KINDS, { message: 'kind는 promo 또는 key여야 해요.' })
  kind: CodeKind;

  /** 코드. 대소문자를 가리지 않고, 제품 키의 '-'는 빼고 비교한다 */
  @Transform(toCode)
  @IsString()
  @Matches(PROMO_PATTERN, { message: '코드는 영문과 숫자 4~32자예요.' })
  code: string;
}

// ---------- 로컬 관리자 API (src/admin) ----------

/** GET /api/codes  목록 거르기. 예: ?kind=key&edition=PRO&status=active&q=WELCOME */
export class AdminListCodesQuery {
  @IsOptional()
  @IsIn(KINDS)
  kind?: CodeKind;

  /** 제품 키의 판 (프로모션 코드는 판이 없어 이 값을 주면 나오지 않는다) */
  @IsOptional()
  @IsIn(EDITIONS)
  edition?: Edition;

  /** active = 지금 쓸 수 있음, disabled = 사용 중지, expired = 기한 지남, used_up = 횟수를 다 씀 */
  @IsOptional()
  @IsIn(['active', 'disabled', 'expired', 'used_up'])
  status?: 'active' | 'disabled' | 'expired' | 'used_up';

  /** 코드나 혜택 설명(note)에 들어간 글자 */
  @IsOptional()
  @Transform(trimString)
  @IsString()
  @MaxLength(100)
  q?: string;
}

/**
 * 혜택 하나 (POST /api/codes의 benefits 항목). 예: { type: 'PRICE_DISCOUNT', amount: 30, months: 3 }
 * 여기서는 칸마다의 모양만 보고, 종류에 따른 범위(할인율 ≤ 100, 무료 장수에는 기간 없음)와 같은 종류 두 번 금지는
 * 서비스가 benefit.rules.ts benefitsError로 본다 (class-validator로는 type 값에 따라 규칙을 바꾸기 번거롭다).
 */
export class AdminBenefitDto {
  @IsIn(BENEFIT_TYPES, { message: '혜택 종류를 골라 주세요.' })
  type: BenefitType;

  /** 무료 장수 · 할인율(%) · 크레딧(원). 종류별 범위는 benefitError가 본다 (여기는 가장 넓은 크레딧 범위) */
  @IsInt({ message: '혜택 숫자는 정수로 적어 주세요.' })
  @Min(1)
  @Max(BENEFIT_LIMITS.maxCreditKrw)
  amount: number;

  /** 기간(개월). PRICE_DISCOUNT만, FREE_IMAGES·CREDIT은 비운다(생략 또는 null) */
  @IsOptional()
  @IsInt({ message: '기간은 정수(개월)로 적어 주세요.' })
  @Min(1)
  @Max(BENEFIT_LIMITS.maxMonths)
  months?: number | null;
}

/**
 * 제품 키의 라이선스 기간 (POST /api/codes의 period). 예: { value: 12, unit: 'month' }, { value: 14, unit: 'day' }
 * 단위별 최대(1095일·36개월)는 서비스가 license.rules.ts periodError로 본다 (unit에 따라 범위가 달라서).
 */
export class AdminPeriodDto {
  @IsInt({ message: '기간은 정수로 적어 주세요.' })
  @Min(1)
  @Max(PERIOD_LIMITS.day)
  value: number;

  @IsIn(PERIOD_UNITS, { message: '기간 단위는 day 또는 month예요.' })
  unit: PeriodUnit;
}

/**
 * POST /api/codes  코드 만들기. 두 종류는 주는 것이 다르다 (prisma/schema.prisma RedeemCode 주석).
 *   프로모션: { kind: 'promo', code?: 'WELCOME2026', note, benefits, maxUses?, expiresAt? } — code를 비우면 서버가 10자를 뽑는다. 한 번에 1개
 *     benefits: [{ type: 'FREE_IMAGES', amount: 20 }, { type: 'CREDIT', amount: 5000 }, ...] 1~3개, 같은 종류는 한 번만
 *   제품 키: { kind: 'key', edition: 'PRO', period: { value: 12, unit: 'month' }, count: 50, note, maxUses?, expiresAt? }
 *     25자 키를 count개 뽑는다 (maxUses 기본 1). 키는 라이선스(판 + 기간)만 준다: benefits를 보내면 400
 *   edition·period는 제품 키에만 (둘 다 필수), benefits는 프로모션 코드에만 (필수). 섞어 보내면 서비스가 400으로 거절한다
 */
export class AdminCreateCodesDto {
  @IsIn(KINDS)
  kind: CodeKind;

  /** 제품 키의 판 (PRO·MAX·ENTERPRISE). 제품 키는 필수 */
  @IsOptional()
  @IsIn(KEY_EDITIONS, {
    message: '제품 키의 요금제는 PRO·MAX·ENTERPRISE 중 하나예요.',
  })
  edition?: KeyEdition;

  /** 제품 키의 라이선스 기간. 제품 키는 필수, 프로모션 코드에는 보내지 않는다 (서비스가 본다) */
  @IsOptional()
  @ValidateNested()
  @Type(() => AdminPeriodDto)
  period?: AdminPeriodDto;

  /** 프로모션 코드 글자 (선택). 제품 키에는 쓰지 않는다 (서버가 뽑는다) */
  @IsOptional()
  @Transform(toCode)
  @IsString()
  @Matches(PROMO_PATTERN, { message: '코드는 영문과 숫자 4~32자예요.' })
  code?: string;

  /** 만들 개수. 프로모션은 1만 (같은 글자의 코드는 하나뿐) */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(1000)
  count?: number;

  /** 몇 번까지 등록할 수 있는지. null·생략 = 프로모션은 제한 없음, 제품 키는 1 */
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(1_000_000)
  maxUses?: number | null;

  /** 이 시각부터 등록할 수 없다 (ISO 8601). 생략 = 기한 없음 */
  @IsOptional()
  @IsDateString({ strict: true })
  expiresAt?: string;

  /** 무엇을 주는 코드인지 (운영자가 적는 글, 등록한 사용자에게 보인다) */
  @Transform(trimString)
  @IsString()
  // 저장 칸(VARCHAR(500))이 글자(코드 포인트) 수로 세므로 보이는 글자가 아니라 길이로 막는다 (UTF-16 길이 ≥ 코드 포인트 수)
  @MaxLength(500)
  @MultiLineText() // 줄바꿈·탭 외의 제어 문자, 글자 방향 제어 문자, 보이는 글자가 없는 값 거부 (text-rules.ts)
  note: string;

  /**
   * 프로모션 코드가 주는 혜택들 (1~3개, 프로모션 코드는 필수). 제품 키에는 보내지 않는다 (서비스가 400).
   * 항목 안의 모르는 칸도 forbidNonWhitelisted로 400이 된다 (ValidateNested + Type)
   */
  @IsOptional()
  @IsArray({ message: '혜택을 하나 이상 넣어 주세요.' })
  @ArrayMaxSize(MAX_BENEFITS)
  @ValidateNested({ each: true })
  @Type(() => AdminBenefitDto)
  benefits?: AdminBenefitDto[];
}

/**
 * POST /api/workspaces/:id/license  운영자가 라이선스 켜기 (영업 계약). 예: { "edition": "PRO", "period": { "value": 12, "unit": "month" }, "note": "2026-123 계약" }
 * 제품 키 등록과 같은 규칙으로 이어 붙이거나 바꾼다 (redeem-code.service.ts adminGrantLicense)
 */
export class AdminGrantLicenseDto {
  @IsIn(KEY_EDITIONS, { message: '요금제는 PRO·MAX·ENTERPRISE 중 하나예요.' })
  edition: KeyEdition;

  @ValidateNested()
  @Type(() => AdminPeriodDto)
  period: AdminPeriodDto;

  /** 메모 (계약 번호 등, 운영자 화면에만 보인다). 비워도 된다 */
  @IsOptional()
  @Transform(trimString)
  @IsString()
  @MaxLength(500)
  @MultiLineText()
  note?: string;
}

/** POST /api/codes/delete  코드 여러 개 지우기 (아무도 등록하지 않은 것만). 예: { "codes": ["ABCDE-…", "WELCOME2026"] } */
export class AdminDeleteCodesDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(200)
  @IsString({ each: true })
  @MaxLength(40, { each: true })
  codes: string[];
}

/** PATCH /api/codes/:code  사용 중지·다시 켜기. 예: { "disabled": true } */
export class AdminToggleCodeDto {
  @IsIn([true, false])
  disabled: boolean;
}
