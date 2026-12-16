// 프로젝트 파일(제품 사진·레퍼런스 등) 업로드·조회·다운로드·삭제 로직. (기능 명세 D-1 ~ D-3)
//
// [업로드 한 건의 흐름]
//   1) 권한 확인 (참여자 = 광고주도 업로드 가능)
//   2) 파일 내용으로 실제 형식 판별 → 허용 형식이 아니면 415  (크기 제한 413은 multer가 먼저 처리)
//   3) 이미지면 가로·세로 크기를 읽고 400px 썸네일(webp)을 만든다
//   4) 저장소(core/infra/storage)에 원본·썸네일 저장 → DB(files)에 기록 → 활동 기록
//      저장소 쓰기나 DB 기록이 실패하면 저장소에 올린 파일을 지워서 주인 없는 파일이 남지 않게 한다
//
// [보관된 프로젝트]
//   업로드·삭제는 409 PROJECT_ARCHIVED. 목록·다운로드는 그대로 된다. (access.service.ts 상단 주석)
//   AI 시안 이미지 저장(saveDraftImage)은 이미 시작된 생성 작업의 마무리라 보관과 관계없이 저장한다.
//
// [다운로드]
//   download API(로그인 필요)가 권한을 확인한 뒤 10분짜리 서명 URL을 만들어 준다.
//   실제 파일은 그 URL(content API, 로그인 불필요)로 받는다. 이유는 core/common/utils/signed-url.ts 참고.
//
// [종류별로 만드는 곳]
//   PRODUCT_PHOTO·REFERENCE·ETC : 일반 업로드 (이 파일의 upload, 메모리로 받음)
//   DRAFT_IMAGE                 : AI 시안 생성 (saveDraftImage)
//   DELIVERABLE                 : 납품 (storeDeliverable, 영상이 있어 임시 파일로 받음 → delivery.service.ts)
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DeliveryStatus, FileKind, Prisma } from '../../generated/prisma/client';
import { createHash } from 'node:crypto';
import { crc32 } from 'node:zlib';
import { createReadStream } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import { Readable } from 'node:stream';
import sharp from 'sharp';
import type { ByteRange } from '../../core/common/utils/byte-range';
import { newPublicId, sha256 } from '../../core/common/utils/crypto';
import {
  DELIVERY_EXTS,
  detectFileType,
  DRAFT_IMAGE_EXTS,
  FILE_TYPE_HEAD_BYTES,
  PHOTO_EXTS,
  UPLOAD_EXTS,
} from '../../core/common/utils/file-type';
import {
  bucketedExpiry,
  SignedFileRef,
  signFileRef,
  verifyFileRef,
} from '../../core/common/utils/signed-url';
import { Env } from '../../core/config/env.validation';
import { assertSigningSecret, configuredFileUrlSecret } from '../../core/config/file-url-secret';
import { AppException } from '../../core/errors';
import { PrismaService } from '../../core/infra/prisma/prisma.service';
import { StorageService } from '../../core/infra/storage/storage.service';
import {
  FileView,
  hasThumbnail,
  MAX_THUMBNAIL_INPUT_PIXELS,
  previewKeyOf,
  thumbnailKeyOf,
  THUMBNAIL_MIME_TYPES,
  toFileView,
} from './file.model';
import { FileVariant, UPLOADABLE_KINDS } from './file.schema';
import { AccessService, assertNotArchived, projectNotFound } from '../workspaces/access.service';
import { ActivityLogService } from '../activities/activity-log.service';
import { assertFileAllowed } from '../plans/billing-account';
import { withTypeExtension } from '../../core/common/utils/type-extension';
// 업로드 파일 이름 정리 (latin1 깨짐 복구, NFC, 제어 문자·경로 문자, 끝 공백·점, 실제 형식 확장자, 길이)
import {
  decodeUploadFileName,
  encodeDispositionName,
} from '../../core/common/utils/upload-file-name';
import { PERSON_REF_SELECT, toPersonRef } from '../projects/project.model';
import { TrashInfo, trashCutoff, trashDaysLeft } from '../trash/trash';

// 휴지통 주기 정리 한 번에 지우는 최대 건수 (한 주기가 너무 오래 걸리지 않게. 남은 것은 다음 주기에)
const PURGE_BATCH = 200;

/** 휴지통의 자료 파일 (GET /projects/:pid/trash) */
export type TrashedFileView = FileView & TrashInfo & { canRestore: boolean };

// 썸네일 최대 크기 (가로·세로 중 긴 쪽 기준, 비율 유지)
const THUMBNAIL_SIZE = 400;
// 크게 보기 창(PhotoViewer)의 실제 표시 폭은 고해상도 화면에서도 1600px 안팎이다. 그보다 크면 받는 시간만 길어진다
const PREVIEW_SIZE = 1600;

// 썸네일 화소 상한(MAX_THUMBNAIL_INPUT_PIXELS)은 응답의 hasThumbnail도 같은 값을 써야 해서 file.model.ts에 있다

/** 서명 URL로 연 파일 (openContent). 응답 헤더에 쓸 값 + 실제로 여는 함수 */
export interface FileContent {
  size: number; // 파일 전체 바이트 수 (Range 요청이어도 전체 크기)
  type: string; // Content-Type
  disposition: string; // Content-Disposition
  maxAgeSec: number; // 서명이 만료될 때까지 남은 초 (브라우저 캐시 시간)
  /** 파일(range가 있으면 그 구간)을 연다. 저장소에서 사라졌으면 404 */
  open: (range?: ByteRange) => Promise<Readable>;
}

/** 서명 URL 발급 결과 */
export interface DownloadUrl {
  url: string;
  expiresAt: string;
}

/** multer가 넘겨주는 업로드 파일 중 우리가 쓰는 값만 */
/** prepareDraftImage가 저장소에 써 둔 시안 이미지 (아직 DB 행 없음) */
export interface PreparedDraftImage {
  publicId: string;
  storageKey: string;
  type: NonNullable<ReturnType<typeof detectFileType>>;
  width: number | null;
  height: number | null;
  hasThumbnail: boolean; // 썸네일·크게 보기용을 같이 썼는지 (지울 때 같이 지운다)
}

export interface UploadedFile {
  buffer: Buffer;
  originalname: string;
}

