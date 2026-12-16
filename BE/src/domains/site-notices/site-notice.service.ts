// 사이트 공지: 관리자 화면에서 쓰고(admin-ops.controller.ts) 사용자 사이트 홈에 띄운다(site-notices.controller.ts).
//   규칙(주소·영상·받는 사람 모양)은 site-notice.rules.ts, 화면 그리기는 FE core/NoticeContent.tsx
//
// [누구에게 보이나]  켜져 있고(active) · 기간 안이고 · 받는 판에 그 사람 계정의 판이 들어 있고 · '다시 보지 않기'를 안 누른 것.
//   판은 사람 단위다 (accountEdition: 라이선스가 없으면 FREE). 작업실 대표의 판이 아니라 보는 사람 자신의 판으로 고른다:
//   공지는 '이 사람에게 하는 말'이라서 (예: FREE에게만 "PRO 할인 중")
// [기간]  관리자 화면은 한국 날짜(YYYY-MM-DD)로 고른다. 시작일 0시부터 끝 날짜 다음 날 0시 전까지 (끝 날짜 포함)
import { Injectable } from '@nestjs/common';
import sharp from 'sharp';
import { AppException } from '../../core/errors';
import { newPublicId } from '../../core/common/utils/crypto';
import { detectFileType } from '../../core/common/utils/file-type';
import { currentKstDate, kstDayStart } from '../../core/common/utils/month';
import { PrismaService } from '../../core/infra/prisma/prisma.service';
import { Prisma, SiteNotice, SiteNoticeDisplay } from '../../generated/prisma/client';
import { accountEdition } from '../plans/billing-account';
import {
  audienceIncludes,
  bodyImageIds,
  imageIdsOf,
  isSafeUrl,
  NoticeEmbed,
  normalizeAudience,
  normalizeEmbeds,
} from './site-notice.rules';

/** 관리자가 보내는 값 (admin.schema.ts SiteNoticeDto가 글자 길이·형식을 먼저 본다) */
export interface SiteNoticeInput {
  title: string;
  body: string;
  display: SiteNoticeDisplay;
  audience?: unknown;
  startsOn?: string | null;
  endsOn?: string | null;
  priority?: number;
  dismissible?: boolean;
  ctaLabel?: string | null;
  ctaUrl?: string | null;
  embeds?: unknown;
  active?: boolean;
}

/** 사용자 화면에 내보내는 모양 (관리 정보는 뺀다) */
export interface SiteNoticeView {
  id: string;
  title: string;
  body: string;
  display: SiteNoticeDisplay;
  dismissible: boolean;
  cta: { label: string; url: string } | null;
  embeds: NoticeEmbed[];
  /** 이 공지에 묶인 그림(붙임·본문)의 가로·세로. 화면이 그림을 받기 전에 같은 비율로 자리를 잡아 아래 글이 밀리지 않게 한다(CLS) */
  imageSizes: Record<string, ImageSize>;
  postedOn: string; // 홈 공지 탭에 적는 날짜 (시작 날짜, 없으면 쓴 날. 한국 날짜 YYYY-MM-DD)
}

export interface ImageSize {
  width: number;
  height: number;
}

/** 공지와 같이 읽는 그림 크기 칸 (BLOB data는 읽지 않는다) */
const IMAGE_SIZE_SELECT = {
  images: { select: { id: true, publicId: true, width: true, height: true } },
} as const;
type NoticeImageRow = { id: bigint; publicId: string; width: number | null; height: number | null };

export const NOTICE_IMAGE_MAX_BYTES = 5 * 1024 * 1024;
const NOTICE_IMAGE_EDGE = 1600; // 긴 변. 홈 카드 폭(약 800px)의 2배라 고해상도 화면에서도 선명하다
const MAX_INPUT_PIXELS = 40_000_000; // 압축 폭탄 막기 (workspace-icon.ts와 같은 기준)

const userView = (n: SiteNotice, sizes: Map<string, ImageSize>): SiteNoticeView => ({
  id: n.publicId,
  title: n.title,
  body: n.body,
  display: n.display,
  dismissible: n.dismissible,
  cta: n.ctaLabel && n.ctaUrl ? { label: n.ctaLabel, url: n.ctaUrl } : null,
  embeds: (n.embeds as unknown as NoticeEmbed[]) ?? [],
  imageSizes: Object.fromEntries(
    ((n as { images?: NoticeImageRow[] }).images ?? []).flatMap((i) => {
      const size = sizes.get(i.publicId);
      return size ? [[i.publicId, size]] : [];
    }),
  ),
  postedOn: currentKstDate(n.startsAt ?? n.createdAt),
});

