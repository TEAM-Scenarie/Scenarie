// 워크스페이스·멤버·초대 API의 요청 형식과 검증 규칙.
// 검증 방식과 데코레이터 읽는 법은 domains/auth/auth.schema.ts 상단 주석 참고.
import { BusinessType } from '../../generated/prisma/client';
import { Transform } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsEnum,
  IsIn,
  IsInt,
  IsISO8601,
  IsString,
  Length,
  Max,
  Min,
  MinLength,
  ValidateIf,
} from 'class-validator';
import { MaxCodePoints } from '../../core/common/utils/max-code-points';
import { SingleLineText } from '../../core/common/utils/text-rules';
import { InviteeDto } from '../invitations/invitation.schema';
import { BULK_INVITE_MAX } from '../invitations/invitation-rules';
import { WORKSPACE_NOTIFY_LEVELS, WorkspaceNotifyLevel } from '../users/preferences';

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

/** POST /workspaces  예: { "name": "빛나는 스튜디오", "businessType": "STUDIO" } */
export class CreateWorkspaceDto {
  @Transform(trim)
  @IsString()
  @Length(1, 100) // workspaces.name 컬럼 길이
  @MaxCodePoints(100) // DB 컬럼과 같은 기준(코드 포인트)으로 센 상한
  @SingleLineText() // 줄바꿈·제어 문자·글자 방향 제어 문자, 보이는 글자가 없는 값 거부 (text-rules.ts)
  name: string;

  /** FREELANCER(프리랜서) | STUDIO(1인·소규모 프로덕션) | AGENCY(제작사) */
  @IsEnum(BusinessType)
  businessType: BusinessType;
}

/** PATCH /workspaces/:wid  보낸 필드만 바뀐다 */
export class UpdateWorkspaceDto {
  // undefined(안 보냄)만 건너뛰고 null은 막는다. 이유는 domains/users/user.schema.ts의 UpdateMeDto 참고
  @ValidateIf((_, value) => value !== undefined)
  @Transform(trim)
  @IsString()
  @Length(1, 100)
  @MaxCodePoints(100) // DB 컬럼과 같은 기준(코드 포인트)으로 센 상한
  @SingleLineText() // 줄바꿈·제어 문자·글자 방향 제어 문자, 보이는 글자가 없는 값 거부 (text-rules.ts)
  name?: string;

  @ValidateIf((_, value) => value !== undefined)
  @IsEnum(BusinessType)
  businessType?: BusinessType;
}

// 역할 변경으로 줄 수 있는 역할. OWNER는 줄 수 없다 (OWNER 넘기기 POST /workspaces/:wid/transfer-ownership 전용)
const ASSIGNABLE_ROLES = ['MANAGER', 'MEMBER'] as const;

/** PATCH /workspaces/:wid/members/:uid  예: { "role": "MANAGER" } */
export class UpdateMemberRoleDto {
  /**
   * MANAGER | MEMBER
   * [OWNER를 받지 않는 이유]
   *   OWNER를 넘기는 길은 transfer-ownership 하나로 둔다. 그 API는 "받는 사람이 OWNER가 됨"과 "내 역할 바꿈"을
   *   한 번에 처리하고, 받는 계정이 활동 중인지(정지·탈퇴가 아닌지)도 잠근 뒤 확인한다.
   *   역할 변경으로도 OWNER를 줄 수 있으면 그 확인 없이 정지된 계정에 OWNER가 생기거나, 두 번 나눠 부르다 중간에 멈춰
   *   OWNER가 2명으로 남는다. 다른 OWNER를 MANAGER·MEMBER로 내리는 것은 그대로 된다 (마지막 OWNER면 409 LAST_OWNER).
   */
  @IsIn(ASSIGNABLE_ROLES, {
    message: 'role은 MANAGER, MEMBER 중 하나여야 해요. OWNER는 OWNER 넘기기로 바꿔요.',
  })
  role: (typeof ASSIGNABLE_ROLES)[number];
}

// 초대로 줄 수 있는 역할. OWNER는 초대로 줄 수 없고, 가입 후 기존 OWNER가 역할 변경으로 넘긴다
const INVITABLE_ROLES = ['MANAGER', 'MEMBER'] as const;

