// ZIP 작성기(zip.ts) 단위 테스트.
// 만든 ZIP을 아래의 작은 읽기 함수로 다시 읽어, 목차·로컬 헤더·데이터 디스크립터·CRC가 서로 맞는지 확인한다.
// (Node에는 ZIP을 푸는 내장 기능이 없어서, 형식 문서(APPNOTE)대로 필요한 만큼만 읽는다)
import { crc32 } from 'node:zlib';
import { zipSize, zipStream, zipStreamUnsized, ZipEntry, ZipOptions } from './zip';

interface ReadEntry {
  name: string;
  flags: number;
  method: number;
  crc: number;
  size: number;
  offset: number;
  data: Buffer;
  dosDate: number;
  localZip64: boolean;
}

const U32_MAX = 0xffffffff;

/** 형식대로 다시 읽기. 어긋나면 예외 */
function readZip(buf: Buffer): { entries: ReadEntry[]; zip64: boolean } {
  const end = buf.length - 22;
  expect(buf.readUInt32LE(end)).toBe(0x06054b50);
  let count = buf.readUInt16LE(end + 10);
  let cdSize = buf.readUInt32LE(end + 12);
  let cdOffset = buf.readUInt32LE(end + 16);
  const zip64 = end >= 20 && buf.readUInt32LE(end - 20) === 0x07064b50;
  if (zip64) {
    const z = Number(buf.readBigUInt64LE(end - 20 + 8));
    expect(buf.readUInt32LE(z)).toBe(0x06064b50);
    count = Number(buf.readBigUInt64LE(z + 32));
    cdSize = Number(buf.readBigUInt64LE(z + 40));
    cdOffset = Number(buf.readBigUInt64LE(z + 48));
    expect(z).toBe(cdOffset + cdSize); // ZIP64 끝 레코드는 목차 바로 뒤
  }
  const entries: ReadEntry[] = [];
  let p = cdOffset;
  for (let i = 0; i < count; i++) {
    expect(buf.readUInt32LE(p)).toBe(0x02014b50);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    let size = buf.readUInt32LE(p + 24);
    let compressed = buf.readUInt32LE(p + 20);
    let offset = buf.readUInt32LE(p + 42);
    // ZIP64 추가 필드: 0xFFFFFFFF로 적힌 값만 순서대로 들어 있다
    let x = p + 46 + nameLen;
    const extraEnd = x + extraLen;
    while (x < extraEnd) {
      const id = buf.readUInt16LE(x);
      const len = buf.readUInt16LE(x + 2);
      if (id === 0x0001) {
        let y = x + 4;
        if (size === U32_MAX) size = Number(buf.readBigUInt64LE((y += 8) - 8));
        if (compressed === U32_MAX) compressed = Number(buf.readBigUInt64LE((y += 8) - 8));
        if (offset === U32_MAX) offset = Number(buf.readBigUInt64LE(y));
      }
      x += 4 + len;
    }
    expect(compressed).toBe(size); // STORE
    const entry = {
      name: buf.toString('utf8', p + 46, p + 46 + nameLen),
      flags: buf.readUInt16LE(p + 8),
      method: buf.readUInt16LE(p + 10),
      crc: buf.readUInt32LE(p + 16),
      dosDate: buf.readUInt16LE(p + 14),
      size,
      offset,
    };
    // 로컬 헤더 → 데이터 → 데이터 디스크립터
    expect(buf.readUInt32LE(offset)).toBe(0x04034b50);
    expect(buf.toString('utf8', offset + 30, offset + 30 + nameLen)).toBe(entry.name);
    const localExtra = buf.readUInt16LE(offset + 28);
    const localZip64 = localExtra > 0 && buf.readUInt16LE(offset + 30 + nameLen) === 0x0001;
    const start = offset + 30 + buf.readUInt16LE(offset + 26) + localExtra;
    const data = buf.subarray(start, start + size);
    expect(crc32(data)).toBe(entry.crc);
    const d = start + size;
    expect(buf.readUInt32LE(d)).toBe(0x08074b50);
    expect(buf.readUInt32LE(d + 4)).toBe(entry.crc);
    if (localZip64) {
      expect(Number(buf.readBigUInt64LE(d + 8))).toBe(size);
      expect(Number(buf.readBigUInt64LE(d + 16))).toBe(size);
    } else {
      expect(buf.readUInt32LE(d + 8)).toBe(size);
      expect(buf.readUInt32LE(d + 12)).toBe(size);
    }
    entries.push({ ...entry, data, localZip64 });
    p += 46 + nameLen + extraLen + commentLen;
  }
  expect(p).toBe(cdOffset + cdSize);
  return { entries, zip64 };
}

