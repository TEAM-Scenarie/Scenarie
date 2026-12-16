// 작업실 초대 링크를 받은 사람 쪽 API (만들기·목록·취소는 workspaces.controller.ts). 규칙: invite-link.service.ts
//   GET  /invite-links/:code       미리보기 (로그인 없이)
//   POST /invite-links/:code/join  들어오기 (로그인)
import { Controller, Get, HttpCode, HttpStatus, Param, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { CurrentUser } from '../../core/common/decorators/current-user.decorator';
import { Public } from '../../core/common/decorators/public.decorator';
import { AuthUser } from '../../core/common/types/auth-user';
import { INVITE_THROTTLE } from '../invitations/invitation-rules';
import { InviteLinkService } from './invite-link.service';
import { InviteLinkPreview } from './workspace.model';

@ApiTags('workspaces')
@ApiBearerAuth()
@Controller('invite-links')
export class InviteLinksController {
  constructor(private readonly links: InviteLinkService) {}

  /**
   * 미리보기 [권한] 없음. 쓸 수 없는 링크도 200
   * 성공 200: { valid, reason: null | "not_found" | "revoked" | "expired" | "used_up", workspace: { id, name, icon, memberCount } | null }
   * 코드를 하나씩 맞혀 보는 요청을 줄이려고 이메일 초대 발송과 같은 IP당 한도를 건다
   */
  @Public()
  @Throttle(INVITE_THROTTLE)
  @Get(':code')
  preview(@Param('code') code: string): Promise<InviteLinkPreview> {
    return this.links.preview(code);
  }

  /**
   * 들어오기 [권한] 로그인. 성공 200: { workspaceId, alreadyMember } → 화면은 그 작업실로 이동
   * 실패: 400 INVALID_INVITE_LINK (details[0].reason), 403 BANNED_FROM_WORKSPACE, 409 ALREADY_MEMBER (이 작업실의 광고주)
   */
  @Post(':code/join')
  @Throttle(INVITE_THROTTLE)
  @HttpCode(HttpStatus.OK)
  join(
    @CurrentUser() user: AuthUser,
    @Param('code') code: string,
  ): Promise<{ workspaceId: string; alreadyMember: boolean }> {
    return this.links.join(user, code.slice(0, 16));
  }
}