/**
 * POST /workspaces/:wid/invitations
 * 예: { "email": "new@example.com", "role": "MEMBER" } 또는 { "uid": "123456789", "role": "MEMBER" }
 * email·uid는 정확히 하나 (invitations/invitation.schema.ts InviteeDto)
 */
export class CreateWorkspaceInvitationDto extends InviteeDto {
  /** MANAGER | MEMBER */
  @IsIn(INVITABLE_ROLES, { message: 'role은 MANAGER 또는 MEMBER여야 해요.' })
  role: (typeof INVITABLE_ROLES)[number];
}

/**
 * POST /workspaces/:wid/invitations/bulk
 * 예: { "emails": ["a@example.com", "b@example.com"], "role": "MEMBER" }
 *
 * 항목은 여기서 검사하지 않는다. 하나가 틀려도 요청 전체를 400으로 거절하지 않고,
 * 그 항목만 결과에 INVALID_EMAIL로 돌려준다 (domains/invitations/invitation-rules.ts의 normalizeBulkEmails).
 * 이메일 형식이 틀린 경우뿐 아니라 문자열이 아닌 값(null·숫자 등)·320자를 넘는 문자열도 같다.
 * 여기서는 "배열이고 개수가 1~20개"인지만 본다. 항목 수 상한이 있어 한 요청에서 검사할 양은 정해져 있다.
 */
export class BulkWorkspaceInvitationDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(BULK_INVITE_MAX)
  emails: unknown[];

  /** MANAGER | MEMBER. 모든 이메일에 같은 역할로 초대한다 */
  @IsIn(INVITABLE_ROLES, { message: 'role은 MANAGER 또는 MEMBER여야 해요.' })
  role: (typeof INVITABLE_ROLES)[number];
}

/** OWNER를 넘긴 뒤 내 처리: MANAGER·MEMBER로 남기 또는 워크스페이스에서 나가기 */
const AFTER_TRANSFER_OPTIONS = ['MANAGER', 'MEMBER', 'LEAVE'] as const;
type AfterTransfer = (typeof AFTER_TRANSFER_OPTIONS)[number];

/**
 * POST /workspaces/:wid/transfer-ownership
 * 예: { "userId": "01JB...", "myNextRole": "MANAGER" }
 */
export class TransferOwnershipDto {
  /** 새 OWNER가 될 멤버의 users.public_id (멤버 목록의 userId) */
  @IsString()
  @Length(1, 26)
  userId: string;

  /**
   * 넘긴 뒤 내 역할. MANAGER(기본) | MEMBER | LEAVE(워크스페이스에서 나가기)
   * 기본값이 MANAGER인 이유: 넘긴 직후에도 팀 관리(초대 등)를 이어서 할 수 있는, 가장 덜 놀라운 결과라서
   *
   * [@IsOptional 대신 @ValidateIf를 쓰는 이유]
   *   @IsOptional은 null도 "안 보냄"으로 보고 검사를 건너뛰는데, 변환 단계에서는 null이 그대로 들어가 기본값을 덮어쓴다.
   *   그러면 서비스까지 null이 내려가 역할을 null로 저장하려다 DB 검증 오류(500)가 난다.
   *   undefined(안 보냄)일 때만 건너뛰어 기본값 MANAGER를 쓰고, null은 다른 잘못된 값처럼 400으로 거절한다.
   *   (UpdateWorkspaceDto와 같은 규칙)
   */
  @ValidateIf((_, value) => value !== undefined)
  @IsIn(AFTER_TRANSFER_OPTIONS, {
    message: 'myNextRole은 MANAGER, MEMBER, LEAVE 중 하나여야 해요.',
  })
  myNextRole: AfterTransfer = 'MANAGER';
}

// ---------- 팀 역할 (꾸밈용, 권한과 관계없음. team-role.service.ts) ----------

/**
 * 팀 역할에 고를 수 있는 색. 이 목록 밖의 값은 400
 * [아무 색이나 받지 않는 이유]
 *   역할 색은 팀원 이름 옆 글자·점 색으로 쓰인다. 아무 hex나 받으면 밝은 배경에서 안 보이는 색(흰색 등)이 생기고,
 *   화면이 라이트·다크 두 가지라 양쪽에서 읽히는지 서버가 판단할 수 없다. 양쪽에서 읽히는 색만 골라 둔다.
 *   소문자 '#rrggbb'로만 받는다 (DB에 같은 표기로 남겨 프론트가 그대로 비교·표시하도록)
 */