/** 내용을 여러 조각으로 나눠 주는 항목 (스트리밍처럼) */
const entry = (name: string, content: Buffer, chunk = 7): ZipEntry => ({
  name,
  size: content.length,
  modifiedAt: new Date('2026-10-30T03:04:06Z'), // 한국 시간 12:04:06
  open: async function* () {
    for (let i = 0; i < content.length; i += chunk) {
      await Promise.resolve();
      yield content.subarray(i, i + chunk);
    }
  },
});

async function build(entries: ZipEntry[], opts?: ZipOptions): Promise<Buffer> {
  const parts: Buffer[] = [];
  for await (const part of zipStream(entries, opts)) parts.push(part);
  return Buffer.concat(parts);
}

describe('zipStream', () => {
  const photo = Buffer.from('사진 데이터'.repeat(50));
  const video = Buffer.alloc(1000, 0xab);

  it('여러 파일을 STORE로 묶고, 다시 읽으면 이름·내용·CRC가 그대로다', async () => {
    const entries = [
      entry('컷1.jpg', photo),
      entry('광고 영상.mp4', video),
      entry('빈.txt', Buffer.alloc(0)),
    ];
    const zip = await build(entries);
    expect(zip.length).toBe(zipSize(entries)); // Content-Length로 쓰는 값과 실제 크기가 같다

    const read = readZip(zip);
    expect(read.zip64).toBe(false);
    expect(read.entries.map((e) => e.name)).toEqual(['컷1.jpg', '광고 영상.mp4', '빈.txt']);
    expect(read.entries[0].data.equals(photo)).toBe(true);
    expect(read.entries[1].data.equals(video)).toBe(true);
    expect(read.entries[2].size).toBe(0);
    for (const e of read.entries) {
      expect(e.method).toBe(0); // 압축 안 함
      expect(e.flags & 0x0800).toBe(0x0800); // UTF-8 이름
      expect(e.flags & 0x0008).toBe(0x0008); // 데이터 디스크립터
      expect(e.localZip64).toBe(false);
    }
    // 2026-10-30 (한국 시간) → MS-DOS 날짜
    expect(read.entries[0].dosDate).toBe(((2026 - 1980) << 9) | (10 << 5) | 30);
  });

  it('ZIP64로 적어도 같은 내용으로 읽힌다 (4GB를 넘는 경우와 같은 형식)', async () => {
    const entries = [entry('a.jpg', photo), entry('b.mp4', video)];
    const zip = await build(entries, { forceZip64: true });
    expect(zip.length).toBe(zipSize(entries, { forceZip64: true }));
    const read = readZip(zip);
    expect(read.zip64).toBe(true);
    expect(read.entries.every((e) => e.localZip64)).toBe(true);
    expect(read.entries[1].data.equals(video)).toBe(true);
    expect(read.entries[1].offset).toBeGreaterThan(0);
  });

  it('파일이 없으면 빈 ZIP(끝 레코드만)', async () => {
    const zip = await build([]);
    expect(zip.length).toBe(22);
    expect(readZip(zip).entries).toEqual([]);
  });

  it('실제 크기가 알려준 크기와 다르면 스트림을 끊는다', async () => {
    const short = { ...entry('a.jpg', photo), size: photo.length + 1 };
    await expect(build([short])).rejects.toThrow('실제 크기');
    const long = { ...entry('a.jpg', photo), size: photo.length - 1 };
    await expect(build([long])).rejects.toThrow('실제 크기');
  });

  it('크기가 0 이상의 정수가 아니면 시작하기 전에 거절한다', () => {
    const at = new Date();
    // 음수 크기
    expect(() => zipSize([{ name: 'a', size: -1, modifiedAt: at }])).toThrow('크기');
    // 소수·NaN·무한대: "size < 0" 검사만으로는 걸러지지 않아(NaN < 0 은 false) 오프셋 계산이 어긋난다
    for (const size of [1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => zipSize([{ name: 'a', size, modifiedAt: at }])).toThrow('크기');
    }
  });

  it('이름이 비어 있으면 시작하기 전에 거절한다', () => {
    expect(() => zipSize([{ name: '', size: 1, modifiedAt: new Date() }])).toThrow('이름');
  });
});

