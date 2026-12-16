// 로컬 관리자 API(src/admin)의 요청 형식과 검증 규칙. 검증 방식은 domains/auth/auth.schema.ts 상단 주석 참고.
import { Transform } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  Matches,
  MinLength,
  ValidateIf,
} from 'class-validator';
import { InvoiceStatus, SubscriptionStatus } from '../generated/prisma/client';
import { MAX_PAGE } from '../core/common/pagination.schema';
import { DATE_PATTERN } from '../core/common/utils/month';
import { IsExistingDate } from '../core/common/utils/calendar-date';
import { toIntIfNumeric } from '../core/common/utils/int-string';
import { MultiLineText } from '../core/common/utils/text-rules';
import { trimString } from '../core/common/utils/trim-string';

/**
 * ?page=1&size=50&q=  관리자 목록 공통.
 * 공개 API의 PaginationQuery(최대 100개)를 상속하지 않는 이유: 운영자는 한 화면에서 더 많이 훑어보므로 기본 50·최대 200으로 둔다.
 * 다른 규칙(정수 표기만 받기, page 상한)은 같다 (core/common/pagination.schema.ts 주석)
 */
export class AdminPageQuery {
  @IsOptional()
  @Transform(toIntIfNumeric)
  @IsInt()
  @Min(1)
  @Max(MAX_PAGE)
  page: number = 1;

  @IsOptional()
  @Transform(toIntIfNumeric)
  @IsInt()
  @Min(1)
  @Max(200)
  size: number = 50;

  /** 검색어 (사용자: 이메일·이름·UID, 작업실: 이름·ID) */
  @IsOptional()
  @Transform(trimString)
  @IsString()
  @MaxLength(100)
  q?: string;
}

/** GET /api/share-links  active=1이면 지금 열리는 링크만 (취소·만료 아님), q = 프로젝트 이름 일부 */
export class AdminListShareLinksQuery extends AdminPageQuery {
  @IsOptional()
  @IsIn(['0', '1'])
  active?: '0' | '1';
}

export const ADMIN_USER_STATUSES = ['active', 'suspended', 'withdrawn'] as const;
export type AdminUserStatus = (typeof ADMIN_USER_STATUSES)[number];

/** GET /api/users */
export class AdminListUsersQuery extends AdminPageQuery {
  @IsOptional()
  @IsIn(ADMIN_USER_STATUSES)
  status?: AdminUserStatus;
}

/** GET /api/workspaces  deleted=1이면 휴지통(삭제된) 작업실만, 0·생략이면 살아 있는 것만 */
export class AdminListWorkspacesQuery extends AdminPageQuery {
  @IsOptional()
  @IsIn(['0', '1'])
  deleted?: '0' | '1';

  /** 대표 계정의 지금 요금제로 거르기 (FREE = 효과 있는 라이선스 없음) */
  @IsOptional()
  @IsIn(['FREE', 'PRO', 'MAX', 'ENTERPRISE'])
  plan?: 'FREE' | 'PRO' | 'MAX' | 'ENTERPRISE';

  /** 정렬: created(만든 순, 기본) · members(팀원 많은 순) · projects(프로젝트 많은 순) */
  @IsOptional()
  @IsIn(['created', 'members', 'projects'])
  sort?: 'created' | 'members' | 'projects';
}

/** GET /api/overview/series?days=7|30|90 */
export class AdminSeriesQuery {
  @IsOptional()
  @Transform(toIntIfNumeric)
  @IsIn([7, 30, 90])
  days: number = 30;
}

/** POST /api/users/:id/message  운영팀 쪽지 (사용자 알림으로 간다) */
export class AdminMessageDto {
  @Transform(trimString)
  @IsString()
  @MinLength(1, { message: '제목을 적어 주세요.' })
  @MaxLength(100)
  title: string;

  @Transform(trimString)
  @IsString()
  @MinLength(1, { message: '내용을 적어 주세요.' })
  @MaxLength(1000)
  @MultiLineText()
  body: string;
}

/**
 * POST /api/notices · PUT /api/notices/:id  사이트 공지 (관리자가 써서 사용자 홈에 띄움, domains/site-notices).
 * 글자 길이·형식만 여기서 본다. 받는 판·붙임(그림·영상·링크)·단추 주소의 모양은 site-notice.rules.ts가 정한다:
 * 붙임은 종류마다 칸이 달라 클래스 검증보다 한 함수에서 보는 편이 읽기 쉽다
 */
export class SiteNoticeDto {
  @Transform(trimString)
  @IsString()
  @MinLength(1, { message: '제목을 적어 주세요.' })
  @MaxLength(100, { message: '제목은 100자까지 쓸 수 있어요.' })
  title: string;

  @Transform(trimString)
  @IsString()
  @MinLength(1, { message: '내용을 적어 주세요.' })
  // 마크다운 .md 파일을 그대로 붙여 넣을 수 있게 넉넉히 (화면 BODY_MAX와 같다)
  @MaxLength(20000, { message: '내용은 20,000자까지 쓸 수 있어요.' })
  @MultiLineText()
  body: string;

