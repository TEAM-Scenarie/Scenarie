// 코드 등록·내 요금제 API (/me/codes, /me/license, /me/benefits). 내 설정 > '요금제와 결제'·'코드 등록' 화면(FE2 settings)이 부른다.
// 경로가 /me 아래인 이유: 요금제(라이선스·코드 혜택)는 계정 단위라 대상이 항상 "토큰의 주인 = 나"다 (me.controller.ts 상단 주석과 같은 이유).
// 같은 'me' 접두사를 쓰지만 기능이 달라 컨트롤러를 따로 둔다 (Nest는 같은 접두사의 컨트롤러 여러 개를 허용한다).
//
// 코드를 만들고 관리하는 API는 여기가 아니라 로컬 관리자 서버(src/admin)에만 있다. 공개 API 라우트에는 없다.
// 작업실에 적용되는 판(= 대표의 요금제)은 멤버 누구나 GET /workspaces/:wid/license로 본다 (아래 WorkspaceLicenseController).
import { Body, Controller, Get, Param, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { CurrentUser } from '../../core/common/decorators/current-user.decorator';
import { AuthUser } from '../../core/common/types/auth-user';
import { RedeemCodeDto } from './redeem-code.schema';
import {
  AccountLicenseView,
  GrantView,
  RedeemCodeService,
  RedeemedCodeView,
  WorkspaceLicenseView,
} from './redeem-code.service';

// @Public()이 없으므로 로그인 필수 (전역 JwtAuthGuard)
@ApiTags('me')
@ApiBearerAuth()
@Controller('me/codes')
export class RedeemCodesController {
  constructor(private readonly codes: RedeemCodeService) {}

  /**
   * 코드 등록 (내 계정에) { kind, code } → 201 { code, kind, edition, period, note, benefits, license, endsAt, redeemedAt }
   *   프로모션 코드는 benefits(혜택), 제품 키는 license({ edition, endsAt }, 등록 직후 계정 라이선스)가 채워진다
   * 실패: 400 VALIDATION_FAILED · 400 INVALID_CODE · 409 CODE_ALREADY_REDEEMED · 409 CODE_USED_UP ·
   *       409 LICENSE_ACTIVE · 429 TOO_MANY_REQUESTS
   * 같은 코드를 두 번 보내도 두 번 등록되지 않으므로(UNIQUE) Idempotency-Key는 받지 않는다
   */
  @Post()
  redeem(@CurrentUser() user: AuthUser, @Body() dto: RedeemCodeDto): Promise<RedeemedCodeView> {
    return this.codes.redeem(user.id, dto);
  }

  /** 내가 등록한 코드 (최근 순) */
  @Get()
  list(@CurrentUser() user: AuthUser): Promise<RedeemedCodeView[]> {
    return this.codes.listMine(user.id);
  }
}

@ApiTags('me')
@ApiBearerAuth()
@Controller('me')
export class MyPlanController {
  constructor(private readonly codes: RedeemCodeService) {}

  /**
   * 내 계정 라이선스 (내가 대표인 작업실 전부에 적용)
   * 성공 200: { current: { edition, startsAt, endsAt, active } | null, history: [...] }
   *   current: 지금 효과 있는 라이선스(active: true), 없으면 마지막으로 끝난 것(active: false), 받은 적이 없으면 null
   */
  @Get('license')
  license(@CurrentUser() user: AuthUser): Promise<AccountLicenseView> {
    return this.codes.myLicense(user.id);
  }

  /**
   * 내 계정이 받은 혜택 (최근 순, 끝난 것·거둔 것 포함)
   * 성공 200: [{ id, type, amount, months, label, remaining, startsAt, endsAt, revokedAt, status, code, redeemedAt, redeemedBy }]
   */
  @Get('benefits')
  benefits(@CurrentUser() user: AuthUser): Promise<GrantView[]> {
    return this.codes.myBenefits(user.id);
  }
}

@ApiTags('workspaces')
@ApiBearerAuth()
@Controller('workspaces/:wid/license')
export class WorkspaceLicenseController {
  constructor(private readonly codes: RedeemCodeService) {}

  /**
   * 이 작업실에 적용되는 판 = 대표의 계정 라이선스 [권한] MEMBER 이상
   * 성공 200: { current: { edition, startsAt, endsAt, active } | null, owner: { userId, name }, mine }
   * 실패: 404 NOT_FOUND (멤버가 아님)
   */
  @Get()
  get(@CurrentUser() user: AuthUser, @Param('wid') wid: string): Promise<WorkspaceLicenseView> {
    return this.codes.workspaceLicense(user.id, wid);
  }
}
