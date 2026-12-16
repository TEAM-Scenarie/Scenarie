// AI 시안 요청 형식(draft.schema.ts)의 숫자 필드 검증.
// 전역 ValidationPipe와 같은 설정(whitelist·forbidNonWhitelisted·transform, app.setup.ts)으로 실제 변환·검증을 거친다.
import { BadRequestException, ValidationPipe } from '@nestjs/common';
import { ApproveDto, CreateCommentDto, CreateDraftDto, CreateVersionDto } from './draft.schema';

const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true });

const parse = <T>(metatype: new () => T, body: object): Promise<T> =>
  pipe.transform(body, { type: 'body', metatype });

// imageIndex를 받는 두 요청과 각자의 나머지 필수 필드
const withImageIndex = [
  { dto: ApproveDto, base: {} },
  { dto: CreateCommentDto, base: { body: 'x' } },
] as const;

describe('draft.schema 숫자 필드', () => {
  it('imageIndex: 숫자와 정수 모양의 문자열은 받는다 (승인·의견)', async () => {
    for (const { dto, base } of withImageIndex) {
      expect(await parse(dto, { ...base, imageIndex: 1 })).toMatchObject({ imageIndex: 1 });
      expect(await parse(dto, { ...base, imageIndex: '2' })).toMatchObject({ imageIndex: 2 });
    }
  });

  it('imageIndex: 생략·null은 값 없음으로 그대로 둔다 (버전 전체)', async () => {
    for (const { dto, base } of withImageIndex) {
      expect((await parse(dto, { ...base })).imageIndex).toBeUndefined();
      expect((await parse(dto, { ...base, imageIndex: null })).imageIndex).toBeNull();
    }
  });

  it('imageIndex: 빈 문자열·공백·true/false는 0·1로 바뀌지 않고 400이다', async () => {
    for (const { dto, base } of withImageIndex) {
      for (const imageIndex of ['', ' ', false, true, '0x1', '1.5', 'abc']) {
        await expect(parse(dto, { ...base, imageIndex })).rejects.toBeInstanceOf(
          BadRequestException,
        );
      }
    }
  });

  it('imageCount: true는 1로, 빈 문자열은 0으로 바뀌지 않고 400이다 (생성·수정 시안)', async () => {
    await expect(parse(CreateDraftDto, { title: 't', imageCount: true })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(
      parse(CreateVersionDto, { instructions: 'i', imageCount: true }),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(parse(CreateDraftDto, { title: 't', imageCount: '' })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(await parse(CreateDraftDto, { title: 't', imageCount: '3' })).toMatchObject({
      imageCount: 3,
    });
    expect(
      (await parse(CreateVersionDto, { instructions: 'i', imageCount: null })).imageCount,
    ).toBe(null);
  });
});