/** 끝 시각(다음 날 0시) → 화면에 보일 끝 날짜(그 전날) */
const endDay = (at: Date | null) => (at ? currentKstDate(new Date(at.getTime() - 1)) : null);

@Injectable()
export class SiteNoticeService {
  constructor(private readonly prisma: PrismaService) {}

  // ---------- 관리자 ----------

  async adminList() {
    const rows = await this.prisma.siteNotice.findMany({
      orderBy: [{ active: 'desc' }, { priority: 'desc' }, { id: 'desc' }],
      take: 200,
      include: {
        createdBy: { select: { name: true } },
        _count: { select: { dismissals: true } },
        ...IMAGE_SIZE_SELECT,
      },
    });
    const sizes = await this.sizesOf(rows.flatMap((n) => n.images));
    return rows.map((n) => ({
      ...userView(n, sizes),
      audience: n.audience as string[],
      startsOn: n.startsAt ? currentKstDate(n.startsAt) : null,
      endsOn: endDay(n.endsAt),
      priority: n.priority,
      active: n.active,
      createdAt: n.createdAt.toISOString(),
      updatedAt: n.updatedAt.toISOString(),
      createdBy: n.createdBy.name,
      dismissed: n._count.dismissals,
    }));
  }

  async create(adminId: bigint, input: SiteNoticeInput): Promise<string> {
    const data = this.toData(input);
    const publicId = newPublicId();
    await this.prisma.$transaction(async (tx) => {
      const n = await tx.siteNotice.create({ data: { ...data, publicId, createdById: adminId } });
      await this.attachImages(tx, n.id, data.embeds as unknown as NoticeEmbed[], data.body);
    });
    return publicId;
  }

  async update(publicId: string, input: SiteNoticeInput): Promise<void> {
    const data = this.toData(input);
    await this.prisma.$transaction(async (tx) => {
      const n = await tx.siteNotice.findUnique({ where: { publicId }, select: { id: true } });
      if (!n) throw new AppException('NOT_FOUND', '공지를 찾을 수 없어요.');
      await tx.siteNotice.update({ where: { id: n.id }, data });
      await this.attachImages(tx, n.id, data.embeds as unknown as NoticeEmbed[], data.body);
    });
  }

  /** 지우기: 붙인 그림·'다시 보지 않기' 기록도 같이 지워진다 (외래 키 CASCADE) */
  async remove(publicId: string): Promise<{ title: string }> {
    const n = await this.prisma.siteNotice.findUnique({
      where: { publicId },
      select: { id: true, title: true },
    });
    if (!n) throw new AppException('NOT_FOUND', '공지를 찾을 수 없어요.');
    await this.prisma.siteNotice.delete({ where: { id: n.id } });
    return { title: n.title };
  }

  /** 그림 올리기: JPG·PNG·WebP를 받아 긴 변 1600px WebP로 줄여 둔다. 돌려준 id를 embeds의 image로 쓴다 */
  async uploadImage(file: Express.Multer.File | undefined): Promise<{ id: string } & ImageSize> {
    if (!file) throw new AppException('VALIDATION_FAILED', '이미지 파일을 골라 주세요.');
    if (file.size > NOTICE_IMAGE_MAX_BYTES)
      throw new AppException('FILE_TOO_LARGE', '공지 이미지는 5MB까지 올릴 수 있어요.');
    const type = detectFileType(file.buffer);
    if (!type || !['jpg', 'png', 'webp'].includes(type.ext))
      throw new AppException(
        'UNSUPPORTED_FILE_TYPE',
        '공지 이미지는 JPG·PNG·WebP만 올릴 수 있어요.',
      );
    let data: Uint8Array<ArrayBuffer>;
    let size: ImageSize;
    try {
      // resolveWithObject: 줄인 결과의 가로·세로를 같이 받는다 (회전 보정·축소 뒤의 실제 크기라 화면 비율과 같다)
      const out = await sharp(file.buffer, { limitInputPixels: MAX_INPUT_PIXELS })
        .rotate()
        .resize(NOTICE_IMAGE_EDGE, NOTICE_IMAGE_EDGE, { fit: 'inside', withoutEnlargement: true })
        .webp({ quality: 82 })
        .toBuffer({ resolveWithObject: true });
      data = new Uint8Array(out.data);
      size = { width: out.info.width, height: out.info.height };
    } catch {
      throw new AppException(
        'UNSUPPORTED_FILE_TYPE',
        '이미지를 읽을 수 없어요. 다른 파일로 올려 주세요.',
      );
    }
    const publicId = newPublicId();
    await this.prisma.siteNoticeImage.create({ data: { publicId, data, ...size } });
    return { id: publicId, ...size };
  }

