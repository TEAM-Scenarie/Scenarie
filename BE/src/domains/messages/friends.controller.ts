// 친구 · 접속 상태 API (규칙: friend.service.ts, presence.service.ts, presence.rules.ts).
//   GET    /me/friends                     친구 · 받은 요청 · 보낸 요청
//   POST   /me/friends                     { uid } 친구 요청 (상대가 먼저 요청했으면 바로 친구)
//   POST   /me/friends/:userId/accept      받은 요청 수락
//   DELETE /me/friends/:userId             거절 · 취소 · 친구 끊기
//   GET    /me/presence                    내 접속 상태와 설정
//   PATCH  /me/presence                    { away?, hidden?, status?, dnd? }
//   POST   /me/presence/ping               { idle } 화면이 1분마다
//   POST   /me/presence/lookup             { userIds } 여러 사람 상태 (볼 수 있는 사람만)
//   GET    /me/people/:userId/card         사람 카드 (같이 일하는·친구·쪽지 상대만, 아니면 404. profile-card.service.ts)
import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
} from '@nestjs/common';
import { ApiBearerAuth, ApiProperty, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsISO8601,
  IsOptional,
  IsString,
  Length,
  Matches,
  MaxLength,
  ValidateNested,
} from 'class-validator';
import { CurrentUser } from '../../core/common/decorators/current-user.decorator';
import { AuthUser } from '../../core/common/types/auth-user';
import { FriendService } from './friend.service';
import { LOOKUP_MAX, PresenceService } from './presence.service';
import { ProfileCardService } from './profile-card.service';
import type { DndFor, StatusClear } from './presence.rules';

export class FriendRequestDto {
  @ApiProperty({ description: '상대 9자리 UID' })
  @Matches(/^\d{9}$/, { message: 'UID는 숫자 9자리예요.' })
  uid!: string;
}

export class PingDto {
  @ApiProperty()
  @IsBoolean()
  idle!: boolean;
}

export class LookupDto {
  @ApiProperty({ type: [String] })
  @IsArray()
  @ArrayMaxSize(LOOKUP_MAX)
  @IsString({ each: true })
  @Length(26, 26, { each: true })
  userIds!: string[];
}

class StatusDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(64)
  emoji?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(240)
  text?: string;

  @ApiProperty({ enum: ['30m', '1h', 'today', 'week', 'never', 'custom'] })
  @IsIn(['30m', '1h', 'today', 'week', 'never', 'custom'])
  clear!: StatusClear;

  @ApiPropertyOptional()
  @IsOptional()
  @IsISO8601()
  until?: string;
}

class DndDto {
  @ApiProperty({ enum: ['30m', '1h', '2h', 'tomorrow', 'custom', 'off'] })
  @IsIn(['30m', '1h', '2h', 'tomorrow', 'custom', 'off'])
  for!: DndFor;

  @ApiPropertyOptional()
  @IsOptional()
  @IsISO8601()
  until?: string;
}

export class PresenceUpdateDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  away?: boolean;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  hidden?: boolean;

  /** null = 상태 글 지우기 */
  @ApiPropertyOptional({ type: StatusDto, nullable: true })
  @IsOptional()
  @ValidateNested()
  @Type(() => StatusDto)
  status?: StatusDto | null;

  @ApiPropertyOptional({ type: DndDto })
  @IsOptional()
  @ValidateNested()
  @Type(() => DndDto)
  dnd?: DndDto;
}

@ApiTags('friends')
@ApiBearerAuth()
@Controller('me')
export class FriendsController {
  constructor(
    private readonly friends: FriendService,
    private readonly presence: PresenceService,
    private readonly cards: ProfileCardService,
  ) {}

  @Get('friends')
  list(@CurrentUser() user: AuthUser) {
    return this.friends.list(user.id);
  }

  @Post('friends')
  @HttpCode(HttpStatus.OK)
  request(@CurrentUser() user: AuthUser, @Body() dto: FriendRequestDto) {
    return this.friends.request(user.id, dto.uid);
  }

  @Post('friends/:userId/accept')
  @HttpCode(HttpStatus.OK)
  accept(@CurrentUser() user: AuthUser, @Param('userId') userId: string) {
    return this.friends.accept(user.id, userId);
  }

  @Delete('friends/:userId')
  remove(@CurrentUser() user: AuthUser, @Param('userId') userId: string) {
    return this.friends.remove(user.id, userId);
  }

  @Get('presence')
  mine(@CurrentUser() user: AuthUser) {
    return this.presence.mine(user.id);
  }

  @Patch('presence')
  update(@CurrentUser() user: AuthUser, @Body() dto: PresenceUpdateDto) {
    return this.presence.update(user.id, dto);
  }

  @Post('presence/ping')
  @HttpCode(HttpStatus.OK)
  ping(@CurrentUser() user: AuthUser, @Body() dto: PingDto) {
    return this.presence.ping(user.id, dto.idle);
  }

  /** 성공 200: ProfileCard. 볼 수 없는 사이·없는 사람·막힌 사이는 모두 404 USER_NOT_FOUND (있는지조차 알려 주지 않는다) */
  @Get('people/:userId/card')
  card(@CurrentUser() user: AuthUser, @Param('userId') userId: string) {
    return this.cards.card(user.id, userId);
  }

  @Post('presence/lookup')
  @HttpCode(HttpStatus.OK)
  lookup(@CurrentUser() user: AuthUser, @Body() dto: LookupDto) {
    return this.presence.lookup(user.id, dto.userIds);
  }
}
