// 파일 저장소. 업로드된 파일의 실제 바이트를 저장·읽기·삭제한다.
//
// 저장 방식은 STORAGE_DRIVER로 고른다. 호출하는 쪽은 key만 다루므로 어느 쪽이든 고칠 것이 없다 (기능 명세 D).
//
// [local]  STORAGE_LOCAL_ROOT(기본 ./uploads) 아래에 key 경로 그대로 저장한다. 로컬 개발·테스트용
//     예) key = "projects/01JE.../01JF....jpg" → ./uploads/projects/01JE.../01JF....jpg
//
// [s3]  S3 호환 저장소(개발서버는 같은 서버의 Garage)의 S3_BUCKET에 key를 객체 이름으로 저장한다.
//   - 경로 방식(forcePathStyle): Garage·MinIO는 버킷 이름을 도메인이 아니라 경로로 받는다 (http://host:3900/bucket/key)
//   - 없는 객체는 로컬과 같게 code='ENOENT' 오류로 바꿔 던진다: 호출한 쪽(file.service.ts)이 ENOENT로 404를 고른다
//   - 사용자는 저장소에 직접 닿지 않는다. 파일은 늘 BE가 읽어 내려준다 (그래서 저장소 포트는 서버 밖에 열지 않는다)
//   - 기동할 때 버킷에 닿는지 확인한다(HeadBucket): 주소·키가 틀리면 첫 업로드에서가 아니라 바로 멈춰 알 수 있게
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
  S3ServiceException,
} from '@aws-sdk/client-s3';
import { Injectable, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createReadStream } from 'node:fs';
import { copyFile, mkdir, open, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, resolve, sep } from 'node:path';
import { Readable } from 'node:stream';
import type { ByteRange } from '../../common/utils/byte-range';
import { Env } from '../../config/env.validation';

/** 없는 객체 → 로컬 파일과 같은 ENOENT 오류 (호출한 쪽이 code로 404를 고른다) */
const notFound = (key: string): NodeJS.ErrnoException =>
  Object.assign(new Error(`저장소에 없음: ${key}`), { code: 'ENOENT' });
const isMissing = (e: unknown) =>
  e instanceof S3ServiceException &&
  (e.name === 'NoSuchKey' || e.name === 'NotFound' || e.$metadata.httpStatusCode === 404);

@Injectable()
export class StorageService implements OnModuleInit {
  private readonly root: string;
  private readonly s3: S3Client | null = null;
  private readonly bucket: string = '';

  constructor(private readonly config: ConfigService<Env, true>) {
    this.root = resolve(this.config.get('STORAGE_LOCAL_ROOT', { infer: true }));
    if (this.config.get('STORAGE_DRIVER', { infer: true }) === 's3') {
      const need = (
        k: 'S3_ENDPOINT' | 'S3_BUCKET' | 'S3_ACCESS_KEY_ID' | 'S3_SECRET_ACCESS_KEY',
      ) => {
        const v = this.config.get(k, { infer: true });
        if (!v) throw new Error(`STORAGE_DRIVER=s3 이면 ${k}가 필요합니다.`);
        return v;
      };
      this.bucket = need('S3_BUCKET');
      this.s3 = new S3Client({
        endpoint: need('S3_ENDPOINT'),
        region: this.config.get('S3_REGION', { infer: true }),
        forcePathStyle: true,
        credentials: {
          accessKeyId: need('S3_ACCESS_KEY_ID'),
          secretAccessKey: need('S3_SECRET_ACCESS_KEY'),
        },
      });
    }
  }

  // 기동 시점 검사: 저장소에 닿지 않으면 업로드가 조용히 실패하는 대신 바로 멈춰 알 수 있게 한다
  async onModuleInit(): Promise<void> {
    if (this.s3) {
      await this.s3.send(new HeadBucketCommand({ Bucket: this.bucket }));
      return;
    }
    await mkdir(this.root, { recursive: true });
  }

