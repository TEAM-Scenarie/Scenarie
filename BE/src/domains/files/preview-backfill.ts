// 서버가 시작할 때, 크게 보기용 이미지(.preview.webp)가 없는 예전 이미지 파일에 만들어 준다 (file.service.ts makePreview).
// 이미 있는 파일은 건너뛰어 몇 번 돌아도 같다. 그동안 없는 파일은 원본으로 대신 보내므로(openContent) 화면이 깨지지 않는다.
// [왜 시작할 때 한 번인가]  새 파일은 올릴 때 만들어지니, 남은 건 이 기능 전에 올린 파일뿐이다 (개발 서버 기준 수백 장)
// [부하]  한 장씩 차례로(동시 1개) 만든다. sharp가 CPU를 오래 잡으면 API 응답이 늦어지기 때문이다
import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { PrismaService } from '../../core/infra/prisma/prisma.service';
import { StorageService } from '../../core/infra/storage/storage.service';
import { makePreview } from './file.service';
import { hasThumbnail, previewKeyOf } from './file.model';

const BATCH = 100;

@Injectable()
export class PreviewBackfill implements OnApplicationBootstrap {
  private readonly logger = new Logger(PreviewBackfill.name);
  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
  ) {}

  onApplicationBootstrap() {
    // 시작을 늦추지 않게 기다리지 않는다. 실패해도 다음 시작 때 이어서 한다
    void this.run().catch((e: unknown) =>
      this.logger.error(`크게 보기용 이미지 채우기 실패: ${String(e)}`),
    );
  }

  async run(): Promise<number> {
    let made = 0;
    let after = 0n;
    for (;;) {
      const rows = await this.prisma.file.findMany({
        where: {
          id: { gt: after },
          deletedAt: null,
          mimeType: { in: ['image/jpeg', 'image/png', 'image/webp'] },
        },
        select: { id: true, storageKey: true, mimeType: true, width: true, height: true },
        orderBy: { id: 'asc' },
        take: BATCH,
      });
      if (rows.length === 0) break;
      after = rows[rows.length - 1].id;
      for (const f of rows) {
        if (!hasThumbnail(f)) continue; // 아주 큰 이미지는 업로드 때처럼 건너뛴다 (원본으로 대신 보낸다)
        const key = previewKeyOf(f.storageKey);
        if (
          await this.storage.size(key).then(
            () => true,
            () => false,
          )
        )
          continue;
        try {
          const { stream } = await this.storage.read(f.storageKey);
          const chunks: Buffer[] = [];
          for await (const c of stream) chunks.push(c as Buffer);
          await this.storage.put(key, await makePreview(Buffer.concat(chunks)));
          made++;
        } catch (e) {
          // 원본이 없거나 깨진 파일: 이 파일만 건너뛴다 (원본으로 보내는 길은 그대로)
          this.logger.warn(`크게 보기용 이미지를 못 만들었어요: ${f.storageKey}: ${String(e)}`);
        }
      }
    }
    if (made > 0) this.logger.log(`크게 보기용 이미지 ${made}장을 만들었어요`);
    return made;
  }
}