  @IsIn(['BANNER', 'POPUP', 'BOTH', 'HOME_TAB'], {
    message: '보이는 곳(띠·창·둘 다·홈 공지 탭)을 골라 주세요.',
  })
  display: 'BANNER' | 'POPUP' | 'BOTH' | 'HOME_TAB';

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(4)
  audience?: string[];

  // 한국 날짜 YYYY-MM-DD. null·생략 = 그 쪽 제한 없음
  @IsOptional()
  @ValidateIf((_o, v) => v !== null)
  @Matches(DATE_PATTERN, { message: '시작 날짜는 YYYY-MM-DD 형식이어야 해요.' })
  @IsExistingDate()
  startsOn?: string | null;

  @IsOptional()
  @ValidateIf((_o, v) => v !== null)
  @Matches(DATE_PATTERN, { message: '끝 날짜는 YYYY-MM-DD 형식이어야 해요.' })
  @IsExistingDate()
  endsOn?: string | null;

  @IsOptional()
  @IsInt()
  @Min(-100)
  @Max(100)
  priority?: number;

  @IsOptional()
  @IsBoolean()
  dismissible?: boolean;

  @IsOptional()
  @ValidateIf((_o, v) => v !== null)
  @IsString()
  @MaxLength(30, { message: '단추 글자는 30자까지 쓸 수 있어요.' })
  ctaLabel?: string | null;

  @IsOptional()
  @ValidateIf((_o, v) => v !== null)
  @IsString()
  @MaxLength(500)
  ctaUrl?: string | null;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(6, { message: '그림·영상·링크는 6개까지 붙일 수 있어요.' })
  embeds?: unknown[];

  @IsOptional()
  @IsBoolean()
  active?: boolean;
}

/** PUT /api/emergency/:key  { on }  긴급 설정 스위치 (소유자만) */
export class AdminSwitchDto {
  @IsBoolean({ message: '켤지 끌지(on) 골라 주세요.' })
  on: boolean;

  // 왜 켜고 껐는지 (감사 기록에 남긴다). 긴급 상황에 막히지 않게 비워도 된다
  @IsOptional()
  @Transform(trimString)
  @IsString()
  @MaxLength(200)
  reason?: string;
}

/**
 * 운영자가 적는 사유·설명. OWNER에게 가는 메일에 그대로 들어가므로 CLI(src/cli/admin.ts operatorText)와 같은
 * 여러 줄 글 규칙(@MultiLineText)을 쓴다. 길이 상한은 메일 한 통에 담을 만한 정도로 둔다.
 */
export class AdminReasonDto {
  @Transform(trimString)
  @IsString()
  @MinLength(1, { message: '사유를 적어 주세요.' })
  @MaxLength(1000)
  @MultiLineText()
  reason: string;
}

/**
 * PATCH /api/users/:id/usage  { unitPriceKrw? }
 *   숫자 = 이 계정만의 장당 단가, null = 판 기본값·서버 기본값으로 되돌리기, 생략 = 그대로.
 *   범위·소수 자리는 UsageService.setUnitPrice가 본다 (CLI usage:price와 같은 검증)
 */
export class AdminUsagePlanDto {
  @IsOptional() // null도 IsOptional을 통과한다 → 서비스에 null(기본값으로)로 넘어간다
  @IsNumber()
  unitPriceKrw?: number | null;
}

/**
 * POST /api/users/:id/credits  계정 크레딧 넣기(+)·빼기(-). 예: { "amountKrw": 5000, "reason": "장애 보상" }
 * 사유는 사용자 크레딧 내역에도 보인다. 빼기는 잔액을 넘을 수 없다 (admin.service.ts adjustCredit)
 */
export class AdminCreditDto {
  @IsInt({ message: '금액은 원 단위 정수로 적어 주세요.' })
  @Min(-10_000_000)
  @Max(10_000_000)
  amountKrw: number;

  @Transform(trimString)
  @IsString()
  @MinLength(1, { message: '사유를 적어 주세요.' })
  @MaxLength(200)
  reason: string;
}

// ---------- 자동결제 구독 (admin-billing.controller.ts) ----------

/** GET /api/billing/subscriptions  status 생략 = 모든 상태 (INCOMPLETE는 관리자도 볼 수 있다: 첫 결제 실패 추적) */
export class AdminListSubscriptionsQuery extends AdminPageQuery {
  @IsOptional()
  @IsIn(Object.values(SubscriptionStatus))
  status?: SubscriptionStatus;
}

/** GET /api/billing/invoices  status 생략 = 모든 상태 */
export class AdminListInvoicesQuery extends AdminPageQuery {
  @IsOptional()
  @IsIn(Object.values(InvoiceStatus))
  status?: InvoiceStatus;
}

/**
 * POST /api/billing/invoices/:id/refund  { reason, endLicense }
 *   endLicense: true = 환불하면서 이 작업실의 효과 있는 라이선스를 지금 끝내고 구독도 끝낸다 (관리자 확인 창에서 고른다).
 *   false = 돈만 돌려준다 (불편 보상 등). 라이선스·구독은 그대로
 */
export class AdminRefundInvoiceDto extends AdminReasonDto {
  @IsBoolean({ message: '라이선스를 지금 끝낼지(endLicense) 골라 주세요.' })
  endLicense: boolean;
}