  async put(key: string, data: Buffer): Promise<void> {
    if (this.s3) {
      await this.s3.send(new PutObjectCommand({ Bucket: this.bucket, Key: key, Body: data }));
      return;
    }
    const path = this.pathOf(key);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, data);
  }

  /**
   * 디스크에 있는 파일을 그대로 저장한다. (납품 영상처럼 커서 메모리에 올리지 않고 임시 파일로 받은 경우)
   * 먼저 옮기기(rename)를 해 보고, 임시 폴더와 저장소가 다른 디스크라 실패(EXDEV)하면 복사한다 (#18).
   * 같은 디스크면 rename은 바이트를 다시 읽고 쓰지 않아, 500MB 파일을 한 번 더 통째로 복사하던 시간이 없어진다.
   * 옮기고 나면 임시 파일 자리는 비어 있다 — 호출한 쪽의 지우기는 rm(force)라 없어도 괜찮다 (delivery-upload.ts)
   */
  async putFile(key: string, sourcePath: string): Promise<void> {
    if (this.s3) {
      // 임시 파일을 흘려 올린다 (메모리에 통째로 올리지 않게). 길이를 알려야 스트림 본문을 받는다.
      // 임시 파일은 호출한 쪽이 지운다 (delivery-upload.ts rm force)
      const { size } = await stat(sourcePath);
      await this.s3.send(
        new PutObjectCommand({
          Bucket: this.bucket,
          Key: key,
          Body: createReadStream(sourcePath),
          ContentLength: size,
        }),
      );
      return;
    }
    const path = this.pathOf(key);
    await mkdir(dirname(path), { recursive: true });
    try {
      await rename(sourcePath, path);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EXDEV') throw e;
      await copyFile(sourcePath, path);
    }
  }

  /**
   * 파일 스트림. 통째로 메모리에 올리지 않고 조금씩 읽어서 응답으로 흘려보낸다.
   * @param range 이 구간(양 끝 포함)만 읽는다 (HTTP Range 요청, core/common/utils/byte-range.ts). 생략하면 전체
   * @returns size는 range와 관계없이 파일 전체 크기
   *
   * [파일을 여기서 먼저 연다]
   *   createReadStream(path)는 파일을 나중에(비동기로) 열어서, 열기 실패(그 사이 지워짐 ENOENT, fd 한도 EMFILE,
   *   권한 EACCES)가 이 함수의 실패가 아니라 스트림의 'error'로 늦게 나온다. 그러면 호출한 쪽은 404·500으로 답할 기회를
   *   놓치고, 응답을 보내기 시작하면서 오류를 만난다. 여기서 먼저 열면 열기 실패는 이 Promise의 실패가 되고,
   *   크기도 같은 파일 핸들에서 읽어 "크기를 확인한 파일"과 "보내는 파일"이 어긋나지 않는다.
   *   스트림은 끝까지 읽거나 destroy되면 핸들을 스스로 닫는다 (autoClose 기본값).
   *   (받는 쪽이 끊었을 때 스트림을 destroy하는 일은 core/common/utils/stream-response.ts)
   */
  async read(key: string, range?: ByteRange): Promise<{ stream: Readable; size: number }> {
    if (this.s3) {
      // 전체 크기는 범위 요청이어도 돌려줘야 한다: Range 응답이면 ContentRange("bytes a-b/전체")에서, 아니면 ContentLength
      try {
        const out = await this.s3.send(
          new GetObjectCommand({
            Bucket: this.bucket,
            Key: key,
            ...(range && { Range: `bytes=${range.start}-${range.end}` }),
          }),
        );
        const total = out.ContentRange?.split('/')[1];
        const size = total && total !== '*' ? Number(total) : Number(out.ContentLength ?? 0);
        return { stream: out.Body as Readable, size };
      } catch (e) {
        if (isMissing(e)) throw notFound(key);
        throw e;
      }
    }
    const handle = await open(this.pathOf(key), 'r'); // 파일이 없으면 여기서 ENOENT 예외
    try {
      const { size } = await handle.stat();
      const stream = handle.createReadStream(range ? { start: range.start, end: range.end } : {});
      return { stream, size };
    } catch (e) {
      // 스트림을 만들기 전에 실패하면 핸들을 넘겨받을 곳이 없으므로 여기서 닫는다
      await handle.close();
      throw e;
    }
  }

  /** 파일 크기(바이트). 파일이 없으면 ENOENT 예외. 여러 파일을 묶어 보내기 전에 전체 크기를 계산할 때 쓴다 (납품 ZIP) */
  async size(key: string): Promise<number> {
    if (this.s3) {
      try {
        const out = await this.s3.send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }));
        return Number(out.ContentLength ?? 0);
      } catch (e) {
        if (isMissing(e)) throw notFound(key);
        throw e;
      }
    }
    return (await stat(this.pathOf(key))).size;
  }

  /** 없는 파일을 지워도 오류를 내지 않는다 (업로드 실패 후 정리할 때도 쓰므로). S3 DeleteObject도 없는 key에 성공한다 */
  async remove(key: string): Promise<void> {
    if (this.s3) {
      await this.s3.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }));
      return;
    }
    await rm(this.pathOf(key), { force: true });
  }

  /**
   * key → 실제 경로. 결과가 root 밖이면 거부한다.
   * key는 서버가 만들지만, 혹시라도 "../" 같은 값이 섞여 다른 폴더의 파일에 접근하는 일(경로 조작)을 막는다.
   */
  private pathOf(key: string): string {
    const path = resolve(this.root, key);
    if (!path.startsWith(this.root + sep)) throw new Error(`잘못된 저장소 key: ${key}`);
    return path;
  }
}
