// 요금제(판별 단가·월 가격·기본 제공 크레딧) 관리자 API의 요청 형식. (src/admin/admin-plans.controller.ts)
import { IsIn, IsInt, IsNumber, Max, Min, ValidateIf } from 'class-validator';
import { CREATE_LIMIT_RANGE, PLAN_EDITIONS, PlanEdition } from './plan.rules';

/**
 * PUT /api/plans/price  판 하나의 월 구독 가격. 예: { "edition": "PRO", "monthlyPriceKrw": 19000 }
 *   숫자 = 그 판의 월 가격(원, 정수), null = 팔지 않음. 지금은 PRO만 (plan.rules.ts SELF_SERVE_EDITIONS, 다른 판은 400).
 *   단가(AdminPutPlanDto)와 나눈 이유: 바꿀 수 있는 역할이 다르다 (가격 = 재무, 단가 = 운영, admin-policy.ts 표)
 */
export class AdminPutPlanPriceDto {
  @IsIn(PLAN_EDITIONS, { message: '요금제는 FREE·PRO·MAX·ENTERPRISE 중 하나예요.' })
  edition: PlanEdition;

  @ValidateIf((_, v) => v !== null) // null = 팔지 않음
  @IsNumber({}, { message: '월 가격은 숫자로 적어 주세요.' })
  monthlyPriceKrw: number | null;
}

/** 한 주 무료 크레딧 상한 (원). .env FREE_WEEKLY_CREDIT_KRW 검사와 같은 값 */
export const MAX_WEEKLY_CREDIT_KRW = 10_000_000;

/**
 * PUT /api/users/:id/weekly-credit (계정 하나)
 *   한 주 무료 크레딧(원, 정수). 예: { "weeklyCreditKrw": 3000 }. 0 = 주지 않음, null = 다음 단계 값을 따름
 *   (계정 → 지금 판 → FREE만 서버 기본값 .env FREE_WEEKLY_CREDIT_KRW, usage.service.ts weeklyLimit).
 *   돈이라 월 가격과 같은 역할(재무·소유자)만 바꾼다 (admin-policy.ts)
 */
export class AdminWeeklyCreditDto {
  @ValidateIf((_, v) => v !== null) // null = 정하지 않음
  @IsInt({ message: '주간 크레딧은 원 단위 정수로 적어 주세요.' })
  @Min(0, { message: '주간 크레딧은 0원 이상이에요.' })
  @Max(MAX_WEEKLY_CREDIT_KRW, { message: '주간 크레딧은 10,000,000원까지 정할 수 있어요.' })
  weeklyCreditKrw: number | null;
}

/**
 * PUT /api/plans/weekly-credit  판 하나의 기본 제공 크레딧(원/주). 예: { "edition": "PRO", "weeklyCreditKrw": 10000 }
 *   null = 없음 (FREE만 서버 기본값 .env FREE_WEEKLY_CREDIT_KRW). 재무·소유자 (월 가격과 같은 이유: 돈)
 */
export class AdminPutPlanWeeklyCreditDto extends AdminWeeklyCreditDto {
  @IsIn(PLAN_EDITIONS, { message: '요금제는 FREE·PRO·MAX·ENTERPRISE 중 하나예요.' })
  edition: PlanEdition;
}

/**
 * PUT /api/plans/limits  판 하나의 만들기 한도. 예: { "edition": "FREE", "maxWorkspaces": 1, "maxProjectsPerWorkspace": 2 }
 *   null = 제한 없음. 두 칸을 함께 보낸다 (관리자 화면은 판 열의 '저장' 하나로 같이 저장).
 *   운영 정책이자 판매 조건이라 월 가격·크레딧과 같은 역할(재무·소유자)만 바꾼다 (admin-policy.ts planPrice)
 */
export class AdminPutPlanLimitsDto {
  @IsIn(PLAN_EDITIONS, { message: '요금제는 FREE·PRO·MAX·ENTERPRISE 중 하나예요.' })
  edition: PlanEdition;

  @ValidateIf((_, v) => v !== null) // null = 제한 없음
  @IsInt({ message: '작업실 수는 정수로 적어 주세요.' })
  @Min(CREATE_LIMIT_RANGE.min, {
    message: '작업실 수는 1개 이상이에요. 제한이 없으면 비워 두세요.',
  })
  @Max(CREATE_LIMIT_RANGE.max, { message: '작업실 수는 10,000개까지 정할 수 있어요.' })
  maxWorkspaces: number | null;

  @ValidateIf((_, v) => v !== null)
  @IsInt({ message: '프로젝트 수는 정수로 적어 주세요.' })
  @Min(CREATE_LIMIT_RANGE.min, {
    message: '프로젝트 수는 1개 이상이에요. 제한이 없으면 비워 두세요.',
  })
  @Max(CREATE_LIMIT_RANGE.max, { message: '프로젝트 수는 10,000개까지 정할 수 있어요.' })
  maxProjectsPerWorkspace: number | null;

  // 생략하면 지금 값을 그대로 둔다 (작업실·프로젝트 수만 보내는 요청). null = 제한 없음
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @IsInt({ message: '자료 수는 정수로 적어 주세요.' })
  @Min(CREATE_LIMIT_RANGE.min, {
    message: '자료 수는 1개 이상이에요. 제한이 없으면 비워 두세요.',
  })
  @Max(CREATE_LIMIT_RANGE.max, { message: '자료 수는 10,000개까지 정할 수 있어요.' })
  maxFilesPerProject?: number | null;
}
