// 공유 링크 생성 요청(share-link.schema.ts)의 유효 기간 검증.
// 전역 ValidationPipe와 같은 설정(whitelist·forbidNonWhitelisted·transform, app.setup.ts)으로 실제 변환·검증을 거친다.
import { BadRequestException, ValidationPipe } from '@nestjs/common';
import { CreateShareLinkDto } from './share-link.schema';

const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true });

const parse = (body: object): Promise<CreateShareLinkDto> =>
  pipe.transform(body, { type: 'body', metatype: CreateShareLinkDto });

describe('CreateShareLinkDto expiresInDays', () => {
  it('숫자와 정수 모양의 문자열은 받는다', async () => {
    expect(await parse({ expiresInDays: 7 })).toMatchObject({ expiresInDays: 7 });
    expect(await parse({ expiresInDays: '90' })).toMatchObject({ expiresInDays: 90 });
  });

  it('생략·null은 값 없음으로 둔다 (기본 기간은 서비스가 적용)', async () => {
    expect((await parse({})).expiresInDays).toBeUndefined();
    expect((await parse({ expiresInDays: null })).expiresInDays).toBeNull();
  });

  it('true/false·빈 문자열·공백은 1·0으로 바뀌지 않고 400이다', async () => {
    for (const expiresInDays of [true, false, '', ' ', '1.5', '1e1', 'abc', [7], { n: 7 }]) {
      await expect(parse({ expiresInDays })).rejects.toBeInstanceOf(BadRequestException);
    }
  });

  it('범위(1~90) 밖은 400이다', async () => {
    for (const expiresInDays of [0, 91, '0', '-1']) {
      await expect(parse({ expiresInDays })).rejects.toBeInstanceOf(BadRequestException);
    }
  });
});