  /**
   * 그림 내용. 관리자 화면(미리 보기)은 어떤 그림이든 받는다.
   * publicOnly(사용자 쪽 로그인 없는 주소)면 지금 보이는 공지(켜짐·기간 안)에 붙은 그림만 준다: 끈 공지·예약 공지·
   * 아직 공지에 안 붙인 그림이 id만 알면 새던 것을 막는다. 아니면 없는 것과 같은 404 (있는지도 알리지 않는다)
   */
  async imageBytes(publicId: string, publicOnly = false, now = new Date()): Promise<Buffer> {
    const img = await this.prisma.siteNoticeImage.findFirst({
      where: {
        publicId,
        ...(publicOnly && {
          notice: {
            active: true,
            AND: [
              { OR: [{ startsAt: null }, { startsAt: { lte: now } }] },
              { OR: [{ endsAt: null }, { endsAt: { gt: now } }] },
            ],
          },
        }),
      },
      select: { data: true },
    });
    if (!img) throw new AppException('NOT_FOUND', '이미지를 찾을 수 없어요.');
    return Buffer.from(img.data);
  }

  // ---------- 사용자 ----------

  /**
   * 지금 이 사람에게 보일 공지 (중요도 높은 것부터, 같으면 최근 것).
   * place='home'이면 홈 '공지' 탭 목록(HOME_TAB만): 띠·창과 달리 닫은 적이 있어도 남긴다 — 탭은 지난 공지를 다시 찾아 읽는 곳이라서.
   * 기본(띠·창)은 HOME_TAB을 빼서, 탭에만 둔 안내가 홈 위에 띠로 뜨지 않게 한다
   */
  async forUser(userId: bigint, now = new Date(), place?: 'home'): Promise<SiteNoticeView[]> {
    const [edition, rows] = await Promise.all([
      accountEdition(this.prisma, userId, now),
      this.prisma.siteNotice.findMany({
        where: {
          active: true,
          AND: [
            { OR: [{ startsAt: null }, { startsAt: { lte: now } }] },
            { OR: [{ endsAt: null }, { endsAt: { gt: now } }] },
          ],
          ...(place === 'home'
            ? { display: 'HOME_TAB' as const }
            : { display: { not: 'HOME_TAB' as const }, dismissals: { none: { userId } } }),
        },
        orderBy: [{ priority: 'desc' }, { id: 'desc' }],
        include: IMAGE_SIZE_SELECT,
      }),
    ]);
    // 받는 판은 JSON 배열이라 DB에서 거르지 않고 여기서 거른 "뒤에" 20개로 자른다.
    // DB에서 20개를 먼저 자르면, 중요도가 높은 다른 판 전용 공지 20개가 이 사람의 공지를 통째로 가렸다.
    // shortcut: 기간 안의 켜진 공지를 전부 읽는다(운영상 많아야 수십 개). 수백 개가 되면 판 조건을 SQL(JSON_CONTAINS)로 옮긴다
    const shown = rows.filter((n) => audienceIncludes(n.audience, edition)).slice(0, 20);
    const sizes = await this.sizesOf(shown.flatMap((n) => n.images));
    return shown.map((n) => userView(n, sizes));
  }

  /** 다시 보지 않기. 닫을 수 없게 만든 공지는 400 */
  async dismiss(userId: bigint, publicId: string): Promise<void> {
    const n = await this.prisma.siteNotice.findUnique({
      where: { publicId },
      select: { id: true, dismissible: true },
    });
    if (!n) throw new AppException('NOT_FOUND', '공지를 찾을 수 없어요.');
    if (!n.dismissible) throw new AppException('VALIDATION_FAILED', '이 공지는 닫을 수 없어요.');
    await this.prisma.siteNoticeDismissal.upsert({
      where: { noticeId_userId: { noticeId: n.id, userId } },
      create: { noticeId: n.id, userId },
      update: {},
    });
  }

  // ---------- 안쪽 ----------

