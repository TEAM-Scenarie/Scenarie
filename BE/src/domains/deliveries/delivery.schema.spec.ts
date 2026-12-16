// 납품 요청(delivery.schema.ts)의 메모 변환·글자 수 검증.
// 전역 ValidationPipe와 같은 설정(whitelist·forbidNonWhitelisted·transform, app.setup.ts)으로 실제 변환·검증을 거친다.
import { BadRequestException, ValidationPipe } from '@nestjs/common';
import {
  AcceptDeliveryDto,
  CreateDeliveryDto,
  RequestRevisionDto,
  SendDeliveryDto,
  UpdateDeliveryDto,
} from './delivery.schema';

const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true });

const parse = <T>(metatype: new () => T, body: object): Promise<T> =>
  pipe.transform(body, { type: 'body', metatype });

describe('납품 메모 변환', () => {
  it('공백뿐인 설명·메모는 null(설명 없음)로 바꾼다 (생성·수정·납품·수령 확인)', async () => {
    expect((await parse(CreateDeliveryDto, { title: '1차', note: '  ' })).note).toBeNull();
    expect((await parse(UpdateDeliveryDto, { note: '' })).note).toBeNull();
    expect((await parse(SendDeliveryDto, { note: ' \n ' })).note).toBeNull();
    expect((await parse(AcceptDeliveryDto, { note: '' })).note).toBeNull();
    // 내용이 있으면 앞뒤 공백만 자른다, 생략하면 그대로 생략
    expect((await parse(SendDeliveryDto, { note: ' 보정본 ' })).note).toBe('보정본');
    expect((await parse(SendDeliveryDto, {})).note).toBeUndefined();
  });

  it('수정 요청 메모는 필수라 공백뿐이면 400이다', async () => {
    await expect(parse(RequestRevisionDto, { note: '   ' })).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it('메모는 보이는 글자로 센다: 가족 이모지 2000개는 2000자', async () => {
    const family = '👨‍👩‍👧';
    expect((await parse(SendDeliveryDto, { note: family.repeat(2000) })).note).toBe(
      family.repeat(2000),
    );
    await expect(parse(SendDeliveryDto, { note: '가'.repeat(2001) })).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });
});
