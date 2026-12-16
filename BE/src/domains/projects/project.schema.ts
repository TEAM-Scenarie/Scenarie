// 프로젝트 API의 요청 형식과 검증 규칙. (기능 명세 C-1 ~ C-4, C-6, C-7)
// 검증 방식과 데코레이터 읽는 법은 domains/auth/auth.schema.ts 상단 주석 참고.
import { ProjectStatus } from '../../generated/prisma/client';
import { Transform } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsEnum,
  IsIn,
  IsOptional,
  IsString,
  Length,
  Matches,
  MaxLength,
  ValidateIf,
} from 'class-validator';
import { MaxCodePoints } from '../../core/common/utils/max-code-points';
import { InviteeDto } from '../invitations/invitation.schema';
import { queryBoolean } from '../../core/common/utils/query-boolean';
import { DATE_PATTERN } from '../../core/common/utils/month';
import { SingleLineText } from '../../core/common/utils/text-rules';
import { IsExistingDate } from '../../core/common/utils/calendar-date';
import { PaginationQuery } from '../../core/common/pagination.schema';

// 날짜만 (시각 없이, YYYY-MM-DD). 희망 납기는 날짜 단위라 시간대 혼동을 피하려고 시각을 받지 않는다.
// 연도는 2000~9999년만 받는다 (core/common/utils/month.ts DATE_PATTERN, 활동 기록 기간 필터와 같은 범위).
//   1900-01-01 같은 값은 서비스가 다룰 수 없는 과거라 입력 실수일 뿐이고, 같은 서비스 안에서 날짜 입력마다 받는 연도가 다르면
//   프론트가 날짜 선택기의 범위를 화면마다 따로 맞춰야 한다. 그래서 날짜를 받는 곳은 모두 같은 범위로 둔다.
const DATE_ONLY = DATE_PATTERN;

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

/** POST /workspaces/:wid/projects */
export class CreateProjectDto {
  /** 예: "핸드메이드 캔들 상세페이지 촬영" */
  @Transform(trim)
  @IsString()
  @Length(1, 200)
  @MaxCodePoints(200) // DB 컬럼과 같은 기준(코드 포인트)으로 센 상한
  @SingleLineText() // 줄바꿈·제어 문자·글자 방향 제어 문자, 보이는 글자가 없는 값 거부 (text-rules.ts)
  title: string;

  /** 광고주 상호. 예: "빛솔 캔들" */
  @Transform(trim)
  @IsString()
  @Length(1, 100)
  @MaxCodePoints(100) // DB 컬럼과 같은 기준(코드 포인트)으로 센 상한
  @SingleLineText() // 줄바꿈·제어 문자·글자 방향 제어 문자, 보이는 글자가 없는 값 거부 (text-rules.ts)
  clientName: string;

  /** 희망 납기 (YYYY-MM-DD) */
  @IsOptional()
  @Matches(DATE_ONLY, {
    message: '마감일은 YYYY-MM-DD 형식으로 입력해 주세요. 연도는 2000~9999까지 입력할 수 있어요.',
  })
  @IsExistingDate() // 2026-02-30 같은 값 차단. 모양이 틀린 값은 위 @Matches만 오류를 낸다 (calendar-date.ts)
  dueDate?: string | null;

  /** 담당 멤버의 userId 목록 (워크스페이스 멤버여야 함) */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @IsString({ each: true }) // each: 배열의 각 요소에 규칙 적용
  @Length(1, 26, { each: true }) // 요소마다 AddAssigneeDto.userId와 같은 길이 제한
  assigneeIds?: string[];
}

/** PATCH /projects/:pid  보낸 필드만 바뀐다. dueDate는 null을 보내면 지워진다 */
export class UpdateProjectDto {
  // undefined(안 보냄)만 건너뛰고 null은 막는다. 이유는 domains/users/user.schema.ts의 UpdateMeDto 참고
  @ValidateIf((_, value) => value !== undefined)
  @Transform(trim)
  @IsString()
  @Length(1, 200)
  @MaxCodePoints(200) // DB 컬럼과 같은 기준(코드 포인트)으로 센 상한
  @SingleLineText() // 줄바꿈·제어 문자·글자 방향 제어 문자, 보이는 글자가 없는 값 거부 (text-rules.ts)
  title?: string;

  @ValidateIf((_, value) => value !== undefined)
  @Transform(trim)
  @IsString()
  @Length(1, 100)
  @MaxCodePoints(100) // DB 컬럼과 같은 기준(코드 포인트)으로 센 상한
  @SingleLineText() // 줄바꿈·제어 문자·글자 방향 제어 문자, 보이는 글자가 없는 값 거부 (text-rules.ts)
  clientName?: string;