  /**
   * 그림 id → 가로·세로. 크기 칸이 빈 예전 그림(칸이 생기기 전에 올린 것)은 여기서 한 번 data를 읽어 채워 둔다:
   * 따로 옮기기 스크립트를 돌리지 않아도 처음 보일 때 저절로 채워지고, 다음부터는 BLOB을 읽지 않는다.
   * 읽지 못하는 그림은 크기 없이 둔다 — 화면은 크기가 없으면 예전처럼 그린다(임의 비율로 그림을 찌그러뜨리지 않는다)
   */
  private async sizesOf(images: NoticeImageRow[]): Promise<Map<string, ImageSize>> {
    const sizes = new Map<string, ImageSize>();
    const missing: bigint[] = [];
    for (const i of images) {
      if (i.width && i.height) sizes.set(i.publicId, { width: i.width, height: i.height });
      else missing.push(i.id);
    }
    if (!missing.length) return sizes;
    const rows = await this.prisma.siteNoticeImage.findMany({
      where: { id: { in: missing } },
      select: { id: true, publicId: true, data: true },
    });
    for (const r of rows) {
      try {
        const meta = await sharp(Buffer.from(r.data)).metadata();
        if (!meta.width || !meta.height) continue;
        const size = { width: meta.width, height: meta.height };
        await this.prisma.siteNoticeImage.update({ where: { id: r.id }, data: size });
        sizes.set(r.publicId, size);
      } catch {
        // 깨진 그림: 크기 없이 둔다 (공지 목록 전체를 실패시키지 않는다)
      }
    }
    return sizes;
  }

  /** 관리자 값 → 저장할 값. 규칙에 어긋나면 400 */
  private toData(input: SiteNoticeInput) {
    const embeds = normalizeEmbeds(input.embeds);
    if ('error' in embeds) throw new AppException('VALIDATION_FAILED', embeds.error);
    const audience = normalizeAudience(input.audience);
    if (!audience)
      throw new AppException(
        'VALIDATION_FAILED',
        '받는 사람은 FREE·PRO·MAX·ENTERPRISE 중에서 골라 주세요.',
      );
    const ctaLabel = input.ctaLabel?.trim() || null;
    const ctaUrl = input.ctaUrl?.trim() || null;
    if (!!ctaLabel !== !!ctaUrl)
      throw new AppException('VALIDATION_FAILED', '버튼 문구와 링크를 함께 입력해 주세요.');
    if (ctaUrl && !isSafeUrl(ctaUrl))
      throw new AppException(
        'VALIDATION_FAILED',
        '버튼 링크는 https:// 로 시작하거나 / 로 시작하는 사이트 안 경로여야 해요.',
      );
    const startsAt = input.startsOn ? kstDayStart(input.startsOn) : null;
    const endsAt = input.endsOn ? kstDayStart(input.endsOn, 1) : null; // 끝 날짜 포함 → 다음 날 0시 전까지
    if (startsAt && endsAt && endsAt <= startsAt)
      throw new AppException('VALIDATION_FAILED', '끝 날짜가 시작 날짜보다 빨라요.');
    return {
      title: input.title,
      body: input.body,
      display: input.display,
      audience: audience as Prisma.InputJsonValue,
      startsAt,
      endsAt,
      priority: input.priority ?? 0,
      dismissible: input.dismissible ?? true,
      ctaLabel,
      ctaUrl,
      embeds: embeds.embeds as unknown as Prisma.InputJsonValue,
      ...(input.active === undefined ? {} : { active: input.active }),
    };
  }

  /** embeds·본문이 가리키는 그림을 이 공지에 묶는다. 다른 공지의 그림이거나 없는 그림이면 400 */
  private async attachImages(
    tx: Prisma.TransactionClient,
    noticeId: bigint,
    embeds: NoticeEmbed[],
    body: string,
  ) {
    // 붙임 그림 + 본문 마크다운이 가리키는 그림 (같은 그림을 둘 다에서 써도 한 번만 센다)
    const ids = [...new Set([...imageIdsOf(embeds), ...bodyImageIds(body)])];
    if (!ids.length) return;
    const done = await tx.siteNoticeImage.updateMany({
      where: { publicId: { in: ids }, OR: [{ noticeId: null }, { noticeId }] },
      data: { noticeId },
    });
    if (done.count !== ids.length)
      throw new AppException('VALIDATION_FAILED', '그림을 다시 올려 주세요.');
  }
}
