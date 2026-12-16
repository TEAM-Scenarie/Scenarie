// 사용량 조회·활동 기록 조회의 월·날짜 쿼리 검증.
// 전역 ValidationPipe와 같은 설정(whitelist·forbidNonWhitelisted·transform, app.setup.ts)으로 실제 변환·검증을 거친다.
import { BadRequestException, ValidationPipe } from '@nestjs/common';
import { ListWorkspaceActivitiesQuery } from '../activities/activity.schema';
import { UsageEntriesQuery, UsageQuery } from './usage.schema';

const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true });

const parse = <T>(metatype: new () => T, query: object): Promise<T> =>
  pipe.transform(query, { type: 'query', metatype });

describe('월·날짜 쿼리의 연도 범위 (2000~9999년)', () => {
  it('month: 범위 안의 월은 받는다', async () => {
    for (const month of ['2000-01', '2026-10', '9999-12']) {
      expect(await parse(UsageQuery, { month })).toMatchObject({ month });
      expect(await parse(UsageEntriesQuery, { month })).toMatchObject({ month });
    }
  });

  it('month: 0000~1999년은 다른 세기로 조회하지 않고 400이다', async () => {
    for (const month of ['0099-12', '0000-01', '1999-12']) {
      await expect(parse(UsageQuery, { month })).rejects.toBeInstanceOf(BadRequestException);
      await expect(parse(UsageEntriesQuery, { month })).rejects.toBeInstanceOf(BadRequestException);
    }
  });

  it('활동 기록 from·to: 범위 밖 연도는 400, 범위 안은 받는다', async () => {
    for (const key of ['from', 'to']) {
      await expect(
        parse(ListWorkspaceActivitiesQuery, { [key]: '0099-12-31' }),
      ).rejects.toBeInstanceOf(BadRequestException);
      await expect(
        parse(ListWorkspaceActivitiesQuery, { [key]: '1999-12-31' }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(await parse(ListWorkspaceActivitiesQuery, { [key]: '2026-10-01' })).toMatchObject({
        [key]: '2026-10-01',
      });
    }
  });
});
