// ZIP 파일을 "압축 없이(STORE)" 조금씩 만들어 흘려보내는 작성기. (납품 회차 일괄 다운로드)
//
// [왜 직접 만드나?]  새 npm 의존성 없이 Node 내장 기능(zlib.crc32, Buffer)만으로 충분하다.
//   필요한 것은 "파일 여러 개를 하나로 묶기"뿐이고, 형식(PKWARE APPNOTE)의 일부만 쓴다.
//
// [왜 압축하지 않나? (STORE)]
//   납품 파일은 jpg·png·webp·heic·mp4·mov·zip·pdf로, 대부분 이미 압축된 형식이라 다시 압축해도 거의 줄지 않는다.
//   압축하지 않으면 CPU를 거의 쓰지 않고, ZIP 전체 크기를 미리 정확히 계산할 수 있다(zipSize)
//   → 응답에 Content-Length를 넣어 브라우저가 진행률·남은 시간을 보여 줄 수 있다.
//
// [스트리밍]
//   파일 하나씩 열어 읽은 만큼 바로 내보낸다. 메모리에는 읽는 중인 조각과 목차(중앙 디렉터리)만 있다.
//   CRC-32는 읽으면서 계산하므로 "로컬 헤더"에는 0을 넣고 파일 뒤의 "데이터 디스크립터"에 적는다 (플래그 3번 비트).
//   푸는 프로그램(Windows 탐색기, macOS, 7-Zip, unzip, Python 등)은 맨 끝의 목차를 보고 읽는다.
//
// [한글 파일 이름]  플래그 11번 비트(UTF-8)를 켜고 이름을 UTF-8로 넣는다. 이름 정리는 zip-name.ts.
//
// [4GB · 65,535개 한계 → ZIP64]
//   기본 ZIP은 크기·위치를 4바이트, 개수를 2바이트로 적어서 4GB·65,535개를 넘을 수 없다.
//   납품 회차는 500MB 영상 여러 개로 4GB를 넘을 수 있으므로, 넘는 값이 있으면 ZIP64 확장으로 적는다.
//     - 파일 하나가 4GB 이상 : 그 파일의 로컬 헤더·목차에 ZIP64 추가 필드, 데이터 디스크립터는 8바이트 크기
//     - 파일 위치가 4GB 이후 : 그 파일의 목차 항목에 ZIP64 추가 필드(위치)
//     - 목차 위치·크기·개수가 한계를 넘음 : 끝에 ZIP64 끝 레코드 + 위치 표시를 더 쓴다
//   한계를 넘지 않으면 일반 ZIP 그대로라 오래된 프로그램에서도 열린다.
//   (options.forceZip64는 단위 테스트에서 4GB를 만들지 않고 ZIP64 경로를 확인하려고 둔 값이다)
//
// [파일 크기가 미리 알려준 값과 다르면?]
//   위치·전체 크기를 미리 계산해 두었으므로 이어서 쓸 수 없다. 예외를 던져 스트림을 끊는다
//   (받는 쪽은 받다가 끊긴 다운로드가 된다. 잘못된 ZIP을 정상인 것처럼 끝까지 보내지 않는다).
import { crc32 } from 'node:zlib';

const U16_MAX = 0xffff;
const U32_MAX = 0xffffffff;

const SIG_LOCAL = 0x04034b50;
const SIG_DESCRIPTOR = 0x08074b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_ZIP64_END = 0x06064b50;
const SIG_ZIP64_LOCATOR = 0x07064b50;
const SIG_END = 0x06054b50;

const FLAG_DESCRIPTOR = 0x0008; // CRC·크기를 파일 뒤의 데이터 디스크립터에 적음
const FLAG_UTF8 = 0x0800; // 파일 이름이 UTF-8
const METHOD_STORE = 0;
const VERSION_DEFAULT = 20; // 2.0: 폴더·데이터 디스크립터
const VERSION_ZIP64 = 45; // 4.5: ZIP64
const HOST_UNIX = 3; // "만든 곳" = Unix → 외부 속성에 파일 권한(0644)을 적을 수 있다
const UNIX_FILE_MODE = 0o100644; // 일반 파일, rw-r--r--
const ZIP64_EXTRA_ID = 0x0001;