@Injectable()
export class FileService {
  private readonly logger = new Logger(FileService.name);
  private readonly urlSecret: string;

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly access: AccessService,
    private readonly activity: ActivityLogService,
    private readonly config: ConfigService<Env, true>,
  ) {
    // FILE_URL_SECRET이 없으면 JWT 비밀키에서 "용도가 다른" 키를 파생한다.
    // 같은 키를 그대로 두 용도에 쓰지 않기 위해 접두사를 붙여 해시한다.
    // .env에 "FILE_URL_SECRET=" 처럼 빈 값으로 둔 경우도 "없음"으로 본다 (core/config/file-url-secret.ts 참고).
    // 빈 문자열을 그대로 키로 쓰면 누구나 같은 서명을 계산할 수 있으므로, 최종 키 길이도 한 번 더 확인한다
    this.urlSecret =
      configuredFileUrlSecret(this.config) ??
      sha256(`file-url:${this.config.get('JWT_ACCESS_SECRET', { infer: true })}`);
    assertSigningSecret('FILE_URL_SECRET', this.urlSecret);
  }

  /**
   * 업로드 (D-1). 최소 권한 참여자
   * 실패: 400 VALIDATION_FAILED (file 없음), 413 FILE_TOO_LARGE, 415 UNSUPPORTED_FILE_TYPE,
   *       409 PROJECT_ARCHIVED (보관된 프로젝트. 업로드 가드가 본문을 받기 전에 먼저 거절한다)
   */
  async upload(
    userId: bigint,
    pid: string,
    file: UploadedFile | undefined,
    kind: FileKind,
  ): Promise<FileView> {
    const access = await this.access.requireProject(userId, pid, 'VIEW', { write: true });
    const { project } = access;
    if (!file) throw new AppException('VALIDATION_FAILED', '올릴 파일을 골라 주세요.');

    // 사진 칸(제품·참고)은 사진만, 문서(ETC)는 PDF까지 받는다 (file-type.ts PHOTO_EXTS)
    const { type, width, height, thumbnail, preview } = await this.inspect(
      file.buffer,
      kind === 'ETC' ? UPLOAD_EXTS : PHOTO_EXTS,
    );

    const publicId = newPublicId();
    const storageKey = `projects/${project.publicId}/${publicId}.${type.ext}`;

    // 저장소 쓰기도 try 안에 둔다. 원본은 저장됐는데 썸네일 저장이 실패(디스크 부족 등)하는 경우에도
    // 아래 catch가 원본을 지워야, DB 기록 없는 파일이 저장소에 남지 않는다.
    try {
      await this.storage.put(storageKey, file.buffer);
      if (thumbnail) await this.storage.put(thumbnailKeyOf(storageKey), thumbnail);
      if (preview) await this.storage.put(previewKeyOf(storageKey), preview);
      const saved = await this.prisma.$transaction(async (tx) => {
        // [잠금 순서: 워크스페이스 행 → 프로젝트 행]  (access.service.ts lockWorkspaceShared)
        // 아래 files INSERT는 외래 키 확인으로 프로젝트 행에, 이어지는 활동 기록 INSERT는 워크스페이스 행에 공유 잠금을 건다.
        // 그대로 두면 "프로젝트 → 워크스페이스" 순서가 되어, 워크스페이스 행을 먼저 잡고 프로젝트 행을 잠그는 요청
        // (시안 생성: 워크스페이스 FOR SHARE → 프로젝트 FOR UPDATE)과 같은 프로젝트에서 겹치면
        // 서로를 기다려 DB가 한쪽을 교착으로 취소한다(500). 워크스페이스 행을 먼저 공유 잠금으로 잡아 순서를 맞춘다.
        // 삭제 여부도 잠근 뒤 확인한다. 앞의 requireProject 확인 뒤 워크스페이스·프로젝트 삭제가 먼저 커밋됐다면
        // 여기서 404로 끝나, 아무도 정리하지 않는 행·파일이 새로 생기지 않는다.
        // 프로젝트 보관·종료도 같은 잠금 읽기로 다시 본다(409): 이미지 처리·저장소 쓰기를 기다리는 사이 읽기 전용이 된
        // 프로젝트에 자료가 뒤늦게 붙지 않게 한다. 실패하면 아래 catch가 저장소에 올린 파일을 지운다
        await this.access.lockWritableProject(tx, project, access);
        // 그 사이 이 사람이 프로젝트에서 빠졌으면(멤버 내보내기·광고주 제외 등) 404. VIEW(광고주)도 올릴 수 있는 정책은 그대로다
        await this.access.assertStillCanView(tx, project, userId);
        // 판별 '프로젝트마다 자료 수' 한도 (판은 이 작업실 대표의 것, 관리자 '요금제'에서 정함). 넘으면 403 PLAN_LIMIT_REACHED,
        // 저장소에 먼저 올린 파일은 아래 catch가 지운다
        await assertFileAllowed(
          tx,
          project.workspaceId,
          project.id,
          this.config.get('PLAN_CREATE_LIMITS', { infer: true }) === 'on',
        );
        const f = await tx.file.create({
          data: {
            publicId,
            projectId: project.id,
            uploadedById: userId,
            kind,
            originalName: decodeUploadFileName(file.originalname, type.mime),
            mimeType: type.mime,
            sizeBytes: file.buffer.length,
            storageKey,
            width,
            height,
            checksumSha256: createHash('sha256').update(file.buffer).digest('hex'),
          },
          include: { uploadedBy: { select: PERSON_REF_SELECT } },
        });
        await this.activity.record(tx, {
          workspaceId: project.workspaceId,
          projectId: project.id,
          actorId: userId,
          action: 'file.uploaded',
          targetType: 'file',
          targetId: f.id,
          payload: { fileId: f.publicId, name: f.originalName, kind },
        });
        return f;
      });
      return toFileView(saved);
    } catch (e) {
      // 저장소 쓰기 또는 DB 기록 실패 → 저장소에 올린 파일 정리 후 원래 오류를 그대로 던진다
      // (remove는 없는 파일이어도 오류를 내지 않으므로, 어디까지 저장됐는지 따지지 않고 둘 다 지운다)
      // 정리마저 실패해도(저장소 장애 등) 원래 오류를 던진다. 정리 오류가 원인을 덮으면 원인을 알 수 없게 된다
      await this.cleanupAfterFailure(storageKey, thumbnail !== null);
      throw e;
    }
  }

  /** 파일 목록 (최근 업로드 순, 삭제된 것 제외) (D-2). 최소 권한 참여자 */
  async list(userId: bigint, pid: string, kind?: FileKind): Promise<FileView[]> {
    const { project } = await this.access.requireProject(userId, pid, 'VIEW');
    const files = await this.prisma.file.findMany({
      // AI 시안 이미지는 시안 API에서, 납품 파일은 납품 API에서 본다. 파일 목록에는 일반 업로드만
      where: {
        projectId: project.id,
        deletedAt: null,
        kind: kind ?? { in: [...UPLOADABLE_KINDS] },
      },
      include: { uploadedBy: { select: PERSON_REF_SELECT } },
      orderBy: { createdAt: 'desc' },
    });
    return files.map(toFileView);
  }

  /**
   * 다운로드용 서명 URL 발급 (D-3). 최소 권한 참여자
   * 실패: 404 NOT_FOUND (파일 없음·권한 없음·썸네일 없는 형식)
   */
  async createDownloadUrl(userId: bigint, fid: string, variant: FileVariant): Promise<DownloadUrl> {
    const file = await this.findWithAccess(userId, fid);
    // 형식뿐 아니라 화소 상한을 넘어 썸네일을 건너뛴 이미지도 미리보기가 없다 (hasThumbnail)
    if (variant === 'thumbnail' && !hasThumbnail(file)) {
      throw new AppException('NOT_FOUND', '이 파일 형식은 미리보기가 없어요.');
    }
    // 크게 보기용이 없는 형식(HEIC·큰 이미지 등)은 원본 URL을 준다: 화면은 "크게 보기"만 부르면 되고, 어떤 형식인지 몰라도 된다
    return this.signedUrl(fid, variant === 'preview' && !hasThumbnail(file) ? 'original' : variant);
  }

  /**
   * 서명 URL을 만든다. 권한 확인은 하지 않으므로, 호출하는 쪽이 먼저 확인해야 한다.
   * (createDownloadUrl, 공유 링크 열람 share-link.service.ts)
   */
  signedUrl(fid: string, variant: FileVariant): DownloadUrl {
    return this.signContentUrl(`/api/v1/files/${fid}/content`, { variant }, (expiresAt) => ({
      fileId: fid,
      variant,
      expiresAt,
    }));
  }

  /**
   * 납품 회차 ZIP의 서명 URL (10분). 권한 확인은 하지 않으므로 호출하는 쪽이 먼저 확인해야 한다.
   * (domains/deliveries/delivery-archive.service.ts, 공유 링크 열람)
   * 파일 서명과 같은 비밀키를 쓰지만 서명 대상을 "delivery:<회차ID>" + 종류 "zip"으로 둬서,
   * 파일 URL의 서명을 ZIP에 쓰거나 그 반대로 쓸 수 없다 (파일 content API는 variant가 original·thumbnail만 받는다).
   */
  signedArchiveUrl(did: string): DownloadUrl {
    return this.signContentUrl(`/api/v1/deliveries/${did}/content`, {}, (expiresAt) =>
      archiveRef(did, expiresAt),
    );
  }

  /** signedArchiveUrl로 만든 서명이 맞고 아직 만료되지 않았으면 true */
  verifyArchiveUrl(did: string, exp: number, sig: string): boolean {
    return verifyFileRef(archiveRef(did, exp), sig, this.urlSecret);
  }

  /** 10분짜리 서명 URL을 만든다 (signedUrl·signedArchiveUrl 공통). 쿼리는 query → exp → sig 순서 */
  private signContentUrl(
    path: string,
    query: Record<string, string>,
    refOf: (expiresAt: number) => SignedFileRef,
  ): DownloadUrl {
    const expiresAt = bucketedExpiry(); // 5분 단위로 맞춰 같은 파일의 URL이 한동안 같게 (브라우저 캐시, signed-url.ts)
    const url = new URL(path, this.config.get('API_PUBLIC_URL', { infer: true }));
    for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
    url.searchParams.set('exp', String(expiresAt));
    url.searchParams.set('sig', signFileRef(refOf(expiresAt), this.urlSecret));
    return { url: url.toString(), expiresAt: new Date(expiresAt * 1000).toISOString() };
  }

  /** 저장소의 원본(과 썸네일)을 지운다. remove는 없는 파일이어도 오류를 내지 않는다 */
  private async removeStored(storageKey: string, withThumbnail: boolean): Promise<void> {
    await this.storage.remove(storageKey);
    if (withThumbnail) {
      await this.storage.remove(thumbnailKeyOf(storageKey));
      await this.storage.remove(previewKeyOf(storageKey)); // 썸네일을 만든 이미지는 크게 보기용도 같이 만든다
    }
  }

  /** 실패한 저장의 뒷정리. 정리 오류는 로그로만 남겨, 호출한 쪽이 원래 오류를 그대로 던지게 한다 */
  private async cleanupAfterFailure(storageKey: string, withThumbnail: boolean): Promise<void> {
    try {
      await this.removeStored(storageKey, withThumbnail);
    } catch (e) {
      this.logger.error(`저장 실패 뒷정리: 저장소 파일 ${storageKey} 삭제 실패: ${String(e)}`);
    }
  }

  /**
   * 서명 URL로 파일 내용 열기. 로그인 없이 호출되므로 서명이 유일한 권한 확인이다.
   * 파일 크기·형식을 먼저 돌려주고, 실제로 여는 일(open)은 호출한 쪽이 Range 요청을 본 뒤에 한다 (files.controller.ts content).
   * 실패: 404 NOT_FOUND (서명 불일치·만료·삭제된 파일 모두 같은 응답)
   */
  async openContent(
    fid: string,
    variant: FileVariant,
    exp: number,
    sig: string,
  ): Promise<FileContent> {
    const notFound = () =>
      new AppException('NOT_FOUND', '파일을 찾을 수 없거나 링크가 만료됐어요.');
    if (!verifyFileRef({ fileId: fid, variant, expiresAt: exp }, sig, this.urlSecret)) {
      throw notFound();
    }
    // 파일뿐 아니라 프로젝트·워크스페이스가 삭제된 경우에도 이미 발급한 링크로 열 수 없다.
    const record = await this.prisma.file.findFirst({
      where: {
        publicId: fid,
        deletedAt: null,
        project: { deletedAt: null, workspace: { deletedAt: null } },
      },
    });
    if (!record) throw notFound();

    const isThumb = variant === 'thumbnail';
    let key = isThumb ? thumbnailKeyOf(record.storageKey) : record.storageKey;
    // 크게 보기용이 아직 없으면(이 기능 전에 올린 파일을 백필이 아직 못 만든 경우) 원본으로 대신 보낸다 — 화면이 깨지지 않게
    let isPreview = false;
    if (variant === 'preview') {
      const pk = previewKeyOf(record.storageKey);
      const has = await this.storage.size(pk).then(
        () => true,
        () => false,
      );
      if (has) {
        key = pk;
        isPreview = true;
      }
    }
    // 크기를 먼저 확인한다: 저장소에 파일이 없으면 여기서 404, 있으면 Range 요청의 구간을 이 크기로 판단한다
    const size = await this.storage.size(key).catch(() => {
      throw notFound();
    });

    // 이름의 확장자를 실제 형식과 맞춘다 (type-extension.ts). 저장할 때 길이를 맞추며 확장자가 잘린 이름도 여기서 맞춰진다
    const name = isThumb
      ? `${record.originalName}.thumb.webp`
      : isPreview
        ? `${record.originalName}.preview.webp`
        : withTypeExtension(record.originalName, record.mimeType);
    return {
      size,
      type: isThumb || isPreview ? 'image/webp' : record.mimeType,
      // inline: 브라우저에서 바로 보여준다 (이미지·PDF 미리보기). 저장은 프론트에서 download 속성으로
      // filename*: 한글 파일명이 깨지지 않도록 UTF-8로 인코딩한 이름 (RFC 5987)
      disposition: `inline; filename*=UTF-8''${encodeDispositionName(name)}`,
      maxAgeSec: Math.max(0, exp - Math.floor(Date.now() / 1000)),
      open: async (range) => {
        try {
          return (await this.storage.read(key, range)).stream;
        } catch (e) {
          // 크기 확인과 여는 사이에 파일이 없어졌으면 처음부터 없던 것과 같은 404.
          // 그 밖의 실패(fd 한도 EMFILE, 권한 EACCES 등)는 서버 문제라 그대로 던져 500으로 (원문은 서버 로그에만 남는다)
          if ((e as NodeJS.ErrnoException).code === 'ENOENT') throw notFound();
          throw e;
        }
      },
    };
  }

  /**
   * 삭제 (소프트) (D-2). 종류별 권한:
   *   PRODUCT_PHOTO·REFERENCE·ETC : 업로더 본인 또는 워크스페이스 MANAGER 이상
   *   DRAFT_IMAGE                 : 아무도 삭제할 수 없다 (403)
   *   DELIVERABLE                 : MANAGER·담당자, 준비 중(PREPARING) 회차의 파일만 (아니면 409)
   * DB에는 deleted_at만 채우고 저장소의 실제 파일은 남겨둔다. (실수로 지운 파일 복구 여지)
   * 보관된 프로젝트의 파일은 정리된 기록으로 두고 지우지 않는다 (권한 확인 뒤 409 PROJECT_ARCHIVED).
   * 실패: 403 FORBIDDEN, 404 NOT_FOUND, 409 INVALID_DELIVERY_STATE, 409 PROJECT_ARCHIVED
   */
  async remove(userId: bigint, fid: string): Promise<void> {
    const file = await this.findWithAccess(userId, fid);
    // 시안 이미지는 승인 기록의 근거라서 개별 삭제를 막는다 (시안 묶음 보관으로 정리)
    if (file.kind === 'DRAFT_IMAGE') {
      throw new AppException('FORBIDDEN', 'AI 시안 이미지는 지울 수 없어요.');
    }
    if (file.kind === 'DELIVERABLE') {
      // 납품 파일은 납품하기 전(PREPARING)에만, 납품을 준비하는 사람(MANAGER·담당자)이 뺄 수 있다.
      // 납품한 뒤에 지우면 광고주가 받은 것과 기록이 달라진다
      if (!file.access.canEdit) {
        throw new AppException('FORBIDDEN', '납품 파일은 관리자·담당자만 지울 수 있어요.');
      }
      if (file.delivery?.status !== 'PREPARING') throw notPreparingForRemove();
    } else if (file.uploadedById !== userId && !file.access.canManage) {
      throw new AppException('FORBIDDEN', '올린 사람이나 관리자만 지울 수 있어요.');
    }
    assertNotArchived(file.access.project, file.access); // 보관·종료 409, 문구는 요청한 사람에게 맞춘다
    await this.prisma.$transaction(async (tx) => {
      if (file.kind === 'DELIVERABLE' && file.deliveryId !== null) {
        // 위의 PREPARING 확인은 잠그지 않고 읽은 값이라, 그 사이 같은 회차의 납품(send)이 끝났을 수 있다.
        // 회차 행을 잠그고 다시 확인한다. send도 회차 행을 먼저 잠그므로 둘은 순서대로 처리된다:
        //   - send가 먼저면 여기서 SENT를 보고 거절 → 납품한 파일이 그대로 남는다
        //   - 삭제가 먼저면 send는 이 트랜잭션이 끝난 뒤 남은 파일 수를 세고, 0개면 납품을 거절한다
        // (delivery.service.ts addFile과 같은 방식)
        const [row] = await tx.$queryRaw<{ status: DeliveryStatus }[]>`
          SELECT status FROM deliveries WHERE id = ${file.deliveryId} FOR UPDATE`;
        // 그 사이 폐기(DISCARDED)된 회차도 여기서 거절된다 (폐기가 파일을 이미 함께 소프트 삭제했다)
        if (row?.status !== 'PREPARING') throw notPreparingForRemove();
      }
      // 위의 findWithAccess는 트랜잭션 밖에서 "아직 삭제되지 않음"을 읽은 값이라, 같은 파일의 삭제 요청이 둘 겹치면
      // (두 번 누르기, 재시도) 둘 다 통과할 수 있다. where에 deletedAt: null을 넣어 "아직 삭제되지 않은 경우에만" 바꾼다.
      // UPDATE가 행을 잠그므로 둘 중 하나만 바뀌고, 나중 요청은 count 0을 보고 404로 끝난다
      // → 처음 삭제한 시각을 덮어쓰지 않고, 삭제 활동 기록도 한 번만 남는다.
      // (납품 파일은 위에서 회차 행을 잠가 순서가 정해지지만, 두 번째 요청도 회차는 여전히 PREPARING이라 이 조건으로 거른다)
      // deletedById: 휴지통 목록에 "누가 지웠는지"를 보여 준다 (자료 파일은 30일 안에 되살릴 수 있다, restore)
      const { count } = await tx.file.updateMany({
        where: { id: file.id, deletedAt: null },
        data: { deletedAt: new Date(), deletedById: userId },
      });
      if (count === 0) throw new AppException('NOT_FOUND', '파일을 찾을 수 없어요.');
      // 납품 파일은 PREPARING 회차에서만 지울 수 있고, 그 회차는 광고주에게 보이지 않는 준비 단계다.
      // 추가(delivery.file_added)와 마찬가지로 팀 내부 활동(delivery.file_removed)으로 남긴다.
      // file.deleted로 남기면 광고주 활동 기록(CLIENT_VISIBLE_ACTIONS)에 본 적 없는 준비 파일의 이름이 나온다.
      const isDeliverable = file.kind === 'DELIVERABLE';
      await this.activity.record(tx, {
        workspaceId: file.access.project.workspaceId,
        projectId: file.projectId,
        actorId: userId,
        action: isDeliverable ? 'delivery.file_removed' : 'file.deleted',
        targetType: 'file',
        targetId: file.id,
        payload: {
          ...(isDeliverable && { deliveryId: file.delivery?.publicId }),
          fileId: file.publicId,
          name: file.originalName,
        },
      });
    });
  }

  /**
   * 자료 종류 바꾸기 (예: 참고 사진으로 잘못 올린 것을 제품 사진으로). [권한] 올린 사람 또는 MANAGER (지우기와 같다)
   * 올린 자료(제품·참고·문서)끼리만 바꾼다. 사진 칸으로는 사진만 (PDF는 문서에만, 업로드 규칙과 같다)
   * 활동 기록은 남기지 않는다: 같은 자료의 칸만 옮기는 정리라 소식에 띄울 일이 아니다
   */
  async changeKind(userId: bigint, fid: string, kind: FileKind): Promise<FileView> {
    const file = await this.findWithAccess(userId, fid);
    if (!(UPLOADABLE_KINDS as readonly string[]).includes(file.kind)) {
      throw new AppException('FORBIDDEN', '올린 자료만 종류를 바꿀 수 있어요.');
    }
    if (file.uploadedById !== userId && !file.access.canManage) {
      throw new AppException('FORBIDDEN', '올린 사람이나 관리자만 바꿀 수 있어요.');
    }
    if (kind !== 'ETC' && !file.mimeType.startsWith('image/')) {
      throw new AppException('VALIDATION_FAILED', '사진 칸으로는 사진만 옮길 수 있어요.');
    }
    assertNotArchived(file.access.project, file.access);
    const { count } = await this.prisma.file.updateMany({
      where: { id: file.id, deletedAt: null },
      data: { kind },
    });
    if (count === 0) throw new AppException('NOT_FOUND', '파일을 찾을 수 없어요.');
    const updated = await this.prisma.file.findUniqueOrThrow({
      where: { id: file.id },
      include: { uploadedBy: { select: PERSON_REF_SELECT } },
    });
    return toFileView(updated);
  }

  // ---------- 휴지통 (domains/trash/trash.ts) ----------

  /**
   * 휴지통의 자료 파일 바로 지우기 (30일을 기다리지 않고). [권한] 올린 사람 또는 MANAGER (되살리기와 같다)
   * 행을 지운 뒤 저장소 파일을 지운다 (purgeExpiredTrash와 같은 순서: 행이 없으면 아무도 열 수 없다).
   * 보관된 프로젝트에서도 지울 수 있다: 이미 휴지통에 있는 것을 비우는 일이라 기록을 바꾸지 않는다
   */
  async purge(userId: bigint, fid: string): Promise<void> {
    const notInTrash = () => new AppException('NOT_FOUND', '휴지통에서 파일을 찾을 수 없어요.');
    const file = await this.prisma.file.findFirst({
      where: { publicId: fid, kind: { in: [...UPLOADABLE_KINDS] }, deletedAt: { not: null } },
      include: { project: { select: { publicId: true } } },
    });
    if (!file) throw notInTrash();
    const access = await this.access.requireProject(userId, file.project.publicId, 'VIEW');
    if (file.uploadedById !== userId && !access.canManage) {
      throw new AppException('FORBIDDEN', '올린 사람이나 관리자만 지울 수 있어요.');
    }
    // 아직 휴지통에 있을 때만 지운다 (그 사이 되살렸으면 0 → 404)
    const { count } = await this.prisma.file.deleteMany({
      where: { id: file.id, deletedAt: { not: null } },
    });
    if (count === 0) throw notInTrash();
    try {
      await this.removeStored(file.storageKey, THUMBNAIL_MIME_TYPES.includes(file.mimeType));
    } catch (e) {
      this.logger.error(
        `휴지통 바로 지우기: 저장소 파일 ${file.storageKey} 삭제 실패: ${String(e)}`,
      );
    }
  }

  /**
   * 프로젝트 휴지통: 30일 안에 지운 자료 파일 (최근에 지운 순). 최소 권한 참여자 (파일 목록과 같은 범위)
   * 납품 파일·시안 이미지는 되살릴 수 없어 나오지 않는다 (trash.ts 상단 주석)
   * canRestore: 지금 이 사람이 되살릴 수 있는지 (올린 사람 또는 MANAGER. 지울 수 있는 사람과 같다)
   */
  async listTrash(userId: bigint, pid: string): Promise<TrashedFileView[]> {
    const access = await this.access.requireProject(userId, pid, 'VIEW');
    const now = new Date();
    const files = await this.prisma.file.findMany({
      where: {
        projectId: access.project.id,
        kind: { in: [...UPLOADABLE_KINDS] },
        deletedAt: { gte: trashCutoff(now) },
      },
      include: {
        uploadedBy: { select: PERSON_REF_SELECT },
        deletedBy: { select: PERSON_REF_SELECT },
      },
      orderBy: { deletedAt: 'desc' },
    });
    return files.map((f) => ({
      ...toFileView(f),
      deletedAt: f.deletedAt!.toISOString(),
      deletedBy: f.deletedBy ? toPersonRef(f.deletedBy) : null,
      daysLeft: trashDaysLeft(f.deletedAt!, now),
      canRestore: f.uploadedById === userId || access.canManage,
    }));
  }

  /**
   * 휴지통의 자료 파일 되살리기. [권한] 올린 사람 또는 MANAGER (삭제와 같다)
   * 되살린 파일은 원래 자리(같은 종류의 파일 목록)로 돌아가고, 활동 기록 file.restored를 남긴다.
   * 실패: 404 NOT_FOUND (없음·권한 없음·30일 지남·이미 되살림), 403 FORBIDDEN, 409 PROJECT_ARCHIVED·PROJECT_CLOSED
   */
  async restore(userId: bigint, fid: string): Promise<FileView> {
    const notInTrash = () => new AppException('NOT_FOUND', '휴지통에서 파일을 찾을 수 없어요.');
    const file = await this.prisma.file.findFirst({
      where: {
        publicId: fid,
        kind: { in: [...UPLOADABLE_KINDS] },
        deletedAt: { gte: trashCutoff() },
      },
      include: { project: { select: { publicId: true } } },
    });
    if (!file) throw notInTrash();
    // 프로젝트 권한이 없으면 404 (파일이 있는지도 숨긴다)
    const access = await this.access.requireProject(userId, file.project.publicId, 'VIEW');
    if (file.uploadedById !== userId && !access.canManage) {
      throw new AppException('FORBIDDEN', '올린 사람이나 관리자만 되살릴 수 있어요.');
    }
    // 보관·종료된 프로젝트는 지울 수 없는 것처럼 되살릴 수도 없다 (정리된 기록으로 둔다)
    assertNotArchived(access.project, access);
    const restored = await this.prisma.$transaction(async (tx) => {
      // 잠금 순서·삭제 확인은 업로드와 같다 (upload의 [잠금 순서] 주석). 그 사이 작업실이 지워졌으면 404
      await this.access.lockLiveWorkspaceShared(tx, access.project.workspaceId, projectNotFound);
      // "아직 휴지통에 있고 30일 안"일 때만 바꾼다. 두 번 누르기·주기 정리와 겹쳐도 한 번만 되살아나고 기록도 한 번만 남는다
      const { count } = await tx.file.updateMany({
        where: { id: file.id, deletedAt: { gte: trashCutoff() } },
        data: { deletedAt: null, deletedById: null },
      });
      if (count === 0) throw notInTrash();
      await this.activity.record(tx, {
        workspaceId: access.project.workspaceId,
        projectId: file.projectId,
        actorId: userId,
        action: 'file.restored',
        targetType: 'file',
        targetId: file.id,
        payload: { fileId: file.publicId, name: file.originalName, kind: file.kind },
      });
      return tx.file.findUniqueOrThrow({
        where: { id: file.id },
        include: { uploadedBy: { select: PERSON_REF_SELECT } },
      });
    });
    return toFileView(restored);
  }

  /**
   * 30일이 지난 휴지통 자료를 저장소와 DB에서 지운다 (trash.sweeper.ts가 주기적으로 부른다). 지운 건수를 돌려준다.
   * 한 번에 PURGE_BATCH건까지만 본다. 남은 것은 다음 주기에 이어서 지운다.
   *
   * [행을 먼저 지우고 저장소 파일을 나중에 지우는 이유]
   *   반대 순서면, 저장소 파일을 지운 뒤 행을 지우기 전에 되살리기가 끼어들 때 "파일 없는 자료"가 목록에 돌아온다.
   *   행 삭제를 "아직 30일이 지난 채로 휴지통에 있음" 조건으로 하면, 되살리기와 겹쳐도 둘 중 하나만 이긴다.
   *   행을 지운 뒤 저장소 삭제가 실패하면 주인 없는 파일이 남지만 아무도 열 수 없고(행이 없어 서명 URL을 못 만든다),
   *   로그로 남겨 운영자가 정리할 수 있다.
   */
  async purgeExpiredTrash(now = new Date()): Promise<number> {
    const cutoff = trashCutoff(now);
    const expired = await this.prisma.file.findMany({
      where: { kind: { in: [...UPLOADABLE_KINDS] }, deletedAt: { lt: cutoff } },
      select: { id: true, storageKey: true, mimeType: true },
      orderBy: { deletedAt: 'asc' },
      take: PURGE_BATCH,
    });
    if (expired.length === 0) return 0;
    // [한 번에 지우되, 행마다 "아직 30일이 지난 채로 휴지통에 있음"을 확인하는 이유]
    //   전에는 파일마다 조건부 deleteMany를 한 번씩(최대 200번) 보냈다. 조건을 그대로 두고 한 번에 지우되,
    //   실제로 지운 행만 저장소에서 지워야 하므로(그 사이 되살린 파일의 원본을 지우면 안 된다) 같은 조건으로
    //   잠금 읽기(FOR UPDATE)해 지울 행을 먼저 정한다. 잠근 행은 커밋까지 되살리기가 바꾸지 못하므로,
    //   잠금 읽기로 고른 행 = 실제로 지워지는 행이다. 되살리기가 먼저 커밋됐으면 deleted_at이 바뀌어 여기서 빠진다.
    const purgedIds = await this.prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<{ id: bigint }[]>`
        SELECT id FROM files
        WHERE id IN (${Prisma.join(expired.map((f) => f.id))}) AND deleted_at < ${cutoff}
        FOR UPDATE`;
      const ids = rows.map((r) => r.id);
      if (ids.length > 0) await tx.file.deleteMany({ where: { id: { in: ids } } });
      return new Set(ids.map(String)); // bigint는 Set에서 값으로 비교되지 않아 문자열로 바꾼다
    });
    let purged = 0;
    for (const f of expired) {
      if (!purgedIds.has(String(f.id))) continue; // 그 사이 되살림
      purged++;
      // 저장소 삭제 실패는 이 파일만 남기고 다음 파일로 넘어간다 (위 주석: 행이 없어 아무도 열 수 없는 파일, 운영자가 로그로 정리)
      try {
        await this.removeStored(f.storageKey, THUMBNAIL_MIME_TYPES.includes(f.mimeType));
      } catch (e) {
        this.logger.error(`휴지통 정리: 저장소 파일 ${f.storageKey} 삭제 실패: ${String(e)}`);
      }
    }
    return purged;
  }

  /** 파일을 찾고, 그 파일이 속한 프로젝트의 참여자인지 확인한다. 아니면 404 */
  private async findWithAccess(userId: bigint, fid: string) {
    const file = await this.prisma.file.findFirst({
      where: { publicId: fid, deletedAt: null },
      include: {
        project: { select: { publicId: true } },
        draftVersion: { select: { reviewStatus: true, status: true } },
        delivery: { select: { status: true, publicId: true } },
      },
    });
    if (!file) throw new AppException('NOT_FOUND', '파일을 찾을 수 없어요.');
    // 시안 이미지는 생성 결과가 반영된(READY) 버전의 것만 준다 (팀원 포함 모두).
    // 생성 중 버전에는 저장 도중의 이미지가, 취소·실패한 버전에는 청구하지 않은(예약 반환) 결과가 남아 있을 수 있다.
    // 버전 상세도 READY일 때만 이미지를 내려준다 (draft.model.ts toVersionDetail)
    if (file.kind === 'DRAFT_IMAGE' && file.draftVersion?.status !== 'READY') {
      throw new AppException('NOT_FOUND', '파일을 찾을 수 없어요.');
    }
    // 프로젝트 권한이 없으면 requireProject가 404를 던진다 → 파일 존재 여부도 숨겨진다
    const access = await this.access.requireProject(userId, file.project.publicId, 'VIEW');
    // 광고주에게는 검토 요청 전(INTERNAL) 시안의 이미지, 납품 전(PREPARING)·폐기된(DISCARDED) 회차의 파일을 주지 않는다
    // (폐기된 회차의 파일은 함께 소프트 삭제되어 위 조회에서 이미 빠지지만, 공개 범위 규칙으로도 막아 둔다)
    // (draft.service.ts·delivery.service.ts의 공개 범위와 같은 규칙)
    const clientOnly = access.projectRole === 'CLIENT' && access.workspaceRole === null;
    if (
      clientOnly &&
      (file.draftVersion?.reviewStatus === 'INTERNAL' ||
        file.delivery?.status === 'PREPARING' ||
        file.delivery?.status === 'DISCARDED')
    ) {
      throw new AppException('NOT_FOUND', '파일을 찾을 수 없어요.');
    }
    return { ...file, access };
  }

  // ---------- AI 시안 이미지 ----------

  /**
   * AI가 만든 시안 이미지를 저장한다. (worker의 생성 작업이 호출)
   * 사용자가 올린 파일과 같은 검사·썸네일 과정을 거쳐서, 다운로드·썸네일 API를 그대로 쓸 수 있다.
   * 형식은 일반 업로드 목록(pdf·heic 포함)이 아니라 이미지 형식(jpg·png·webp, DRAFT_IMAGE_EXTS)만 받는다.
   * 공급사(OpenAI 호환 게이트웨이)가 다른 형식을 돌려주면, 그대로 저장되면 썸네일·크기 없는 "시안"이 READY로 청구된다.
   * 실패: 415 UNSUPPORTED_FILE_TYPE (형식이 다르거나 깨진 이미지. 생성 작업은 이를 공급사 응답 오류로 바꾼다)
   *
   * [beforeInsert: 행을 넣기 직전의 확인]
   *   주면 DB 행 INSERT와 같은 트랜잭션에서 INSERT 직전에 부른다. 확인이 오류를 던지면 행을 넣지 않고,
   *   저장소에 올린 원본·썸네일을 지운 뒤 그 오류를 그대로 다시 던진다.
   *   생성 작업은 여기서 "작업 행을 잠그고 아직 실행 중인지"를 확인한다 (generation.service.ts run).
   *   확인과 INSERT 사이에 작업이 끝나(결과 반영·취소) 끝난 버전에 이미지 행이 새로 생기는 일이 없게 하려는 것이다.
   *   파일 쪽은 확인 내용을 모르고 순서만 보장한다 (생성 작업의 상태 규칙은 drafts 도메인에 둔다).
   */
  async saveDraftImage(params: {
    project: { id: bigint; publicId: string };
    draftVersionId: bigint;
    versionNumber: number;
    index: number; // 0부터
    uploadedById: bigint; // 생성을 요청한 사람
    buffer: Buffer;
    beforeInsert?: (tx: Prisma.TransactionClient) => Promise<void>;
    // 미리 준비해 둔 파일(prepareDraftImage). 없으면 여기서 준비한다.
    // 생성 작업은 여러 장의 준비(검사·썸네일·저장소 쓰기)를 한꺼번에 시작해 두고, 행 넣기만 순서대로 이 함수로 한다.
    prepared?: Promise<PreparedDraftImage>;
  }): Promise<bigint> {
    // 준비 실패(415 등)는 준비 단계가 스스로 저장소를 정리했으므로 그대로 던진다
    const { publicId, storageKey, type, width, height, hasThumbnail } = await (params.prepared ??
      this.prepareDraftImage(params.project.publicId, params.buffer));
    try {
      // 확인(beforeInsert)과 INSERT를 한 트랜잭션에서 한다: 확인이 잡은 잠금이 INSERT가 커밋될 때까지 유지된다
      const saved = await this.prisma.$transaction(async (tx) => {
        await params.beforeInsert?.(tx);
        return tx.file.create({
          data: {
            publicId,
            projectId: params.project.id,
            uploadedById: params.uploadedById,
            kind: 'DRAFT_IMAGE',
            originalName: `draft-v${params.versionNumber}-${params.index + 1}.${type.ext}`,
            mimeType: type.mime,
            sizeBytes: params.buffer.length,
            storageKey,
            width,
            height,
            checksumSha256: createHash('sha256').update(params.buffer).digest('hex'),
            draftVersionId: params.draftVersionId,
            sortOrder: params.index,
          },
          select: { id: true },
        });
      });
      // 저장한 행의 id. 생성 결과 반영이 거절되면 이번 시도에서 저장한 이미지만 지우는 데 쓴다 (generation.service.ts)
      return saved.id;
    } catch (e) {
      await this.cleanupAfterFailure(storageKey, hasThumbnail); // 정리 실패는 로그만 남기고 원래 오류를 던진다 (upload와 같다)
      throw e;
    }
  }

  /**
   * 시안 이미지 저장의 앞 단계: 검사·썸네일 만들기·저장소 쓰기. DB에는 닿지 않는다.
   * 여러 장을 동시에 돌려도 안전하다 (각자 새 publicId로 다른 키에 쓴다). 실패하면 쓴 것을 지우고 오류를 던진다.
   * 행을 넣지 못하고 끝나면(앞 이미지에서 중단 등) 호출한 쪽이 discardPreparedDraftImage로 지운다.
   */
  async prepareDraftImage(projectPublicId: string, buffer: Buffer): Promise<PreparedDraftImage> {
    const { type, width, height, thumbnail, preview } = await this.inspect(
      buffer,
      DRAFT_IMAGE_EXTS,
    );
    const publicId = newPublicId();
    const storageKey = `projects/${projectPublicId}/drafts/${publicId}.${type.ext}`;
    // 저장소 쓰기도 try 안에 둔다 (이유는 upload와 같다: 썸네일 저장만 실패해도 원본을 지워야 한다)
    try {
      await this.storage.put(storageKey, buffer);
      if (thumbnail) await this.storage.put(thumbnailKeyOf(storageKey), thumbnail);
      if (preview) await this.storage.put(previewKeyOf(storageKey), preview);
    } catch (e) {
      await this.cleanupAfterFailure(storageKey, thumbnail !== null);
      throw e;
    }
    return { publicId, storageKey, type, width, height, hasThumbnail: thumbnail !== null };
  }

  /** 준비만 하고 행을 넣지 않은 시안 이미지의 저장소 파일을 지운다. 이미 지워졌어도 괜찮다 (오류는 로그만) */
  async discardPreparedDraftImage(prepared: PreparedDraftImage): Promise<void> {
    await this.cleanupAfterFailure(prepared.storageKey, prepared.hasThumbnail);
  }

  // ---------- 납품 파일 (3차) ----------

  /**
   * 디스크에 임시로 받은 납품 파일을 검사해 저장소에 넣고, DB에 넣을 행 데이터를 돌려준다.
   * DB 기록은 납품 회차의 상태를 잠그고 확인하는 delivery.service.ts가 같은 트랜잭션에서 한다.
   * 그쪽에서 실패하면 discard()로 저장소의 파일을 지운다.
   * 실패: 415 UNSUPPORTED_FILE_TYPE
   */
  async storeDeliverable(params: {
    project: { id: bigint; publicId: string };
    path: string; // multer가 받은 임시 파일
    originalName: string;
    uploadedById: bigint;
    /** 받으면서 계산한 값 (delivery-upload.ts hashingDiskStorage). 없으면 여기서 파일을 다시 읽어 계산한다 */
    sha256?: string;
    crc32?: number;
  }): Promise<{ data: Prisma.FileUncheckedCreateInput; discard: () => Promise<void> }> {
    const { type, width, height, thumbnail, preview } = await this.inspect(
      params.path,
      DELIVERY_EXTS,
    );
    const publicId = newPublicId();
    const storageKey = `projects/${params.project.publicId}/deliveries/${publicId}.${type.ext}`;
    // 큰 영상을 메모리에 올리지 않도록 해시·크기도 파일을 조금씩 읽어서 계산한다
    const [sums, { size }] = await Promise.all([
      params.sha256 && params.crc32 !== undefined
        ? { sha256: params.sha256, crc32: params.crc32 }
        : sumsOfFile(params.path),
      stat(params.path),
    ]);
    // 호출한 쪽은 원래 오류를 던지기 직전에 부르므로, 정리 오류는 로그로만 남겨 원래 오류가 가려지지 않게 한다 (upload와 같다)
    const discard = () => this.cleanupAfterFailure(storageKey, thumbnail !== null);
    try {
      await this.storage.putFile(storageKey, params.path);
      if (thumbnail) await this.storage.put(thumbnailKeyOf(storageKey), thumbnail);
      if (preview) await this.storage.put(previewKeyOf(storageKey), preview);
    } catch (e) {
      // 저장 도중 실패하면 호출한 쪽은 discard를 받지 못하므로 여기서 정리한다.
      // 예) 원본은 올라갔는데 썸네일 저장이 실패 → 지우지 않으면 DB 기록 없는 원본(큰 영상일 수 있음)이 남는다.
      // 복사가 중간에 끊겨 일부만 써진 파일도 함께 지운다 (remove는 없는 파일이어도 오류를 내지 않는다)
      await discard(); // 정리 실패는 로그만 (upload와 같다)
      throw e;
    }
    return {
      data: {
        publicId,
        projectId: params.project.id,
        uploadedById: params.uploadedById,
        kind: 'DELIVERABLE',
        originalName: decodeUploadFileName(params.originalName, type.mime),
        mimeType: type.mime,
        sizeBytes: size,
        storageKey,
        width,
        height,
        checksumSha256: sums.sha256,
        crc32: sums.crc32, // ZIP 이어받기가 이 파일을 다시 읽지 않고 건너뛰는 데 쓴다 (zip.ts)
      },
      discard,
    };
  }

  /**
   * 파일 내용으로 형식을 판별하고, 이미지면 크기와 400px 썸네일을 만든다.
   * @param input   파일 내용(Buffer) 또는 디스크의 파일 경로 (납품 파일)
   * @param allowed 받을 형식 (core/common/utils/file-type.ts)
   * 실패: 415 UNSUPPORTED_FILE_TYPE (허용하지 않는 형식, 손상된 이미지)
   */
  private async inspect(input: Buffer | string, allowed: readonly string[] = UPLOAD_EXTS) {
    const head = typeof input === 'string' ? await readHead(input) : input;
    const type = detectFileType(head);
    if (!type || !allowed.includes(type.ext)) {
      throw new AppException(
        'UNSUPPORTED_FILE_TYPE',
        `${allowed.join(', ')} 파일만 올릴 수 있어요.`,
      );
    }

    // 이미지 크기 + 썸네일 (jpg·png·webp)
    let width: number | null = null;
    let height: number | null = null;
    let thumbnail: Buffer | null = null;
    let preview: Buffer | null = null;
    if (THUMBNAIL_MIME_TYPES.includes(type.mime)) {
      try {
        // sharp는 Buffer와 파일 경로를 모두 받는다 (경로면 디스크에서 직접 읽는다)
        const meta = await sharp(input).metadata();
        // autoOrient: 휴대폰 사진의 회전 정보(EXIF)를 반영한 실제 보이는 크기
        width = meta.autoOrient?.width ?? meta.width ?? null;
        height = meta.autoOrient?.height ?? meta.height ?? null;
        if ((meta.width ?? 0) * (meta.height ?? 0) <= MAX_THUMBNAIL_INPUT_PIXELS) {
          thumbnail = await sharp(input, { limitInputPixels: MAX_THUMBNAIL_INPUT_PIXELS })
            .rotate() // EXIF 회전 정보대로 똑바로 세운다
            .resize(THUMBNAIL_SIZE, THUMBNAIL_SIZE, { fit: 'inside', withoutEnlargement: true })
            .webp({ quality: 80 })
            .toBuffer();
          preview = await makePreview(input);
        }
      } catch {
        // 앞부분은 이미지 형식이지만 내용이 깨진 파일
        throw new AppException('UNSUPPORTED_FILE_TYPE', '깨진 이미지 파일이에요.');
      }
    }
    return { type, width, height, thumbnail, preview };
  }
}

