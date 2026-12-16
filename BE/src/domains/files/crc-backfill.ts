// 서버가 시작할 때, CRC-32가 비어 있는 예전 납품 파일(files.crc32 NULL)에 채워 준다 (#18).
// 새 납품 파일은 올릴 때 같이 계산되므로(delivery-upload.ts hashingDiskStorage) 남은 건 이 기능 전에 올린 파일뿐이다.
// 다 채워지기 전에는 그 회차 ZIP 이어받기가 예전처럼 처음부터 만들어서 결과는 같고 느릴 뿐이다 (delivery-archive.service.ts).
// [부하]  한 파일씩 차례로 읽는다. CRC 계산은 가볍지만 큰 영상을 동시에 여러 개 읽으면 디스크를 오래 잡는다
// 몇 번 돌아도 같다: crc32가 NULL인 행만 고른다 (preview-backfill.ts와 같은 방식)
import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { PrismaService } from '../../core/infra/prisma/prisma.service';
import { StorageService } from '../../core/infra/storage/storage.service';
import { sumsOfFile } from './file.service';

const BATCH = 100;

@Injectable()
export class CrcBackfill implements OnApplicationBootstrap {
  private readonly logger = new Logger(CrcBackfill.name);
  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
  ) {}

  onApplicationBootstrap() {
    // 시작을 늦추지 않게 기다리지 않는다. 실패해도 다음 시작 때 이어서 한다
    void this.run().catch((e: unknown) =>
      this.logger.error(`납품 파일 CRC 채우기 실패: ${String(e)}`),
    );
  }

  async run(): Promise<number> {
    let filled = 0;
    let after = 0n;
    for (;;) {
      const rows = await this.prisma.file.findMany({
        where: { id: { gt: after }, kind: 'DELIVERABLE', crc32: null, deletedAt: null },
        select: { id: true, storageKey: true },
        orderBy: { id: 'asc' },
        take: BATCH,
      });
      if (rows.length === 0) break;
      after = rows[rows.length - 1].id;
      for (const f of rows) {
        try {
          const { stream } = await this.storage.read(f.storageKey);
          const { crc32 } = await sumsOfFile(stream);
          await this.prisma.file.update({ where: { id: f.id }, data: { crc32 } });
          filled++;
        } catch (e) {
          // 저장소에 없는 파일: 이 파일만 건너뛴다 (그 회차는 예전 방식 그대로)
          this.logger.warn(`납품 파일 CRC를 못 채웠어요: ${f.storageKey}: ${String(e)}`);
        }
      }
    }
    if (filled > 0) this.logger.log(`납품 파일 ${filled}개의 CRC를 채웠어요`);
    return filled;
  }
}
