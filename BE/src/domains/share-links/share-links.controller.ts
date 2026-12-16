// 공유 링크 API. (3차: 납품 결과물·승인된 시안을 로그인 없이 열람)
//
// [프론트 기준 흐름]
//   1) 제작자: POST /deliveries/:did/share-links (또는 /draft-versions/:vid/share-links)
//      → 응답의 url을 복사해 전달 (url·token은 이때 한 번만 받을 수 있다)
//   2) 링크를 받은 사람: 프론트 /shared/<token> 페이지 → GET /api/v1/shared/:token 으로 내용 조회
//      파일 URL(·납품 ZIP URL)은 10분 유효. 만료되면 같은 API를 다시 부른다 (링크 자체는 expiresAt까지 유효)
//      비밀번호가 있는 링크면 403 SHARE_PASSWORD_REQUIRED → 비밀번호 입력 → POST /shared/:token/unlock
//      → 받은 accessToken을 X-Share-Access 헤더에 넣어 GET /shared/:token 을 다시 부른다 (30분 유효)
//   3) 그만 공유하려면 DELETE /share-links/:sid
//
// [권한] 만들기·목록·취소: MANAGER·담당자 / 열람·비밀번호 확인: 누구나 (토큰이 권한)
import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  Post,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { CurrentUser } from '../../core/common/decorators/current-user.decorator';
import { Public } from '../../core/common/decorators/public.decorator';
import { AuthUser } from '../../core/common/types/auth-user';
import { CreatedShareLink, ShareAccessGrant, SharedView, ShareLinkView } from './share-link.model';
import { CreateShareLinkDto, UnlockShareLinkDto } from './share-link.schema';
import { ShareLinkService } from './share-link.service';

// 공개 열람 API는 같은 IP에서 분당 30회로 제한한다 (토큰을 마구 대입해 보는 요청을 늦춘다)
const OPEN_LIMIT = { default: { limit: 30, ttl: 60_000 } };
// 비밀번호 확인은 IP당 분당 10회. 링크별 실패 제한(누적 10번마다 막음)은 서비스에서 따로 센다 (share-link.service.ts unlock)
const UNLOCK_LIMIT = { default: { limit: 10, ttl: 60_000 } };

@ApiTags('share-links')
@Controller()
export class ShareLinksController {
  constructor(private readonly shares: ShareLinkService) {}

  /**
   * 납품 회차 공유 링크 만들기 [권한] MANAGER·담당자
   * 본문: { expiresInDays?, password? } (password: 선택, 4~64자. 있으면 열람할 때 비밀번호를 확인한다)
   * 성공 201: { ...링크 정보(hasPassword 포함), url, token } / 실패: 409 INVALID_DELIVERY_STATE (납품 전·수정 요청된 회차)
   */
  @ApiBearerAuth()
  @Post('deliveries/:did/share-links')
  createForDelivery(
    @CurrentUser() user: AuthUser,
    @Param('did') did: string,
    @Body() dto: CreateShareLinkDto,
  ): Promise<CreatedShareLink> {
    return this.shares.createForDelivery(user.id, did, dto);
  }

  /**
   * 승인된 시안 버전 공유 링크 만들기 [권한] MANAGER·담당자
   * 성공 201: { ...링크 정보, url, token } / 실패: 409 INVALID_DRAFT_STATE (승인 전)
   */
  @ApiBearerAuth()
  @Post('draft-versions/:vid/share-links')
  createForVersion(
    @CurrentUser() user: AuthUser,
    @Param('vid') vid: string,
    @Body() dto: CreateShareLinkDto,
  ): Promise<CreatedShareLink> {
    return this.shares.createForVersion(user.id, vid, dto);
  }

  /** 프로젝트의 공유 링크 (취소·만료 포함, 열람 수) [권한] MANAGER·담당자 */
  @ApiBearerAuth()
  @Get('projects/:pid/share-links')
  list(@CurrentUser() user: AuthUser, @Param('pid') pid: string): Promise<ShareLinkView[]> {
    return this.shares.list(user.id, pid);
  }

  /** 공유 링크 취소 [권한] MANAGER·담당자  성공 204 */
  @ApiBearerAuth()
  @Delete('share-links/:sid')
  @HttpCode(HttpStatus.NO_CONTENT)
  revoke(@CurrentUser() user: AuthUser, @Param('sid') sid: string): Promise<void> {
    return this.shares.revoke(user.id, sid);
  }

  /**
   * 공유 링크 열람 (로그인 불필요, 열람 전용)
   * 헤더 X-Share-Access: 비밀번호가 있는 링크면 unlock이 준 열람 토큰
   * 성공 200: { type, title, note, project: { title, workspaceName }, files: [{ url, thumbnailUrl, ... }], archiveUrl,
   *            expiresAt, urlsExpireAt }
   * 실패: 404 (없음·취소·만료·대상이 공유할 수 없는 상태), 403 SHARE_PASSWORD_REQUIRED, 429
   */
  @Public()
  @Throttle(OPEN_LIMIT)
  @Get('shared/:token')
  open(
    @Param('token') token: string,
    @Headers('x-share-access') accessToken: string | undefined,
  ): Promise<SharedView> {
    return this.shares.open(token, accessToken);
  }

  /**
   * 공유 링크 비밀번호 확인 (로그인 불필요)  본문: { password }
   * 성공 200: { accessToken, expiresAt } → GET /shared/:token 의 X-Share-Access 헤더로 보낸다 (30분)
   * 실패: 404, 400 INVALID_PASSWORD (틀림), 429 (IP당 분당 10회, 링크마다 10번 틀릴 때마다 15분부터 두 배씩 최대 24시간)
   */
  @Public()
  @Throttle(UNLOCK_LIMIT)
  @Post('shared/:token/unlock')
  @HttpCode(HttpStatus.OK)
  unlock(
    @Param('token') token: string,
    @Body() dto: UnlockShareLinkDto,
  ): Promise<ShareAccessGrant> {
    return this.shares.unlock(token, dto.password);
  }
}
