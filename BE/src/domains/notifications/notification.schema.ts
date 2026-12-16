import { ApiPropertyOptional } from '@nestjs/swagger';
import { ArrayMaxSize, IsArray, IsIn, IsOptional, IsString, Length } from 'class-validator';
import { PaginationQuery } from '../../core/common/pagination.schema';

/** GET /me/notifications 쿼리스트링. 예: ?page=1&size=20&unread=true */
export class ListNotificationsQuery extends PaginationQuery {
  /** 'true'면 안 읽은 알림만. 쿼리 값은 문자열이라 문자열로 받는다 (생략·'false' = 모두) */
  @IsOptional()
  @IsIn(['true', 'false'])
  unread?: 'true' | 'false';

  /** 'admin.message'면 운영팀 쪽지만 (쪽지 창의 '운영팀' 묶음). 그 밖의 종류로는 거르지 않는다 */
  @IsOptional()
  @IsIn(['admin.message'])
  type?: 'admin.message';
}

/** POST /me/notifications/read 본문. ids를 생략하면 내 알림을 모두 읽음으로 바꾼다 */
export class ReadNotificationsDto {
  /** 읽음으로 바꿀 알림 ID들 (최대 100개). 내 알림이 아니거나 없는 ID는 조용히 건너뛴다 */
  @ApiPropertyOptional({ type: [String] })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(100)
  @IsString({ each: true })
  @Length(26, 26, { each: true }) // public_id(ULID) 길이
  ids?: string[];
}
