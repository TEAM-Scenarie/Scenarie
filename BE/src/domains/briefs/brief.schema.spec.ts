// 브리프 저장 요청(brief.schema.ts SaveBriefDto)의 납품 항목 검증.
// 전역 ValidationPipe와 같은 설정(whitelist·forbidNonWhitelisted·transform, app.setup.ts)으로 실제 변환·검증을 거친다.
import { BadRequestException, ValidationPipe } from '@nestjs/common';
import { SaveBriefDto } from './brief.schema';

const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true });

const parse = (body: object): Promise<SaveBriefDto> =>
  pipe.transform(body, { type: 'body', metatype: SaveBriefDto });

describe('SaveBriefDto deliverables', () => {
  it('객체 항목은 받는다', async () => {
    const dto = await parse({
      productName: 'P',
      deliverables: [
        { type: 'PHOTO', count: 3 },
        { type: 'VIDEO', count: 1, seconds: 15, note: '1:1' },
      ],
    });
    expect(dto.deliverables).toEqual([
      expect.objectContaining({ type: 'PHOTO', count: 3 }),
      expect.objectContaining({ type: 'VIDEO', count: 1, seconds: 15, note: '1:1' }),
    ]);
  });

  it('빈 배열·한 겹 더 감싼 배열 항목은 400이다 (type·count 없는 항목이 저장되지 않게)', async () => {
    for (const deliverables of [
      [[]],
      [[{ type: 'PHOTO', count: 1 }]],
      [{ type: 'PHOTO', count: 1 }, []],
    ]) {
      await expect(parse({ productName: 'P', deliverables })).rejects.toBeInstanceOf(
        BadRequestException,
      );
    }
  });

  it('null·숫자·글자·true 항목도 400이다', async () => {
    for (const item of [null, 1, 'PHOTO', true]) {
      await expect(parse({ productName: 'P', deliverables: [item] })).rejects.toBeInstanceOf(
        BadRequestException,
      );
    }
  });

  it('정의되지 않은 키가 섞인 항목은 400이다', async () => {
    await expect(
      parse({ productName: 'P', deliverables: [{ type: 'PHOTO', count: 1, extra: 1 }] }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });
});

describe('SaveBriefDto 영상 길이(seconds)', () => {
  it('VIDEO 항목에만 받고, 사진·기타 항목에 보내면 400이다', async () => {
    for (const type of ['PHOTO', 'ETC']) {
      await expect(
        parse({ productName: 'P', deliverables: [{ type, count: 1, seconds: 15 }] }),
      ).rejects.toBeInstanceOf(BadRequestException);
    }
    // 값이 없음(null·생략)은 어느 type이든 받는다
    const dto = await parse({
      productName: 'P',
      deliverables: [
        { type: 'PHOTO', count: 1, seconds: null },
        { type: 'VIDEO', count: 1, seconds: 30 },
      ],
    });
    expect(dto.deliverables[1].seconds).toBe(30);
  });
});

describe('SaveBriefDto 키워드·긴 글 글자 수와 정규화', () => {
  const FAMILY = '👨‍👩‍👧'; // 보이는 글자 1자, 코드 포인트 5개

  it('키워드는 보이는 글자로 센다: 가족 이모지·국기·피부색·결합 문자 30개는 30자', async () => {
    const dto = await parse({
      productName: 'P',
      mood: [FAMILY.repeat(30)],
      color: ['🇰🇷'.repeat(30)],
      lighting: ['👍🏽'.repeat(30)],
      composition: ['e\u0301'.repeat(30), '\u1100\u1161\u11a8'.repeat(30)],
    });
    expect(dto.mood).toEqual([FAMILY.repeat(30)]);
    await expect(parse({ productName: 'P', mood: [FAMILY.repeat(31)] })).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it('긴 글(제품 특징·목적·메모·항목 메모)도 보이는 글자로 센다', async () => {
    const dto = await parse({
      productName: 'P',
      productFeatures: FAMILY.repeat(1001),
      purpose: '🇰🇷'.repeat(5000),
      memo: FAMILY.repeat(1001),
      deliverables: [{ type: 'PHOTO', count: 1, note: FAMILY.repeat(200) }],
    });
    expect(dto.memo).toBe(FAMILY.repeat(1001));
    await expect(parse({ productName: 'P', memo: '가'.repeat(5001) })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(
      parse({
        productName: 'P',
        deliverables: [{ type: 'PHOTO', count: 1, note: '가'.repeat(201) }],
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('키워드는 NFC로 맞춘 뒤 중복을 지운다 (자모로 나뉜 NFD "캔들"과 완성형 "캔들"은 같은 키워드)', async () => {
    const nfd = '캔들'.normalize('NFD');
    expect(nfd).not.toBe('캔들');
    const dto = await parse({ productName: 'P', mood: ['캔들', ` ${nfd} `, nfd] });
    expect(dto.mood).toEqual(['캔들']);
    // 글자 필드도 NFC로 저장한다
    const text = await parse({ productName: nfd, memo: nfd });
    expect(text.productName).toBe('캔들');
    expect(text.memo).toBe('캔들');
  });
});

describe('SaveBriefDto 키워드 중복 제거', () => {
  it('대소문자·전각만 다른 키워드는 하나로 보고, 처음 나온 표기를 남긴다', async () => {
    const dto = await parse({
      productName: 'P',
      color: ['Beige', 'beige', 'ＢＥＩＧＥ', ' BEIGE ', '우드톤'],
      mood: ['iPhone', 'IPHONE'],
    });
    expect(dto.color).toEqual(['Beige', '우드톤']);
    expect(dto.mood).toEqual(['iPhone']);
  });

  it('전각 키워드가 먼저 나오면 그 표기를 그대로 저장한다 (NFKC는 비교에만 쓴다)', async () => {
    const dto = await parse({ productName: 'P', lighting: ['ＢＥＩＧＥ', 'beige'] });
    expect(dto.lighting).toEqual(['ＢＥＩＧＥ']);
  });
});

describe('SaveBriefDto baseVersion', () => {
  it('생략·null·정수(정수 표기 문자열 포함)를 받는다', async () => {
    expect((await parse({ productName: 'P' })).baseVersion).toBeUndefined();
    expect((await parse({ productName: 'P', baseVersion: null })).baseVersion).toBeNull();
    expect((await parse({ productName: 'P', baseVersion: 3 })).baseVersion).toBe(3);
    expect((await parse({ productName: 'P', baseVersion: '3' })).baseVersion).toBe(3);
  });

  it('0·음수·소수·빈 문자열은 400이다', async () => {
    for (const baseVersion of [0, -1, 1.5, '', true]) {
      await expect(parse({ productName: 'P', baseVersion })).rejects.toBeInstanceOf(
        BadRequestException,
      );
    }
  });
});