const LOCAL_HEADER = 30;
const CENTRAL_HEADER = 46;
const END_RECORD = 22;
const ZIP64_END_RECORD = 56;
const ZIP64_LOCATOR = 20;

/** ZIP에 넣을 파일 하나 */
export interface ZipEntry {
  name: string; // ZIP 안의 이름 (zip-name.ts로 정리한 값. 경로 구분자 없음)
  size: number; // 바이트 수. 실제로 읽은 크기가 다르면 예외
  modifiedAt: Date; // 수정 시각 (ZIP에는 한국 시간 기준 2초 단위로 적힌다)
  /** 내용 읽기. 이 파일 차례가 되었을 때 한 번 부른다 (파일을 한꺼번에 열어 두지 않게) */
  open: () => Promise<AsyncIterable<Uint8Array>> | AsyncIterable<Uint8Array>;
  /**
   * 미리 아는 CRC-32 (업로드 때 계산해 둔 값, files.crc32). 모든 항목에 있으면 읽으면서 CRC를 계산하지 않고,
   * options.start로 앞부분을 건너뛸 수 있다 (아래 [이어받기])
   */
  crc?: number;
  /** offset 바이트부터 끝까지 읽기. crc와 함께 있어야 이어받기 때 파일 중간부터 열 수 있다 */
  openAt?: (offset: number) => Promise<AsyncIterable<Uint8Array>> | AsyncIterable<Uint8Array>;
}

export interface ZipOptions {
  /** 한계를 넘지 않아도 ZIP64로 적는다 (테스트용) */
  forceZip64?: boolean;
  /**
   * 이 바이트 위치부터 내보낸다 (이어받기, Range의 시작). 모든 항목에 crc·openAt이 있을 때만 앞부분을 건너뛴다.
   * [이어받기]  CRC를 미리 알면 ZIP의 모든 바이트 위치·내용이 계산으로 정해진다(헤더·디스크립터·목차 모두).
   *   그래서 시작 위치 앞의 파일은 열지도 않고, 시작 위치가 걸친 파일은 그 안의 위치부터 연다.
   *   예전에는 CRC를 알려고 앞 파일을 끝까지 다시 읽었다 (3.9GB 지점 이어받기 = 3.9GB를 다시 읽고 CRC 계산).
   *   CRC를 모르는 항목이 하나라도 있으면 예전처럼 처음부터 만들고, 호출한 쪽이 앞부분을 버린다 (delivery-archive.service.ts sliceBytes)
   */
  start?: number;
}

/** 미리 계산한 항목 배치 */
interface PlannedEntry {
  name: Buffer;
  size: number;
  offset: number; // 로컬 헤더 시작 위치
  zip64: boolean; // 크기를 ZIP64로 적는지 (4GB 이상)
  dosTime: number;
  dosDate: number;
}

interface Plan {
  entries: PlannedEntry[];
  centralOffset: number;
  centralSize: number;
  zip64End: boolean; // ZIP64 끝 레코드를 쓰는지
  total: number;
}

const localHeaderLength = (e: Pick<PlannedEntry, 'name' | 'zip64'>) =>
  LOCAL_HEADER + e.name.length + (e.zip64 ? 20 : 0);
const descriptorLength = (zip64: boolean) => (zip64 ? 24 : 16);
const centralFields = (e: PlannedEntry, force: boolean) => ({
  sizes: e.zip64,
  offset: force || e.offset >= U32_MAX,
});
const centralLength = (e: PlannedEntry, force: boolean) => {
  const f = centralFields(e, force);
  const extraFields = (f.sizes ? 2 : 0) + (f.offset ? 1 : 0);
  return CENTRAL_HEADER + e.name.length + (extraFields ? 4 + 8 * extraFields : 0);
};

