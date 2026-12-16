// 앱 안 알림·실시간 신호 API. (규칙: notification.service.ts, 연결 관리: realtime.service.ts)
//   GET  /me/notifications        내 알림 (?page&size&unread=true)
//   POST /me/notifications/read   읽음 처리 ({ ids? }, 없으면 모두)
//   DELETE /me/notifications/:id  알림 하나 지우기
//   POST /me/notifications/clear-read  읽은 알림 모두 지우기
//   POST /me/events/ticket        실시간 연결 티켓 (30초)
//   GET  /events?ticket=          실시간 연결 (text/event-stream, 로그인 헤더 대신 티켓)
import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
  Res,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import { Response } from 'express';
import { CurrentUser } from '../../core/common/decorators/current-user.decorator';
import { Public } from '../../core/common/decorators/public.decorator';
import { AuthUser } from '../../core/common/types/auth-user';
import { AppException } from '../../core/errors';
import { NotificationPage } from './notification.model';
import { ListNotificationsQuery, ReadNotificationsDto } from './notification.schema';
import { NotificationService } from './notification.service';
import { RealtimeService, sseFrame } from './realtime.service';

/**
 * 열린 실시간 연결의 계정·세션을 다시 확인하는 주기 (안전망).
 * 로그아웃·정지·비밀번호 변경은 kick 신호(realtime.service.ts kick)로 바로 끊으므로, 이 확인은 kick을 놓친 경우만 잡는다.
 * 연결마다 DB 확인이 돌아 1분이면 연결 1만 개에서 할 일이 없어도 초당 약 170개 쿼리가 나갔다 → 5분 (#19)
 */
export const STREAM_RECHECK_MS = 5 * 60_000;

@ApiTags('notifications')
@ApiBearerAuth()
@Controller()
export class NotificationsController {
  constructor(
    private readonly notifications: NotificationService,
    private readonly realtime: RealtimeService,
  ) {}

  /**
   * 내 알림 (최신부터, ?page=&size=&unread=true)
   * 성공 200: { data: [{ id, type, actor, project, workspace, payload, readAt, createdAt }], meta: { page, size, total, unread } }
   */
  @Get('me/notifications')
  list(
    @CurrentUser() user: AuthUser,
    @Query() query: ListNotificationsQuery,
  ): Promise<NotificationPage> {
    return this.notifications.list(user.id, query);
  }

  /**
   * 읽음 처리. ids가 없으면 내 알림 모두
   * 성공 200: { data: { unread } } (남은 안 읽은 수)
   */
  @Post('me/notifications/read')
  @HttpCode(HttpStatus.OK)
  read(
    @CurrentUser() user: AuthUser,
    @Body() dto: ReadNotificationsDto,
  ): Promise<{ unread: number }> {
    return this.notifications.markRead(user, dto.ids);
  }

  /** 알림 하나 지우기. 성공 200: { data: { unread, deleted } } (내 알림이 아니면 deleted 0) */
  @Delete('me/notifications/:id')
  remove(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
  ): Promise<{ unread: number; deleted: number }> {
    return this.notifications.remove(user, { id });
  }

  /** 읽은 알림 모두 지우기. 성공 200: { data: { unread, deleted } } */
  @Post('me/notifications/clear-read')
  @HttpCode(HttpStatus.OK)
  clearRead(@CurrentUser() user: AuthUser): Promise<{ unread: number; deleted: number }> {
    return this.notifications.remove(user, { readOnly: true });
  }

  /**
   * 실시간 연결 티켓 (30초 안에 GET /events?ticket=으로 연결)
   * 성공 200: { data: { ticket, expiresIn } }
   */
  @Post('me/events/ticket')
  @HttpCode(HttpStatus.OK)
  ticket(@CurrentUser() user: AuthUser): Promise<{ ticket: string; expiresIn: number }> {
    return this.notifications.issueTicket(user);
  }

