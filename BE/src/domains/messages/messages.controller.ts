// 사용자 사이 쪽지 API (규칙·권한: message.service.ts).
//   GET    /me/messages/contacts               함께 일하는 사람 (고르기 목록). UID로는 누구에게나 열 수 있다 (같이 일하지 않으면 쪽지 요청)
//   GET    /me/messages/threads                내 쪽지 묶음 (최근 순, ?cursor=&limit= 다음 페이지) + 안 읽은 묶음 수
//   POST   /me/messages/threads                { userId | uid } 묶음 열기
//   GET    /me/messages/threads/:id            묶음의 쪽지 (?before=쪽지 id)
//   POST   /me/messages/threads/:id            { text } 보내기
//   POST   /me/messages/threads/:id/read       다 읽음
//   POST   /me/messages/threads/:id/accept     받은 쪽지 요청 수락
//   POST   /me/messages/threads/:id/decline    받은 쪽지 요청 거절
//   DELETE /me/messages/:messageId             내 쪽지 지우기
//   POST   /me/messages/:messageId/report      { reason, memo?, block? } 받은 쪽지 신고
//   GET    /me/messages/blocks                 내가 막은 사람
//   POST   /me/messages/blocks                 { userId } 막기
//   DELETE /me/messages/blocks/:userId         막기 풀기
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
} from '@nestjs/common';
import { ApiBearerAuth, ApiProperty, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Length,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { toIntIfNumeric } from '../../core/common/utils/int-string';
import { CurrentUser } from '../../core/common/decorators/current-user.decorator';
import { AuthUser } from '../../core/common/types/auth-user';
import { MessageReportReason } from '../../generated/prisma/client';
import { MESSAGE_MAX, REPORT_MEMO_MAX } from './message.rules';
import { MessageService } from './message.service';

export class OpenThreadDto {
  @ApiPropertyOptional({ description: '상대 users.public_id' })
  @IsOptional()
  @IsString()
  @Length(26, 26)
  userId?: string;

  @ApiPropertyOptional({ description: '상대 9자리 UID' })
  @IsOptional()
  @Matches(/^\d{9}$/, { message: 'UID는 숫자 9자리예요.' })
  uid?: string;
}

/** GET /me/messages/threads 페이지 (무한 스크롤). cursor 모양은 서비스가 검사한다 (message.rules.ts parseThreadCursor) */
export class ThreadsQueryDto {
  @ApiPropertyOptional({ description: '앞 응답의 nextCursor' })
  @IsOptional()
  @IsString()
  @MaxLength(64)
  cursor?: string;

  @ApiPropertyOptional({ description: '한 번에 받을 묶음 수 (1~50, 기본 50)' })
  @IsOptional()
  @Transform(toIntIfNumeric)
  @IsInt()
  @Min(1)
  @Max(50)
  limit?: number;
}

export class SendMessageDto {
  // 길이는 서비스(message.rules.ts cleanBody)가 코드포인트로 다시 센다. 여기서는 터무니없이 큰 본문만 먼저 막는다
  @ApiProperty()
  @IsString()
  @MaxLength(MESSAGE_MAX * 2)
  text!: string;
}

export class ReportMessageDto {
  @ApiProperty({ enum: ['SPAM', 'ABUSE', 'SCAM', 'OTHER'] })
  @IsIn(['SPAM', 'ABUSE', 'SCAM', 'OTHER'])
  reason!: MessageReportReason;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(REPORT_MEMO_MAX)
  memo?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  block?: boolean;
}

export class BlockDto {
  @ApiProperty()
  @IsString()
  @Length(26, 26)
  userId!: string;
}

@ApiTags('messages')
@ApiBearerAuth()
@Controller('me/messages')
export class MessagesController {
  constructor(private readonly messages: MessageService) {}

  @Get('contacts')
  contacts(@CurrentUser() user: AuthUser) {
    return this.messages.contacts(user.id);
  }

  @Get('threads')
  threads(@CurrentUser() user: AuthUser, @Query() q: ThreadsQueryDto) {
    return this.messages.threads(user.id, q.cursor, q.limit);
  }

  @Post('threads')
  @HttpCode(HttpStatus.OK)
  open(@CurrentUser() user: AuthUser, @Body() dto: OpenThreadDto) {
    return this.messages.open(user.id, dto);
  }

  @Get('threads/:id')
  list(@CurrentUser() user: AuthUser, @Param('id') id: string, @Query('before') before?: string) {
    return this.messages.messages(user.id, id, typeof before === 'string' ? before : undefined);
  }

  @Post('threads/:id')
  send(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() dto: SendMessageDto) {
    return this.messages.send(user.id, id, dto.text);
  }

  @Post('threads/:id/read')
  @HttpCode(HttpStatus.OK)
  read(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.messages.read(user.id, id);
  }

  @Post('threads/:id/accept')
  @HttpCode(HttpStatus.OK)
  accept(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.messages.accept(user.id, id);
  }

  @Post('threads/:id/decline')
  @HttpCode(HttpStatus.OK)
  decline(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.messages.decline(user.id, id);
  }

  @Get('blocks')
  blocks(@CurrentUser() user: AuthUser) {
    return this.messages.blocks(user.id);
  }

  @Post('blocks')
  @HttpCode(HttpStatus.OK)
  block(@CurrentUser() user: AuthUser, @Body() dto: BlockDto) {
    return this.messages.block(user.id, dto.userId);
  }

  @Delete('blocks/:userId')
  unblock(@CurrentUser() user: AuthUser, @Param('userId') userId: string) {
    return this.messages.unblock(user.id, userId);
  }

  @Delete(':messageId')
  remove(@CurrentUser() user: AuthUser, @Param('messageId') messageId: string) {
    return this.messages.remove(user.id, messageId);
  }

  @Post(':messageId/report')
  @HttpCode(HttpStatus.OK)
  report(
    @CurrentUser() user: AuthUser,
    @Param('messageId') messageId: string,
    @Body() dto: ReportMessageDto,
  ) {
    return this.messages.report(user.id, messageId, dto);
  }
}