/** 수정 시각 → MS-DOS 날짜·시각 (한국 시간. ZIP의 기본 시각 필드에는 시간대가 없다) */
function dosDateTime(d: Date): { dosTime: number; dosDate: number } {
  const kst = new Date(d.getTime() + 9 * 60 * 60 * 1000);
  const year = kst.getUTCFullYear();
  if (Number.isNaN(year) || year < 1980) return { dosTime: 0, dosDate: (1 << 5) | 1 }; // 1980-01-01
  const y = Math.min(year, 2107) - 1980;
  return {
    dosTime: (kst.getUTCHours() << 11) | (kst.getUTCMinutes() << 5) | (kst.getUTCSeconds() >> 1),
    dosDate: (y << 9) | ((kst.getUTCMonth() + 1) << 5) | kst.getUTCDate(),
  };
}

function plan(
  entries: readonly Pick<ZipEntry, 'name' | 'size' | 'modifiedAt'>[],
  opts: ZipOptions,
) {
  const force = opts.forceZip64 ?? false;
  let offset = 0;
  const planned: PlannedEntry[] = entries.map((e) => {
    if (!Number.isSafeInteger(e.size) || e.size < 0) {
      throw new Error(`ZIP 항목 크기가 올바르지 않아요: ${e.name}`);
    }
    const name = Buffer.from(e.name, 'utf8');
    if (name.length === 0 || name.length > U16_MAX) {
      throw new Error('ZIP 항목 이름의 길이가 올바르지 않아요.');
    }
    const p: PlannedEntry = {
      name,
      size: e.size,
      offset,
      zip64: force || e.size >= U32_MAX,
      ...dosDateTime(e.modifiedAt),
    };
    offset += localHeaderLength(p) + e.size + descriptorLength(p.zip64);
    return p;
  });
  const centralOffset = offset;
  const centralSize = planned.reduce((sum, e) => sum + centralLength(e, force), 0);
  const zip64End =
    force || planned.length >= U16_MAX || centralOffset >= U32_MAX || centralSize >= U32_MAX;
  const total =
    centralOffset + centralSize + (zip64End ? ZIP64_END_RECORD + ZIP64_LOCATOR : 0) + END_RECORD;
  return { entries: planned, centralOffset, centralSize, zip64End, total } satisfies Plan;
}

/** 만들어질 ZIP의 전체 바이트 수 (Content-Length). zipStream과 같은 계산을 쓴다 */
export function zipSize(
  entries: readonly Pick<ZipEntry, 'name' | 'size' | 'modifiedAt'>[],
  opts: ZipOptions = {},
): number {
  return plan(entries, opts).total;
}

function localHeader(e: PlannedEntry): Buffer {
  const b = Buffer.alloc(localHeaderLength(e));
  b.writeUInt32LE(SIG_LOCAL, 0);
  b.writeUInt16LE(e.zip64 ? VERSION_ZIP64 : VERSION_DEFAULT, 4);
  b.writeUInt16LE(FLAG_DESCRIPTOR | FLAG_UTF8, 6);
  b.writeUInt16LE(METHOD_STORE, 8);
  b.writeUInt16LE(e.dosTime, 10);
  b.writeUInt16LE(e.dosDate, 12);
  // CRC·크기는 데이터 디스크립터에 적는다 (플래그 3번 비트). ZIP64면 크기 자리를 0xFFFFFFFF로 두고 추가 필드에 0
  b.writeUInt32LE(0, 14);
  b.writeUInt32LE(e.zip64 ? U32_MAX : 0, 18);
  b.writeUInt32LE(e.zip64 ? U32_MAX : 0, 22);
  b.writeUInt16LE(e.name.length, 26);
  b.writeUInt16LE(e.zip64 ? 20 : 0, 28);
  e.name.copy(b, LOCAL_HEADER);
  if (e.zip64) {
    const x = LOCAL_HEADER + e.name.length;
    b.writeUInt16LE(ZIP64_EXTRA_ID, x);
    b.writeUInt16LE(16, x + 2);
    // 원래 크기·압축된 크기 (8바이트씩) = 0: 실제 값은 데이터 디스크립터에
  }
  return b;
}