  /**
   * 실시간 연결 (text/event-stream). 이벤트 모양은 realtime.service.ts 상단과 API 문서 "실시간 신호"
   * 실패: 401 UNAUTHORIZED (티켓 없음·위조·만료), 429 TOO_MANY_REQUESTS (한 사람의 연결이 너무 많음)
   *
   * [@Public인 이유]  EventSource는 Authorization 헤더를 보낼 수 없다. 로그인 확인은 티켓으로 한다 (verifyTicket).
   * [@SkipThrottle인 이유]  연결 하나가 몇 시간씩 이어지고, 끊기면 브라우저가 다시 연결한다. 요청 수 제한 대신
   *   티켓(로그인 필요, 그쪽은 요청 수 제한을 받는다)과 사용자별 연결 수 상한(MAX_STREAMS_PER_USER)으로 막는다.
   */
  @Public()
  @SkipThrottle()
  @Get('events')
  async events(@Query('ticket') ticket: string | undefined, @Res() res: Response): Promise<void> {
    const user = await this.notifications.verifyTicket(
      typeof ticket === 'string' ? ticket : undefined,
    );
    // 티켓을 확인하는 사이 브라우저가 이미 끊었으면 'close'가 다시 오지 않아 등록한 연결이 남는다 (연결 수 상한을 잡아먹는다)
    if (res.destroyed) return;
    const isLive = () => this.notifications.isStreamLive(user.publicId, user.sid, user.ver);
    if (!this.realtime.add(user.publicId, res, { uid: user.id.toString(), isLive })) {
      throw new AppException('TOO_MANY_REQUESTS', '열린 창이 너무 많아요. 다른 탭을 닫아 주세요.');
    }
    // req가 아니라 res의 'close'를 듣는다: Node는 요청 본문을 다 읽으면 req 'close'를 보내 연결이 열려 있어도 지워질 수 있다
    // 티켓은 연결할 때만 확인하므로, 그 뒤 로그아웃·비밀번호 변경·정지·탈퇴하면 열린 연결도 닫히게 주기적으로 다시 확인한다.
    // 서버가 여러 대여도 각자 자기 연결만 보면 되어 따로 알릴 필요가 없다. DB 오류면 열어 둔다(잠깐의 장애로 모두 끊기지 않게)
    const check = setInterval(() => {
      void isLive()
        .catch(() => true)
        .then((live) => {
          if (live) return;
          clearInterval(check);
          this.realtime.remove(user.publicId, res);
          res.end();
        });
    }, STREAM_RECHECK_MS);
    check.unref();
    res.on('close', () => {
      clearInterval(check);
      this.realtime.remove(user.publicId, res);
    });

    res.status(200).set({
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store, no-transform', // 프록시가 모아 두거나 압축하지 않게
      // Connection 헤더는 보내지 않는다 (#14): HTTP/2에서는 금지된 헤더라 Node가 직접 h2로 응답하면 오류가 된다.
      // HTTP/1.1에서도 Node 기본이 keep-alive라 빼도 동작은 같다
      'X-Accel-Buffering': 'no', // nginx가 응답을 모아 두었다가 보내지 않게 (신호가 늦어진다)
    });
    res.flushHeaders();
    // 연결 직후 안 읽은 수를 한 번 보낸다. 화면은 이것으로 벨 숫자를 맞추고, 끊겼다 다시 연결해도 놓친 숫자를 바로잡는다
    // 헤더를 이미 보내서 오류 응답(JSON)을 쓸 수 없다. 그대로 두면 연결이 등록된 채 아무것도 오지 않는 스트림으로 남으므로,
    // 등록을 지우고 스트림을 닫는다. 화면(FE2 core/realtime.ts)은 연결 오류를 받으면 새 티켓으로 다시 연결해 숫자를 새로 받는다
    // (티켓은 30초만 유효해서 브라우저의 같은 주소 자동 재연결로는 대개 401만 받는다)
    let unread: number;
    try {
      unread = await this.notifications.unread(user.id);
    } catch {
      clearInterval(check);
      this.realtime.remove(user.publicId, res);
      res.end();
      return;
    }
    res.write(sseFrame('ready', { unread }));
  }
}
