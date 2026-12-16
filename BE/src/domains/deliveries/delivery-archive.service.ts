// 납품 회차 파일 일괄 다운로드 (ZIP). 회차의 파일 전체를 압축 없이(STORE) 묶어 스트리밍한다.
//
// [다운로드가 두 단계인 이유]  파일 다운로드(file.service.ts)와 같다.
//   1) GET /deliveries/:did/download (로그인 필요) → 회차를 볼 수 있는지 확인 후 10분짜리 서명 URL
//      광고주에게 준비 중(PREPARING)·폐기된 회차는 없는 회차라 404 (delivery.service.ts requireDelivery)
//   2) GET /deliveries/:did/content?exp=&sig= (로그인 불필요) → 서명만 확인하고 ZIP을 흘려보낸다
//   브라우저 다운로드(<a href>, window.location)는 Authorization 헤더를 붙일 수 없어서 이렇게 나눈다.
//   공유 링크(/shared/:token)로 연 사람에게는 열람 응답에 같은 서명 URL(archiveUrl)을 넣어 준다 (share-link.service.ts).
//
// [ZIP 만들기]  core/common/utils/zip.ts (STORE, UTF-8 이름, 필요하면 ZIP64) + zip-name.ts (이름 정리·중복 번호)
//   이미 압축된 사진·영상이 대부분이라 압축하지 않는다. 대신 전체 크기를 미리 계산해 Content-Length를 보낸다.
//   파일을 하나씩 열어 읽는 대로 보내므로 수 GB짜리 회차도 메모리를 거의 쓰지 않는다.
//
// [보내는 도중 문제가 생기면]
//   응답 헤더(200, 크기)를 이미 보낸 뒤라 오류 코드로 바꿀 수 없다. 연결을 끊어 받는 쪽이 "받다 실패"로 알게 한다
//   (끝까지 받은 것처럼 보이는 깨진 ZIP을 남기지 않는다). 저장소에서 파일을 찾을 수 없는 경우는 보내기 전에 확인해 404.
// [받는 쪽이 중간에 끊으면]  컨트롤러가 ZIP 스트림을 닫는다 (deliveries.controller.ts content → stream-response.ts releaseOnClose).
//   ZIP을 만드는 함수가 멈춘 자리에서 끝나며, 읽던 항목의 파일도 닫힌다 (zip.ts zipStream의 finally).
//
// [이어받기 (Range 요청, 206)]
//   ZIP은 같은 회차·같은 파일이면 매번 바이트까지 똑같이 만들어진다: 항목 순서(올린 순서)·이름·크기·수정 시각(파일을 올린 시각)이
//   DB 값으로 정해지고, 압축하지 않으며(STORE), 저장소의 파일 내용은 바뀌지 않는다(같은 storage_key에 다시 쓰지 않는다).
//   그래서 전체 크기를 미리 알고(zipSize), "bytes=시작-끝" 구간도 처음부터 다시 만들어 그 구간만 보내는 방식으로 줄 수 있다 (sliceBytes).
//   [CRC를 아는 회차: 바로 건너뛰기 (#18)]  업로드 때 계산해 둔 files.crc32가 모든 파일에 있으면 ZIP의 모든 바이트가
//     계산으로 정해져, 시작 위치 앞의 파일은 열지 않고 걸친 파일은 그 위치부터 읽는다 (zip.ts ZipOptions.start).
//     예전 파일은 crc-backfill.ts가 서버 시작 때 채운다. 아직 못 채운 파일이 있는 회차만 아래 예전 방식으로 간다.
//   [예전 방식: 앞부분을 건너뛰지 못하고 다시 만드는 이유]
//     항목마다 CRC-32를 읽으면서 계산해 파일 뒤(데이터 디스크립터)와 끝의 목차에 적는다 (zip.ts). 중간부터 보내려 해도
//     그 뒤에 올 CRC를 알려면 앞 파일을 끝까지 읽어야 한다. 그래서 서버는 시작 위치 앞의 바이트도 저장소에서 읽지만
//     네트워크로는 보내지 않는다. 받는 쪽(끊긴 다운로드를 이어받는 브라우저)에는 남은 부분만 간다.
//     끝 위치 뒤는 만들지 않는다 (구간을 다 보내면 ZIP 만들기를 멈추고 읽던 파일을 닫는다).
//   [바뀐 ZIP과 섞이지 않게: ETag·If-Range]
//     그 사이 파일이 추가·삭제되면 ZIP이 달라진다. 내용을 정하는 값(항목 이름·크기·시각·저장 키)의 해시를 ETag로 보내고,
//     이어받기 요청의 If-Range가 그 값과 같을 때만 구간을 준다. 다르면 RFC 9110대로 Range를 무시하고 전체(200)를 보낸다.
//     If-Range 없이 온 Range는 그대로 받는다 (파일 content API와 같다).
//   여러 구간(bytes=0-1,5-9)·형식이 틀린 Range는 무시하고 전체(200), 파일 밖 구간은 416 (core/common/utils/byte-range.ts).
import { encodeDispositionName } from '../../core/common/utils/upload-file-name';
import { Injectable, Logger } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import type { ByteRange } from '../../core/common/utils/byte-range';
import { withTypeExtension } from '../../core/common/utils/type-extension';
import { uniqueZipNames, sanitizeZipName } from '../../core/common/utils/zip-name';
import { zipSize, zipStream, ZipEntry } from '../../core/common/utils/zip';
import { AppException } from '../../core/errors';
import { PrismaService } from '../../core/infra/prisma/prisma.service';
import { StorageService } from '../../core/infra/storage/storage.service';
import { DownloadUrl, FileService } from '../files/file.service';
import { DeliveryService } from './delivery.service';