  @IsOptional()
  @Matches(DATE_ONLY, {
    message: '마감일은 YYYY-MM-DD 형식으로 입력해 주세요. 연도는 2000~9999까지 입력할 수 있어요.',
  })
  @IsExistingDate() // 2026-02-30 같은 값 차단. 모양이 틀린 값은 위 @Matches만 오류를 낸다 (calendar-date.ts)
  dueDate?: string | null;
}

/** POST /projects/:pid/status  예: { "status": "BRIEFING" } */
export class ChangeStatusDto {
  @IsEnum(ProjectStatus)
  status: ProjectStatus;
}

/** POST /projects/:pid/assignees  예: { "userId": "01JB..." } */
export class AddAssigneeDto {
  @IsString()
  @Length(1, 26)
  userId: string;
}

/**
 * POST /projects/:pid/clients/invitations  예: { "email": "client@example.com" } 또는 { "uid": "123456789" }
 * email·uid는 정확히 하나 (invitations/invitation.schema.ts InviteeDto)
 */
export class InviteClientDto extends InviteeDto {}

// 목록 정렬 옵션. 앞에 "-"가 붙으면 내림차순
export const PROJECT_SORTS = [
  'createdAt',
  '-createdAt',
  'updatedAt',
  '-updatedAt',
  'dueDate',
  '-dueDate',
  'title',
  '-title',
] as const;
export type ProjectSort = (typeof PROJECT_SORTS)[number];

/**
 * GET /workspaces/:wid/projects 쿼리스트링
 * 예: ?q=캔들&status=REVIEW&overdue=true&assigneeId=01JB...&page=1&size=20&sort=-createdAt
 * page·size는 PaginationQuery에서 물려받는다
 */
export class ListProjectsQuery extends PaginationQuery {
  /** 제목·광고주명 검색어 */
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(100)
  q?: string;

  @IsOptional()
  @IsEnum(ProjectStatus)
  status?: ProjectStatus;

  /** true면 보관된 프로젝트만, false·생략하면 보관 안 된 프로젝트만 */
  @IsOptional()
  @Transform(queryBoolean) // "true"·"false"만 바꾸고 그 밖의 값(1, TRUE 등)은 @IsBoolean이 400으로 거절 (query-boolean.ts)
  @IsBoolean()
  archived?: boolean;

  /** 납기가 이 날짜이거나 그 전인 프로젝트 (그날 포함, 납기 없는 건 제외). YYYY-MM-DD. 예: 이번 주 금요일까지 → 임박 */
  @IsOptional()
  @Matches(DATE_ONLY, {
    message:
      '마감일 검색 기준은 YYYY-MM-DD 형식으로 입력해 주세요. 연도는 2000~9999까지 입력할 수 있어요.',
  })
  @IsExistingDate() // 2026-02-30 같은 값 차단. 모양이 틀린 값은 위 @Matches만 오류를 낸다 (calendar-date.ts)
  dueBefore?: string;

  /**
   * true면 지연된 프로젝트만: 납기가 오늘(한국 날짜) 전이고, 아직 끝나지 않은(DELIVERED·CLOSED가 아닌) 건.
   * false·생략은 필터 없음. ("지연 아님"만 보는 필터는 두지 않는다)
   */
  @IsOptional()
  @Transform(queryBoolean) // "true"·"false"만 바꾸고 그 밖의 값(1, TRUE 등)은 @IsBoolean이 400으로 거절 (query-boolean.ts)
  @IsBoolean()
  overdue?: boolean;

  /**
   * true면 meta.counts { overdue, closed }를 함께 준다 (#13). 날개(FE2 Wing)가 '마감 지남'·'종료' 수를 세려고
   * 같은 목록을 size=1로 두 번 더 부르던 것을 한 요청으로 합친다. 세는 범위는 다른 거르기(q·status 등)와 관계없이
   * "보관 안 된, 내가 볼 수 있는 프로젝트 전체"다 (overdue=true&size=1, status=CLOSED&size=1의 total과 같은 값)
   */
  @IsOptional()
  @Transform(queryBoolean)
  @IsBoolean()
  counts?: boolean;

  /** 이 사람(users.public_id)이 담당자로 배정된 프로젝트만 */
  @IsOptional()
  @IsString()
  @Length(1, 26)
  assigneeId?: string;

  @IsOptional()
  @IsIn(PROJECT_SORTS)
  sort: ProjectSort = '-createdAt';
}
