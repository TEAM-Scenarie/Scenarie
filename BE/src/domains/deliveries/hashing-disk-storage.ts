// 납품 파일을 임시 폴더에 받으면서 SHA-256과 CRC-32를 같이 계산하는 multer 저장 엔진 (#18)
//
// [왜 직접 만드나?]
//   예전에는 multer diskStorage로 받은 뒤 ① 해시를 위해 파일을 처음부터 다시 읽고(sha256OfFile)
//   ② 회차 ZIP을 만들 때마다 CRC-32를 위해 또 끝까지 읽었다. 500MB 영상이면 같은 바이트를 여러 번 디스크에서 읽는다.
//   받는 스트림이 지나가는 길에 두 값을 같이 계산하면 업로드 때 한 번만 읽고 끝난다.
//   CRC-32는 files.crc32에 저장해 두고, ZIP 이어받기가 앞 파일을 다시 읽지 않고 바로 시작 위치로 건너뛰는 데 쓴다
//   (core/common/utils/zip.ts zipStream의 start).
// [크기 한도]  multer limits.fileSize는 busboy가 스트림을 자르고 오류를 내므로 이 엔진에서도 그대로 동작한다.
//   실패하면 multer가 _removeFile을 불러 쓰다 만 임시 파일을 지운다.
import type { Request } from 'express';
import type { StorageEngine } from 'multer';
import { createHash, randomBytes } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { crc32 } from 'node:zlib';

/** req.file에 더해지는 값 (multer의 path·size와 함께) */
export interface HashedUpload {
  sha256: string; // 16진수 64자
  crc32: number; // 부호 없는 32비트
}

export function hashingDiskStorage(dir: string): StorageEngine {
  return {
    _handleFile(_req: Request, file, cb) {
      const path = join(dir, randomBytes(16).toString('hex'));
      const sha = createHash('sha256');
      let crc = 0;
      let size = 0;
      const tap = new Transform({
        transform(chunk: Buffer, _enc, done) {
          sha.update(chunk);
          crc = crc32(chunk, crc);
          size += chunk.length;
          done(null, chunk);
        },
      });
      mkdir(dir, { recursive: true })
        .then(() => pipeline(file.stream, tap, createWriteStream(path)))
        .then(() =>
          cb(null, {
            path,
            size,
            sha256: sha.digest('hex'),
            crc32: crc,
          } as Partial<Express.Multer.File>),
        )
        .catch((e: Error) => {
          void rm(path, { force: true }).catch(() => undefined);
          cb(e);
        });
    },
    _removeFile(_req: Request, file, cb) {
      rm(file.path, { force: true }).then(
        () => cb(null),
        (e: Error) => cb(e),
      );
    },
  };
}