/** 서명 URL로 연 회차 ZIP. 컨트롤러가 Range를 보고 open에 구간을 넘긴다 (deliveries.controller.ts content) */
export interface DeliveryArchive {
  size: number; // ZIP 전체 바이트 수
  etag: string; // 이 ZIP 내용의 강한 ETag (따옴표 포함). If-Range 비교에 쓴다
  disposition: string; // Content-Disposition
  /** ZIP 내용 (range를 주면 그 구간만, 양 끝 포함) */
  open: (range?: ByteRange) => Readable;
}

/**
 * 조각(Buffer)으로 나오는 바이트 흐름에서 [start, end] 구간(양 끝 포함, 0부터)만 내보낸다.
 * 구간을 다 내보내면 원본을 더 읽지 않고 멈춘다 (for await를 빠져나가면 원본 생성기의 return이 불려 읽던 파일이 닫힌다).
 */
export async function* sliceBytes(
  source: AsyncIterable<Buffer>,
  start: number,
  end: number,
): AsyncGenerator<Buffer> {
  let pos = 0; // 지금 조각의 시작 위치
  for await (const chunk of source) {
    const chunkEnd = pos + chunk.length; // 이 조각 다음 바이트의 위치
    if (chunkEnd > start) {
      const from = Math.max(0, start - pos);
      const to = Math.min(chunk.length, end + 1 - pos);
      if (to > from) yield chunk.subarray(from, to);
    }
    pos = chunkEnd;
    if (pos > end) return;
  }
}

@Injectable()
export class DeliveryArchiveService {
  private readonly logger = new Logger(DeliveryArchiveService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly files: FileService,
    private readonly deliveries: DeliveryService,
  ) {}

  /**
   * 회차 ZIP의 서명 URL (10분). 최소 권한 참여자 (광고주는 납품한 회차만)
   * 실패: 404 (회차 없음·권한 없음·광고주에게 준비 중 회차), 409 INVALID_DELIVERY_STATE (파일이 없음, 폐기한 회차)
   */
  async createDownloadUrl(userId: bigint, did: string): Promise<DownloadUrl> {
    const { delivery } = await this.deliveries.requireDelivery(userId, did, 'VIEW');
    if (delivery.status === 'DISCARDED') {
      throw new AppException('INVALID_DELIVERY_STATE', '지운 회차는 내려받을 수 없어요.');
    }
    const count = await this.prisma.file.count({
      where: { deliveryId: delivery.id, deletedAt: null },
    });
    if (count === 0) {
      throw new AppException('INVALID_DELIVERY_STATE', '내려받을 파일이 없어요.');
    }
    return this.files.signedArchiveUrl(did);
  }