function descriptor(e: PlannedEntry, crc: number): Buffer {
  const b = Buffer.alloc(descriptorLength(e.zip64));
  b.writeUInt32LE(SIG_DESCRIPTOR, 0);
  b.writeUInt32LE(crc, 4);
  if (e.zip64) {
    b.writeBigUInt64LE(BigInt(e.size), 8); // 압축된 크기 (STORE라 원래 크기와 같다)
    b.writeBigUInt64LE(BigInt(e.size), 16);
  } else {
    b.writeUInt32LE(e.size, 8);
    b.writeUInt32LE(e.size, 12);
  }
  return b;
}

function centralHeader(e: PlannedEntry, crc: number, force: boolean): Buffer {
  const f = centralFields(e, force);
  const b = Buffer.alloc(centralLength(e, force));
  const version = e.zip64 || f.offset ? VERSION_ZIP64 : VERSION_DEFAULT;
  b.writeUInt32LE(SIG_CENTRAL, 0);
  b.writeUInt16LE((HOST_UNIX << 8) | version, 4);
  b.writeUInt16LE(version, 6);
  b.writeUInt16LE(FLAG_DESCRIPTOR | FLAG_UTF8, 8);
  b.writeUInt16LE(METHOD_STORE, 10);
  b.writeUInt16LE(e.dosTime, 12);
  b.writeUInt16LE(e.dosDate, 14);
  b.writeUInt32LE(crc, 16);
  b.writeUInt32LE(f.sizes ? U32_MAX : e.size, 20);
  b.writeUInt32LE(f.sizes ? U32_MAX : e.size, 24);
  b.writeUInt16LE(e.name.length, 28);
  b.writeUInt16LE(b.length - CENTRAL_HEADER - e.name.length, 30);
  // 30: 추가 필드 길이, 32: 설명 길이(0), 34: 디스크 번호(0), 36: 내부 속성(0)
  b.writeUInt32LE((UNIX_FILE_MODE << 16) >>> 0, 38);
  b.writeUInt32LE(f.offset ? U32_MAX : e.offset, 42);
  e.name.copy(b, CENTRAL_HEADER);
  let x = CENTRAL_HEADER + e.name.length;
  if (f.sizes || f.offset) {
    // ZIP64 추가 필드: 0xFFFFFFFF로 적은 값만, 원래 크기 → 압축된 크기 → 위치 순서로
    b.writeUInt16LE(ZIP64_EXTRA_ID, x);
    b.writeUInt16LE(b.length - x - 4, x + 2);
    x += 4;
    if (f.sizes) {
      b.writeBigUInt64LE(BigInt(e.size), x);
      b.writeBigUInt64LE(BigInt(e.size), x + 8);
      x += 16;
    }
    if (f.offset) b.writeBigUInt64LE(BigInt(e.offset), x);
  }
  return b;
}

function endRecords(p: Plan, force: boolean): Buffer {
  const parts: Buffer[] = [];
  if (p.zip64End) {
    const z = Buffer.alloc(ZIP64_END_RECORD);
    z.writeUInt32LE(SIG_ZIP64_END, 0);
    z.writeBigUInt64LE(BigInt(ZIP64_END_RECORD - 12), 4); // 이 필드 뒤의 레코드 길이
    z.writeUInt16LE((HOST_UNIX << 8) | VERSION_ZIP64, 12);
    z.writeUInt16LE(VERSION_ZIP64, 14);
    // 16: 이 디스크 번호(0), 20: 목차가 시작하는 디스크(0)
    z.writeBigUInt64LE(BigInt(p.entries.length), 24);
    z.writeBigUInt64LE(BigInt(p.entries.length), 32);
    z.writeBigUInt64LE(BigInt(p.centralSize), 40);
    z.writeBigUInt64LE(BigInt(p.centralOffset), 48);
    const l = Buffer.alloc(ZIP64_LOCATOR);
    l.writeUInt32LE(SIG_ZIP64_LOCATOR, 0);
    // 4: ZIP64 끝 레코드가 있는 디스크(0)
    l.writeBigUInt64LE(BigInt(p.centralOffset + p.centralSize), 8);
    l.writeUInt32LE(1, 16); // 전체 디스크 수
    parts.push(z, l);
  }
  const count = force || p.entries.length >= U16_MAX ? U16_MAX : p.entries.length;
  const e = Buffer.alloc(END_RECORD);
  e.writeUInt32LE(SIG_END, 0);
  e.writeUInt16LE(count, 8);
  e.writeUInt16LE(count, 10);
  e.writeUInt32LE(force || p.centralSize >= U32_MAX ? U32_MAX : p.centralSize, 12);
  e.writeUInt32LE(force || p.centralOffset >= U32_MAX ? U32_MAX : p.centralOffset, 16);
  parts.push(e);
  return Buffer.concat(parts);
}

