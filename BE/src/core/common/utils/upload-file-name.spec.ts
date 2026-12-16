// 업로드 파일 이름 정리 (upload-file-name.ts) 단위 테스트
import { decodeUploadFileName, encodeDispositionName } from './upload-file-name';

/** multer가 넘기는 모양: UTF-8 바이트를 latin1로 읽은 문자열 */
const asMulter = (name: string) => Buffer.from(name, 'utf8').toString('latin1');
const ch = (...cps: number[]) => String.fromCodePoint(...cps);

describe('decodeUploadFileName', () => {
  it('latin1로 깨진 한글 이름을 원래대로 되돌린다', () => {
    expect(decodeUploadFileName(asMulter('캔들.jpg'), 'image/jpeg')).toBe('캔들.jpg');
  });

  it('NFD(자모를 나눈 표기) 한글 이름은 NFC로 맞춘다', () => {
    const nfd = '최종본.jpg'.normalize('NFD');
    expect(nfd).not.toBe('최종본.jpg'); // 정말 나뉜 표기인지
    const saved = decodeUploadFileName(asMulter(nfd), 'image/jpeg');
    expect(saved).toBe('최종본.jpg');
    expect(saved.normalize('NFC')).toBe(saved);
  });

  it('이름 끝의 공백·점은 지우고 확장자를 판단한다 (".jpg"를 한 번 더 붙이지 않음)', () => {
    expect(decodeUploadFileName(asMulter('최종본.jpg '), 'image/jpeg')).toBe('최종본.jpg');
    expect(decodeUploadFileName(asMulter('최종본.jpg.'), 'image/jpeg')).toBe('최종본.jpg');
    expect(decodeUploadFileName(asMulter('최종본.jpg . .'), 'image/jpeg')).toBe('최종본.jpg');
    expect(decodeUploadFileName(asMulter(`  사진.png${ch(0x3000)}`), 'image/png')).toBe('사진.png');
    // 확장자가 다르면 지금처럼 실제 형식의 확장자를 붙인다
    expect(decodeUploadFileName(asMulter('견적서.html '), 'image/png')).toBe('견적서.html.png');
  });

  it('남는 글자가 없으면 file + 실제 형식 확장자', () => {
    expect(decodeUploadFileName('...', 'image/png')).toBe('file.png');
    expect(decodeUploadFileName('   ', 'application/pdf')).toBe('file.pdf');
  });

  it('제어 문자·글자 방향 제어 문자는 지우고 경로 문자는 _로 바꾼다', () => {
    expect(decodeUploadFileName(asMulter(`a${ch(0x202e)}gnp.exe`), 'image/png')).toBe(
      'agnp.exe.png',
    );
    expect(decodeUploadFileName(asMulter('a\nb.png'), 'image/png')).toBe('ab.png');
    expect(decodeUploadFileName('a/b\\c.png', 'image/png')).toBe('a_b_c.png');
  });

  it('255자에 맞추되 붙인 확장자는 자르지 않고, 자른 끝의 공백·점도 지운다', () => {
    const long = `${'가'.repeat(250)} . ${'나'.repeat(20)}.html`;
    const saved = decodeUploadFileName(asMulter(long), 'image/png');
    expect(Array.from(saved).length).toBeLessThanOrEqual(255);
    expect(saved.endsWith('.png')).toBe(true);
    expect(saved).toBe(`${'가'.repeat(250)}.png`);
  });

  it('이미 올바른 문자열(latin1로 읽히지 않은 이름)은 그대로 쓴다', () => {
    expect(decodeUploadFileName('캔들.jpg', 'image/jpeg')).toBe('캔들.jpg');
  });
});

describe('encodeDispositionName (RFC 5987 filename*)', () => {
  it("' ( ) *도 %로 바꾼다 (encodeURIComponent는 그대로 둔다)", () => {
    expect(encodeDispositionName("봄's (최종)*.jpg")).toBe(
      '%EB%B4%84%27s%20%28%EC%B5%9C%EC%A2%85%29%2A.jpg',
    );
  });
});