export const TEAM_ROLE_COLORS = [
  '#e5484d', // 빨강
  '#f76b15', // 주황
  '#ffb224', // 노랑
  '#30a46c', // 초록
  '#12a594', // 청록
  '#0090ff', // 파랑
  '#3e63dd', // 남색
  '#8e4ec6', // 보라
  '#d6409f', // 분홍
  '#8b8d98', // 회색
] as const;

/** 작업실 하나에 만들 수 있는 팀 역할 수. 넘기면 409 TEAM_ROLE_LIMIT_EXCEEDED */
export const TEAM_ROLE_MAX = 30;

const colorMessage = `color는 ${TEAM_ROLE_COLORS.join(', ')} 중 하나여야 해요.`;

/** POST /workspaces/:wid/team-roles  예: { "name": "촬영 감독", "color": "#0090ff" } */
export class CreateTeamRoleDto {
  @Transform(trim)
  @IsString()
  @MinLength(1)
  @MaxCodePoints(20) // team_roles.name 컬럼 길이 (MySQL VARCHAR는 코드 포인트로 센다)
  @SingleLineText() // 줄바꿈·제어 문자·글자 방향 제어 문자, 보이는 글자가 없는 값 거부 (text-rules.ts)
  name: string;

  @IsIn(TEAM_ROLE_COLORS, { message: colorMessage })
  color: string;
}

/** PATCH /workspaces/:wid/team-roles/:rid  보낸 필드만 바뀐다 */
export class UpdateTeamRoleDto {
  // undefined(안 보냄)만 건너뛰고 null은 막는다. 이유는 UpdateWorkspaceDto와 같다
  @ValidateIf((_, value) => value !== undefined)
  @Transform(trim)
  @IsString()
  @MinLength(1)
  @MaxCodePoints(20)
  @SingleLineText()
  name?: string;

  @ValidateIf((_, value) => value !== undefined)
  @IsIn(TEAM_ROLE_COLORS, { message: colorMessage })
  color?: string;

  /** 옮길 자리 (0부터). 목록 길이보다 크면 맨 뒤로 간다. 나머지 역할은 한 칸씩 밀린다 */
  @ValidateIf((_, value) => value !== undefined)
  @IsInt()
  @Min(0)
  @Max(TEAM_ROLE_MAX)
  position?: number;
}

/** PUT /workspaces/:wid/members/:uid/team-roles  예: { "roleIds": ["01JB...", "01JC..."] }, 모두 빼기는 [] */
export class SetMemberTeamRolesDto {
  @IsArray()
  @ArrayMaxSize(TEAM_ROLE_MAX)
  @IsString({ each: true })
  @Length(26, 26, { each: true }) // team_roles.public_id
  roleIds: string[];
}

// ---------- 초대 링크·차단·알림 단계 ----------

/** POST /workspaces/:wid/invite-links  예: { "expiresAt": "2026-12-01T00:00:00Z", "maxUses": 10 } (둘 다 생략 = 기한·횟수 제한 없음) */
export class CreateInviteLinkDto {
  @ValidateIf((_, v) => v !== undefined && v !== null)
  @IsISO8601({}, { message: 'expiresAt은 날짜·시각(ISO 8601)이어야 해요.' })
  expiresAt?: string | null;

  @ValidateIf((_, v) => v !== undefined && v !== null)
  @IsInt()
  @Min(1)
  @Max(1000)
  maxUses?: number | null;
}

/** POST /workspaces/:wid/bans  예: { "userId": "01J...", "reason": "광고 도배" } */
export class BanMemberDto {
  /** 차단할 멤버의 users.public_id */
  @IsString()
  @Length(1, 26)
  userId: string;

  /** 차단 이유 (관리자만 본다, 200자까지). 생략·빈 문자열이면 없음 */
  @ValidateIf((_, v) => v !== undefined && v !== null)
  @Transform(trim)
  @IsString()
  @MaxCodePoints(200)
  reason?: string | null;
}

/** PUT /workspaces/:wid/notification-setting  { "level": "ALL" | "MENTIONS" | "MUTE" } */
export class WorkspaceNotifyDto {
  @IsIn(WORKSPACE_NOTIFY_LEVELS, { message: 'level은 ALL, MENTIONS, MUTE 중 하나여야 해요.' })
  level: WorkspaceNotifyLevel;
}