/**
 * ZIP 내용을 조각(Buffer)으로 차례대로 내보낸다. Readable.from(zipStream(...))으로 응답에 흘려보낸다.
 * 전체 크기는 zipSize(entries)와 같다. 항목 이름은 호출한 쪽이 정리해서 넘긴다 (zip-name.ts uniqueZipNames).
 * 실패: 파일의 실제 크기가 size와 다르면 Error (스트림이 끊긴다)
 */
export async function* zipStream(
  entries: readonly ZipEntry[],
  opts: ZipOptions = {},
): AsyncGenerator<Buffer> {
  const force = opts.forceZip64 ?? false;
  const p = plan(entries, opts);
  if (entries.every((e) => e.crc !== undefined && e.openAt)) {
    yield* zipFromKnownCrc(entries, p, force, opts.start ?? 0);
    return;
  }
  if (opts.start)
    throw new Error('CRC를 모르는 ZIP은 중간부터 만들 수 없어요 (start는 0이어야 해요).');
  const crcs: number[] = [];
  for (let i = 0; i < entries.length; i++) {
    const e = p.entries[i];
    yield localHeader(e);
    let crc = 0;
    let read = 0;
    const source = await entries[i].open();
    try {
      for await (const chunk of source) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        read += buf.length;
        if (read > e.size) break;
        crc = crc32(buf, crc);
        yield buf;
      }
    } finally {
      // 끝까지 읽었든, 크기가 달라 멈췄든, 받는 쪽이 끊어 이 함수가 중간에 끝났든(return) 항목의 파일을 닫는다.
      // for await도 중간에 빠져나갈 때 스트림을 닫지만, 그 동작에만 기대지 않고 열어 둔 파일(fd)이 남지 않게 직접 닫는다
      (source as { destroy?: () => void }).destroy?.();
    }
    if (read !== e.size) {
      throw new Error(`ZIP 항목의 실제 크기가 다릅니다: ${entries[i].name} (${read}/${e.size})`);
    }
    crcs.push(crc);
    yield descriptor(e, crc);
  }
  yield Buffer.concat(p.entries.map((e, i) => centralHeader(e, crcs[i], force)));
  yield endRecords(p, force);
}

/** 읽은 바이트 수가 size와 같은지 확인하며 그대로 내보낸다 (크기가 다르면 위치가 어긋나므로 끊는다) */
async function* exactly(
  source: AsyncIterable<Uint8Array>,
  size: number,
  name: string,
): AsyncGenerator<Buffer> {
  let read = 0;
  try {
    for await (const chunk of source) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      read += buf.length;
      if (read > size) break;
      yield buf;
    }
  } finally {
    (source as { destroy?: () => void }).destroy?.();
  }
  if (read !== size) throw new Error(`ZIP 항목의 실제 크기가 다릅니다: ${name} (${read}/${size})`);
}

