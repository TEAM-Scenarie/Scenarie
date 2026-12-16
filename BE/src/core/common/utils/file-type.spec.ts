import { detectFileType } from './file-type';

const bytes = (...parts: (number[] | string)[]) =>
  Buffer.concat(
    parts.map((p) => (typeof p === 'string' ? Buffer.from(p, 'latin1') : Buffer.from(p))),
  );

describe('detectFileType', () => {
  it('JPEG·PNG·WEBP·PDF·HEIC를 내용으로 판별한다', () => {
    expect(detectFileType(bytes([0xff, 0xd8, 0xff, 0xe0], 'rest'))?.ext).toBe('jpg');
    expect(detectFileType(bytes([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))?.ext).toBe(
      'png',
    );
    expect(detectFileType(bytes('RIFF', [0, 0, 0, 0], 'WEBPVP8 '))?.ext).toBe('webp');
    expect(detectFileType(bytes('%PDF-1.7'))?.ext).toBe('pdf');
    expect(detectFileType(bytes([0, 0, 0, 0x18], 'ftypheic'))?.ext).toBe('heic');
  });

  it('납품용 영상(MP4·MOV)과 ZIP을 판별한다', () => {
    expect(detectFileType(bytes([0, 0, 0, 0x18], 'ftypmp42'))).toEqual({
      mime: 'video/mp4',
      ext: 'mp4',
    });
    expect(detectFileType(bytes([0, 0, 0, 0x14], 'ftypqt  '))?.ext).toBe('mov');
    expect(detectFileType(bytes('PK', [0x03, 0x04], 'rest'))?.ext).toBe('zip');
  });

  it('모르는 형식이나 이름만 바꾼 파일은 null', () => {
    expect(detectFileType(bytes('<html><script>'))).toBeNull(); // evil.html → photo.jpg
    expect(detectFileType(bytes('GIF89a'))).toBeNull();
    expect(detectFileType(bytes([0, 0, 0, 0x18], 'ftypxxxx'))).toBeNull(); // 모르는 브랜드
    expect(detectFileType(Buffer.alloc(0))).toBeNull();
  });
});
