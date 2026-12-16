// 초대 목록 API의 요청 형식과 검증 규칙. (워크스페이스 초대 목록·광고주 초대 목록 공통)
// 초대 발송 DTO는 경로를 가진 쪽에 있다: 워크스페이스 초대 → domains/workspaces/workspace.schema.ts,
// 광고주 초대 → domains/projects/project.schema.ts. 받는 사람(email 또는 uid) 칸은 둘이 같아 여기 InviteeDto에 둔다.
import { Transform } from 'class-transformer';
import { IsIn, IsOptional, Matches, MaxLength, ValidateIf } from 'class-validator';
import { PaginationQuery } from '../../core/common/pagination.schema';
import { IsAccountEmail } from '../../core/common/utils/account-email';
import { MaxCodePoints } from '../../core/common/utils/max-code-points';
import { IsNotReservedEmail } from '../../core/common/utils/reserved-email';
import { normalizeEmail } from '../auth/auth.schema';
import { UID_PATTERN } from '../users/uid';
import { INVITATION_STATUS_FILTERS, InvitationStatusFilter } from './invitation-rules';

/**
 * 단일 초대의 받는 사람: email 또는 uid 중 정확히 하나.
 *   { "email": "new@example.com" }  이메일로 초대 (지금까지와 같다)
 *   { "uid": "123456789" }          UID로 초대 (users/uid.ts). 그 사람의 계정 이메일로 같은 초대를 만들되, 초대한 쪽에는 이메일이 보이지 않는다
 * 둘 다 보내거나 둘 다 없으면 400 VALIDATION_FAILED. 둘 다 없음은 email 검증(필수)이, 둘 다 있음은 서비스(invitation.service.ts
 * resolveInvitee)가 막는다. 데코레이터만으로는 "다른 칸이 있으면 오류"를 한 칸에 걸 수 없어서다 (ValidateIf가 칸 전체 검증을 끈다).
 */
export class InviteeDto {
  // uid가 없으면 필수, 있으면 보냈을 때만 형식을 본다 (보냈으면 형식이 맞아도 서비스가 둘 다 보냄으로 거절)
  @ValidateIf((o: InviteeDto) => o.uid === undefined || o.email !== undefined)
  @Transform(normalizeEmail) // 계정 이메일과 같은 표기로 맞춘다 (NFKC·공백 제거·소문자, auth.schema.ts)
  // 계정으로 가입할 수 있는 주소만 받는다 (core/common/utils/account-email.ts). 가입할 수 없는 주소로 초대하면
  // 받는 사람이 수락할 계정을 만들 수 없고, 표기만 다른 주소로 초대하면 이미 멤버인지 확인에서도 걸리지 않는다
  @IsAccountEmail()
  // 가입과 같이 예약된 .invalid 도메인은 받지 않는다 (core/common/utils/reserved-email.ts).
  // 이 도메인은 메일이 가지 않고 탈퇴한 계정의 주소로만 쓰여, 이 주소로는 아무도 가입해 초대를 수락할 수 없다
  @IsNotReservedEmail()
  @MaxLength(255)
  @MaxCodePoints(255) // DB 컬럼과 같은 기준(코드 포인트)으로 센 상한
  email?: string;

  @ValidateIf((o: InviteeDto) => o.uid !== undefined)
  @Matches(UID_PATTERN, { message: 'UID는 첫 자리가 0이 아닌 9자리 숫자예요.' })
  uid?: string;
}

/**
 * GET /workspaces/:wid/invitations, GET /projects/:pid/clients/invitations 쿼리스트링
 * 예: ?status=DECLINED&page=1&size=20
 */
export class ListInvitationsQuery extends PaginationQuery {
  /**
   * PENDING(기본, 만료 전 대기 중) | ACCEPTED | DECLINED | EXPIRED(대기 중이었는데 만료됨) | REVOKED
   * 생략하면 PENDING ("대기 중 목록"). 초대 화면이 가장 자주 보는 목록이라 기본값으로 둔다.
   */
  @IsOptional()
  @IsIn(INVITATION_STATUS_FILTERS)
  status: InvitationStatusFilter = 'PENDING';
}