/** 준비 중이 아닌(납품함·폐기됨) 회차의 파일 삭제 */
const notPreparingForRemove = () =>
  new AppException(
    'INVALID_DELIVERY_STATE',
    '준비 중인 회차의 파일만 지울 수 있어요. (이미 보냈거나 지운 회차예요)',
  );

/** 납품 회차 ZIP 서명의 대상 (signedArchiveUrl) */
const archiveRef = (did: string, expiresAt: number) => ({
  fileId: `delivery:${did}`,
  variant: 'zip',
  expiresAt,
});

/** 디스크 파일의 앞부분만 읽는다 (형식 판별용) */
async function readHead(path: string): Promise<Buffer> {
  const fh = await open(path, 'r');
  try {
    const buf = Buffer.alloc(FILE_TYPE_HEAD_BYTES);
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
}

/** 디스크 파일의 SHA-256·CRC-32를 한 번 읽어서 같이. 스트림으로 조금씩 읽어서 큰 파일도 메모리를 거의 쓰지 않는다 */
export async function sumsOfFile(
  path: string | NodeJS.ReadableStream,
): Promise<{ sha256: string; crc32: number }> {
  const hash = createHash('sha256');
  let crc = 0;
  for await (const chunk of typeof path === 'string' ? createReadStream(path) : path) {
    hash.update(chunk as Buffer);
    crc = crc32(chunk as Buffer, crc);
  }
  return { sha256: hash.digest('hex'), crc32: crc };
}

/**
 * 크게 보기용 이미지 (긴 변 1600px, WebP 80). 업로드(inspect)와 예전 파일 채우기(PreviewBackfill)가 같이 쓴다.
 * 원본이 이보다 작으면 키우지 않고 형식만 WebP로 바꾼다 (같은 화질에서 대개 JPEG·PNG보다 작다)
 */
export function makePreview(input: Buffer | string): Promise<Buffer> {
  return sharp(input, { limitInputPixels: MAX_THUMBNAIL_INPUT_PIXELS })
    .rotate() // EXIF 회전 정보대로 똑바로 세운다 (썸네일과 같다)
    .resize(PREVIEW_SIZE, PREVIEW_SIZE, { fit: 'inside', withoutEnlargement: true })
    .webp({ quality: 80 })
    .toBuffer();
}
