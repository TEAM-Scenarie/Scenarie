// 사이트 공지 (사용자 쪽). 쓰고 고치기는 관리자 서버(admin-ops.controller.ts)에서만 한다.
//   GET  /me/site-notices                지금 나에게 보일 공지 (홈 띠·창). ?place=home 이면 홈 '공지' 탭 목록
//   POST /me/site-notices/:id/dismiss    다시 보지 않기 (서버에 남아 다른 기기에서도 안 뜬다)
//   GET  /site-notice-images/:id         공지 그림 (로그인 없이. <img>는 로그인 헤더를 못 보낸다)
import { Controller, Get, HttpCode, HttpStatus, Param, Post, Query, Res } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { CurrentUser } from '../../core/common/decorators/current-user.decorator';
import { Public } from '../../core/common/decorators/public.decorator';
import { AuthUser } from '../../core/common/types/auth-user';
import { SiteNoticeService, SiteNoticeView } from './site-notice.service';

@ApiTags('site-notices')
@ApiBearerAuth()
@Controller()
export class SiteNoticesController {
  constructor(private readonly notices: SiteNoticeService) {}

  /** 성공 200: [{ id, title, body(마크다운 일부), display, dismissible, cta, embeds }] */
  @Get('me/site-notices')
  list(@CurrentUser() user: AuthUser, @Query('place') place?: string): Promise<SiteNoticeView[]> {
    // 모르는 값은 기본(띠·창)으로 본다: 목록을 고르는 값일 뿐이라 400으로 막을 까닭이 없다
    return this.notices.forUser(user.id, new Date(), place === 'home' ? 'home' : undefined);
  }

  /** 성공 204. 닫을 수 없는 공지는 400, 없는 공지는 404 */
  @Post('me/site-notices/:id/dismiss')
  @HttpCode(HttpStatus.NO_CONTENT)
  async dismiss(@CurrentUser() user: AuthUser, @Param('id') id: string): Promise<void> {
    await this.notices.dismiss(user.id, id);
  }

  /**
   * 공지 그림 (WebP). 로그인 없이 주되(<img>는 로그인 헤더를 못 보낸다) 지금 켜져 있고 기간 안인 공지에 붙은 그림만. 나머지는 404
   */
  @Public()
  @Get('site-notice-images/:id')
  async image(@Param('id') id: string, @Res() res: Response): Promise<void> {
    const bytes = await this.notices.imageBytes(id, true);
    res
      .type('image/webp')
      // 지금 보이는 공지의 그림만 나가므로, 공지를 끄면 곧 막히게 캐시는 하루만 (그림 자체는 바뀌지 않는다)
      .set('Cache-Control', 'public, max-age=86400')
      .set('X-Content-Type-Options', 'nosniff')
      .send(bytes);
  }
}