describe('CRC를 미리 아는 ZIP — 이어받기 (#18)', () => {
  const files = [Buffer.from('첫 번째 파일 내용'), Buffer.alloc(300, 7), Buffer.from('셋')];
  const at = new Date('2026-11-19T00:00:00Z');
  async function* one(b: Buffer) {
    await Promise.resolve();
    yield b;
  }
  const known = (opened: number[]): ZipEntry[] =>
    files.map((b, i) => ({
      name: `f${i}.bin`,
      size: b.length,
      modifiedAt: at,
      open: () => one(b),
      crc: crc32(b),
      openAt: (offset: number) => {
        opened.push(i);
        return one(b.subarray(offset));
      },
    }));
  const unknown: ZipEntry[] = files.map((b, i) => ({
    name: `f${i}.bin`,
    size: b.length,
    modifiedAt: at,
    open: () => one(b),
  }));
  const collect = async (g: AsyncIterable<Buffer>) => {
    const parts: Buffer[] = [];
    for await (const c of g) parts.push(c);
    return Buffer.concat(parts);
  };

  it('CRC를 미리 알아도 처음부터 만든 ZIP과 바이트까지 같다', async () => {
    const a = await collect(zipStream(unknown));
    const b = await collect(zipStream(known([])));
    expect(b.equals(a)).toBe(true);
  });

  it('어느 위치에서 시작해도 전체 ZIP의 그 뒷부분과 같다', async () => {
    const full = await collect(zipStream(unknown));
    for (let start = 0; start <= full.length; start++) {
      const part = await collect(zipStream(known([]), { start }));
      expect(part.equals(full.subarray(start))).toBe(true);
    }
  });

  it('시작 위치 앞의 파일은 열지 않는다', async () => {
    const full = await collect(zipStream(unknown));
    const opened: number[] = [];
    // 마지막 파일 내용 안쪽에서 시작 → 앞의 두 파일은 열지 않는다
    const start = full.indexOf(files[2]) + 1;
    await collect(zipStream(known(opened), { start }));
    expect(opened).toEqual([2]);
  });

  it('CRC를 모르는 항목이 있으면 중간부터 만들지 않는다', async () => {
    await expect(collect(zipStream(unknown, { start: 5 }))).rejects.toThrow();
  });
});

describe('zipStreamUnsized — 크기를 미리 모르는 항목 (내 데이터 내보내기)', () => {
  it('같은 내용이면 zipStream과 바이트까지 같고, 다시 읽으면 내용·CRC가 그대로다', async () => {
    const entries = [
      entry('profile.json', Buffer.from('{"이름": "가"}')),
      entry('빈.json', Buffer.alloc(0)),
      entry('activity.json', Buffer.from('[1,2,3]'.repeat(300)), 13),
    ];
    const parts: Buffer[] = [];
    for await (const part of zipStreamUnsized(entries)) parts.push(part);
    const zip = Buffer.concat(parts);
    expect(zip.equals(await build(entries))).toBe(true);
    expect(readZip(zip).entries.map((e) => e.name)).toEqual([
      'profile.json',
      '빈.json',
      'activity.json',
    ]);
  });
});
