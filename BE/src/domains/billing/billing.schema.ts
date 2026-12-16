// 자동결제 구독 API의 요청 형식 (관리자 API의 것은 src/admin/admin.schema.ts). 검증 방식은 domains/auth/auth.schema.ts 상단 주석 참고.
import { Transform } from 'class-transformer';
import { IsIn, IsOptional, IsString, Matches, MaxLength, MinLength } from 'class-validator';
import { trimString } from '../../core/common/utils/trim-string';

/**
 * POST /workspaces/:wid/billing/subscribe · /billing/card  { authKey, customerKey }
 *   카드 등록 창(토스 SDK requestBillingAuth)이 successUrl로 돌려준 두 값. 가짜 결제(mock)는 화면이 'mock-…'을 지어 보낸다.
 *   authKey는 결제사가 정한 모양이라 길이·글자만 넓게 본다 (줄바꿈·공백이 섞인 값은 결제사로 보내지 않는다)
 */
export class BillingAuthDto {
  @Transform(trimString)
  @IsString()
  @MinLength(1, { message: '카드 등록 결과(authKey)가 없어요. 카드를 다시 등록해 주세요.' })
  @MaxLength(300)
  @Matches(/^[\x21-\x7e]+$/, { message: '카드 등록 결과(authKey)가 올바르지 않아요.' })
  authKey: string;

  @Transform(trimString)
  @IsString()
  @MinLength(2)
  @MaxLength(64)
  @Matches(/^[A-Za-z0-9\-_=.@]+$/, { message: '결제 구매자 키가 올바르지 않아요.' })
  customerKey: string;

  // 구독할 판 (구독 시작에만 쓴다, 카드 바꾸기는 무시). 생략 = PRO. MAX는 PRO의 윗판이라 같은 방식으로 카드 결제한다
  @IsOptional()
  @IsIn(['PRO', 'MAX'], { message: '구독할 수 있는 요금제는 PRO·MAX예요.' })
  edition?: 'PRO' | 'MAX';
}

/**
 * POST /me/billing/plan  { edition }  구독 중인 판 바꾸기 (PRO ↔ MAX).
 *   다음 결제일부터 새 판·새 가격으로 결제하고 라이선스도 그때 바뀐다. 이번 기간은 낸 판 그대로 (일할 계산·차액 결제를 하지 않는다)
 */
export class BillingPlanDto {
  @IsIn(['PRO', 'MAX'], { message: '바꿀 수 있는 요금제는 PRO·MAX예요.' })
  edition: 'PRO' | 'MAX';
}