/**
 * CRC를 모두 아는 ZIP: start 위치부터 내보낸다 (ZipOptions.start 설명). 만들어지는 바이트는 zipStream의 처음부터 만들기와 같다.
 * 조각(헤더·파일 내용·디스크립터·목차·끝 레코드)마다 [pos, pos+길이)가 start보다 앞이면 건너뛰고, 걸치면 뒷부분만 내보낸다
 */
async function* zipFromKnownCrc(
  entries: readonly ZipEntry[],
  p: Plan,
  force: boolean,
  start: number,
): AsyncGenerator<Buffer> {
  let pos = 0;
  // 버퍼 조각: start 앞이면 버리고, 걸치면 뒷부분만
  function* piece(b: Buffer): Generator<Buffer> {
    const from = Math.max(0, start - pos);
    pos += b.length;
    if (from < b.length) yield from === 0 ? b : b.subarray(from);
  }
  for (let i = 0; i < entries.length; i++) {
    const e = p.entries[i];
    const crc = entries[i].crc!;
    yield* piece(localHeader(e));
    const from = Math.max(0, start - pos);
    if (from < e.size) {
      yield* exactly(await entries[i].openAt!(from), e.size - from, entries[i].name);
    }
    pos += e.size;
    yield* piece(descriptor(e, crc));
  }
  yield* piece(Buffer.concat(p.entries.map((e, i) => centralHeader(e, entries[i].crc!, force))));
  yield* piece(endRecords(p, force));
}

/**
 * 크기를 미리 모르는 항목을 묶는다 (내 데이터 내보내기처럼 DB 행을 나눠 읽으며 JSON을 만드는 경우, data-export.service.ts).
 * 로컬 헤더에는 원래도 크기·CRC를 0으로 적고 데이터 디스크립터에 적으므로(FLAG_DESCRIPTOR), 읽으면서 센 크기를 디스크립터와
 * 목차에만 넣으면 된다. 그래서 같은 내용이면 zipStream과 바이트까지 같은 ZIP이 나온다 (zip.spec.ts에서 확인).
 * 다른 점은 전체 크기를 미리 알 수 없다는 것뿐이라, 응답에 Content-Length 없이(chunked) 보낸다.
 * shortcut: 항목 하나가 4GB를 넘으면 끊는다 (로컬 헤더를 ZIP64로 미리 적어야 해서). 내보내기 JSON은 그 근처도 안 간다, 큰 파일을 담게 되면 ZIP64 로컬 헤더를 항상 쓰게 바꾼다
 */
export async function* zipStreamUnsized(
  entries: readonly Pick<ZipEntry, 'name' | 'modifiedAt' | 'open'>[],
): AsyncGenerator<Buffer> {
  const done: PlannedEntry[] = [];
  const crcs: number[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    if (name.length === 0 || name.length > U16_MAX) {
      throw new Error('ZIP 항목 이름의 길이가 올바르지 않아요.');
    }
    const e: PlannedEntry = {
      name,
      size: 0,
      offset,
      zip64: false,
      ...dosDateTime(entry.modifiedAt),
    };
    const head = localHeader(e);
    yield head;
    let crc = 0;
    const source = await entry.open();
    try {
      for await (const chunk of source) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        e.size += buf.length;
        if (e.size >= U32_MAX) throw new Error(`ZIP 항목이 4GB를 넘었어요: ${entry.name}`);
        crc = crc32(buf, crc);
        yield buf;
      }
    } finally {
      (source as { destroy?: () => void }).destroy?.();
    }
    yield descriptor(e, crc);
    offset += head.length + e.size + descriptorLength(false);
    done.push(e);
    crcs.push(crc);
  }
  const centralSize = done.reduce((sum, e) => sum + centralLength(e, false), 0);
  const p: Plan = {
    entries: done,
    centralOffset: offset,
    centralSize,
    zip64End: done.length >= U16_MAX || offset >= U32_MAX || centralSize >= U32_MAX,
    total: 0, // 끝 레코드는 total을 쓰지 않는다
  };
  yield Buffer.concat(done.map((e, i) => centralHeader(e, crcs[i], false)));
  yield endRecords(p, false);
}
