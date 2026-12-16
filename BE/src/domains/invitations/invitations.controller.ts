// 메일 링크로 들어온 초대 API. (기능 명세 B-4, C-6)
// :token = 초대 메일 링크 {APP_WEB_URL}/invitations/<token> 의 token
//
// [프론트 흐름]
//   1) 링크 접속 → GET /invitations/:token (로그인 불필요) → 초대 정보 화면
//   2) 로그인 안 되어 있으면 로그인·가입 화면으로 보냈다가 돌아온다
//      (초대받은 이메일로 가입해야 한다. 조회 응답의 email을 가입 폼에 미리 채워주면 좋다)
//   3) POST /invitations/:token/accept → 응답의 workspaceId(또는 projectId) 화면으로 이동
//
// 로그인 후 목록에서 수락하는 길(/me/invitations)은 domains/users/me.controller.ts에 있다.
import { Controller, Get, HttpCode, HttpStatus, Param, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { CurrentUser } from '../../core/common/decorators/current-user.decorator';
import { Public } from '../../core/common/decorators/public.decorator';
import { AuthUser } from '../../core/common/types/auth-user';
import { InvitationView } from './invitation.model';
import { AcceptResult, InvitationService } from './invitation.service';

@ApiTags('invitations')
@Controller('invitations')
export class InvitationsController {
  constructor(private readonly invitations: InvitationService) {}

  /**
   * 초대 정보 조회 (워크스페이스명, 프로젝트명, 초대한 사람, 역할, 초대받은 이메일)
   * 성공 200 / 실패: 400 INVALID_TOKEN (쓸 수 없는 초대. details[0].reason: not_found·expired·accepted·declined·revoked·replaced)
   * 광고주 초대는 workspace에 id 없이 name만 들어 있다 (invitation.model.ts toInvitationView)
   */
  @Public() // 초대받은 사람은 아직 가입 전일 수 있다
  @Get(':token')
  get(@Param('token') token: string): Promise<InvitationView> {
    return this.invitations.getByToken(token);
  }

  /**
   * 초대 수락. 로그인한 계정 이메일이 초대 이메일과 같아야 한다.
   * 성공 200: { data: { workspaceId, projectId } }  (워크스페이스 초대는 projectId null, 광고주 초대는 workspaceId null)
   * 이미 수락해 지금 참여 중인 초대를 다시 수락해도 같은 200 (invitation.service.ts accept)
   * 실패: 400 INVALID_TOKEN (details[0].reason), 403 FORBIDDEN (이메일 불일치)
   */
  @ApiBearerAuth()
  @Post(':token/accept')
  @HttpCode(HttpStatus.OK)
  accept(@CurrentUser() user: AuthUser, @Param('token') token: string): Promise<AcceptResult> {
    return this.invitations.acceptByToken(user, token);
  }

  /**
   * 초대 거절
   * 성공 204 / 실패: 400 INVALID_TOKEN (details[0].reason), 403 FORBIDDEN (이메일 불일치)
   */
  @ApiBearerAuth()
  @Post(':token/decline')
  @HttpCode(HttpStatus.NO_CONTENT)
  decline(@CurrentUser() user: AuthUser, @Param('token') token: string): Promise<void> {
    return this.invitations.declineByToken(user, token);
  }
}