  /**
   * 서명 URL로 회차 ZIP 열기. 로그인 없이 호출되므로 서명이 유일한 권한 확인이다.
   * 실패: 404 (서명 불일치·만료, 회차·프로젝트·워크스페이스 삭제, 폐기한 회차, 파일 없음, 저장소에 파일이 없음)
   */
  async openArchive(did: string, exp: number, sig: string): Promise<DeliveryArchive> {
    const notFound = () =>
      new AppException('NOT_FOUND', '파일을 찾을 수 없거나 링크가 만료됐어요.');
    if (!this.files.verifyArchiveUrl(did, exp, sig)) throw notFound();
    // 파일 content API와 같이, 서명 URL을 준 뒤에 삭제된 프로젝트·워크스페이스의 회차는 열 수 없다
    const delivery = await this.prisma.delivery.findFirst({
      where: {
        publicId: did,
        status: { not: 'DISCARDED' },
        project: { deletedAt: null, workspace: { deletedAt: null } },
      },
      include: {
        project: { select: { title: true } },
        files: { where: { deletedAt: null }, orderBy: { createdAt: 'asc' } },
      },
    });
    if (!delivery || delivery.files.length === 0) throw notFound();

    // 보내기 전에 모든 파일의 크기를 확인한다 → 없는 파일이면 아직 헤더를 보내기 전이라 404로 답할 수 있고,
    // 전체 크기(Content-Length)도 계산할 수 있다
    let sizes: number[];
    try {
      sizes = await Promise.all(delivery.files.map((f) => this.storage.size(f.storageKey)));
    } catch (e) {
      this.logger.error(`납품 회차 ${did}의 파일을 저장소에서 찾을 수 없습니다: ${String(e)}`);
      throw notFound();
    }
    // 항목 이름의 확장자를 실제 형식과 맞춘다 ("견적서.html"인 JPEG → "견적서.html.jpg", type-extension.ts).
    // 압축을 푼 파일이 다른 프로그램(HTML 등)으로 열리지 않게. 저장할 때 길이를 맞추며 확장자가 잘린 이름도 여기서 맞춰진다
    const names = uniqueZipNames(
      delivery.files.map((f) => withTypeExtension(f.originalName, f.mimeType)),
    );
    const entries: ZipEntry[] = delivery.files.map((f, i) => ({
      name: names[i],
      size: sizes[i],
      modifiedAt: f.createdAt,
      open: async () => (await this.storage.read(f.storageKey)).stream,
      // 업로드 때 계산해 둔 CRC (#18). 모든 파일에 있으면 이어받기가 시작 위치로 바로 건너뛴다 (zip.ts ZipOptions.start)
      crc: f.crc32 ?? undefined,
      openAt: async (offset: number) =>
        (await this.storage.read(f.storageKey, { start: offset, end: sizes[i] - 1 })).stream,
    }));
    const skippable = entries.every((e) => e.crc !== undefined);

    const fileName = sanitizeZipName(`${delivery.project.title} ${delivery.round}회차.zip`);
    // ZIP 내용을 정하는 값의 해시 (파일 상단 [바뀐 ZIP과 섞이지 않게]). 저장 키가 같으면 파일 내용도 같다
    const etag = `"z-${createHash('sha256')
      .update(
        JSON.stringify(
          delivery.files.map((f, i) => [names[i], sizes[i], f.createdAt.getTime(), f.storageKey]),
        ),
      )
      .digest('hex')
      .slice(0, 32)}"`;
    // 보내는 도중의 오류(저장소 읽기 실패, 실제 크기가 다름)는 컨트롤러가 처리한다:
    // 헤더를 보내기 전이면 JSON 500, 보낸 뒤면 연결을 끊는다 (core/common/utils/stream-response.ts pipeToResponse)
    return {
      size: zipSize(entries),
      etag,
      // filename: 한글을 못 읽는 오래된 프로그램용 영문 이름, filename*: UTF-8 이름 (RFC 5987·6266)
      disposition: `attachment; filename="delivery-${delivery.round}.zip"; filename*=UTF-8''${encodeDispositionName(fileName)}`,
      // CRC를 모두 알면 시작 위치부터 만들어 앞 파일을 읽지 않는다. 모르면 예전처럼 처음부터 만들고 앞부분을 버린다
      open: (range) =>
        Readable.from(
          !range
            ? zipStream(entries)
            : skippable
              ? sliceBytes(zipStream(entries, { start: range.start }), 0, range.end - range.start)
              : sliceBytes(zipStream(entries), range.start, range.end),
        ),
    };
  }

  /** ZIP 전송 실패 로그 (컨트롤러의 pipeToResponse가 부른다) */
  logSendError(did: string, err: Error): void {
    this.logger.error(`납품 회차 ${did} ZIP 전송 실패: ${err.message}`);
  }
}
