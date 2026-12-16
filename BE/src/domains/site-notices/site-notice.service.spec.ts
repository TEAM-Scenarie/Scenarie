// SiteNoticeService.forUser: 받는 판(요금제)으로 거른 "뒤에" 20개로 자르는지 (DB는 가짜로, take를 그대로 따른다)
jest.mock('../plans/billing-account', () => ({
  accountEdition: jest.fn(() => Promise.resolve('FREE')),
}));
import sharp from 'sharp';
import { PrismaService } from '../../core/infra/prisma/prisma.service';
import { SiteNoticeService } from './site-notice.service';

const notice = (i: number, audience: string[]) => ({
  publicId: `N${i}`,
  title: `공지 ${i}`,
  body: '',
  display: 'BANNER',
  dismissible: true,
  ctaLabel: null,
  ctaUrl: null,
  embeds: [],
  images: [] as { id: bigint; publicId: string; width: number | null; height: number | null }[],
  audience,
  startsAt: null,
  createdAt: new Date('2026-11-01T00:00:00Z'),
});

describe('SiteNoticeService.forUser', () => {
  const run = (rows: ReturnType<typeof notice>[]) => {
    const prisma = {
      siteNotice: { findMany: jest.fn(({ take }: { take?: number }) => rows.slice(0, take)) },
    } as unknown as PrismaService;
    return new SiteNoticeService(prisma).forUser(1n);
  };

  it('중요도 높은 다른 판 전용 공지 20개가 내 판 공지를 가리지 않는다', async () => {
    const rows = [
      ...Array.from({ length: 20 }, (_, i) => notice(i, ['MAX'])),
      notice(20, ['FREE']),
    ];
    expect((await run(rows)).map((n) => n.id)).toEqual(['N20']);
  });

  it('빈 판 목록은 모두에게 보이고, 걸러진 뒤에도 최대 20개다', async () => {
    const rows = [notice(0, ['MAX']), ...Array.from({ length: 25 }, (_, i) => notice(i + 1, []))];
    const shown = await run(rows);
    expect(shown).toHaveLength(20);
    expect(shown[0].id).toBe('N1');
  });
});

describe('SiteNoticeService 그림 크기 (CLS 방지)', () => {
  it('저장된 크기는 그대로, 빈 크기는 data에서 읽어 채우고 응답 imageSizes에 담는다', async () => {
    // 진짜 3×2 WebP를 만들어 예전 행(크기 NULL)의 data로 쓴다
    const webp = await sharp({ create: { width: 3, height: 2, channels: 3, background: '#fff' } })
      .webp()
      .toBuffer();
    const update = jest.fn();
    const prisma = {
      siteNotice: {
        findMany: jest.fn(() => [
          {
            ...notice(1, []),
            images: [
              { id: 1n, publicId: 'A', width: 800, height: 400 },
              { id: 2n, publicId: 'B', width: null, height: null },
            ],
          },
        ]),
      },
      siteNoticeImage: {
        findMany: jest.fn(() => [{ id: 2n, publicId: 'B', data: new Uint8Array(webp) }]),
        update,
      },
    } as unknown as PrismaService;
    const [n] = await new SiteNoticeService(prisma).forUser(1n);
    expect(n.imageSizes).toEqual({ A: { width: 800, height: 400 }, B: { width: 3, height: 2 } });
    expect(update).toHaveBeenCalledWith({ where: { id: 2n }, data: { width: 3, height: 2 } });
  });
});
