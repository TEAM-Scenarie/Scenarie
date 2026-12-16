// ZIP 항목 이름 정리(zip-name.ts) 단위 테스트
import { sanitizeZipName, uniqueZipNames } from './zip-name';

describe('sanitizeZipName', () => {
  it('경로 구분자를 없애 압축을 푸는 폴더 밖을 가리키지 않게 한다', () => {
    expect(sanitizeZipName('../../보정본.jpg')).toBe('_.._보정본.jpg');
    expect(sanitizeZipName('/etc/passwd')).toBe('_etc_passwd');
    expect(sanitizeZipName('C:\\Windows\\a.jpg')).toBe('C__Windows_a.jpg');
    expect(sanitizeZipName('..')).toBe('file');
    expect(sanitizeZipName('.')).toBe('file');
  });

  it('제어 문자·방향 바꿈 문자를 지우고 Windows에서 못 쓰는 문자를 바꾼다', () => {
    expect(sanitizeZipName('a\u0000b\nc\u007f.jpg')).toBe('abc.jpg');
    expect(sanitizeZipName('사진\u202Egpj.exe')).toBe('사진gpj.exe');
    expect(sanitizeZipName('a<b>c:d"e|f?g*.png')).toBe('a_b_c_d_e_f_g_.png');
  });

  it('앞뒤 점·공백, Windows 장치 이름, 빈 이름을 정리한다', () => {
    expect(sanitizeZipName('  .숨김.jpg. . ')).toBe('숨김.jpg');
    expect(sanitizeZipName('CON.txt')).toBe('_CON.txt');
    expect(sanitizeZipName('lpt1')).toBe('_lpt1');
    expect(sanitizeZipName('console.txt')).toBe('console.txt');
    // 확장자가 여러 개여도 첫 점 앞부분이 장치 이름이면 Windows는 만들지 못한다
    expect(sanitizeZipName('nul.tar.gz')).toBe('_nul.tar.gz');
    expect(sanitizeZipName('CON.backup.zip')).toBe('_CON.backup.zip');
    expect(sanitizeZipName('com1 .final.jpg')).toBe('_com1 .final.jpg');
    expect(sanitizeZipName('nullable.tar.gz')).toBe('nullable.tar.gz');
    expect(sanitizeZipName('my.con.txt')).toBe('my.con.txt');
    expect(sanitizeZipName('\u0001\u0002')).toBe('file');
  });

  it('이름 없이 확장자만 있는 이름은 기본 이름을 붙여 확장자를 지킨다', () => {
    expect(sanitizeZipName('.png')).toBe('file.png');
    expect(sanitizeZipName('   .png')).toBe('file.png');
    expect(sanitizeZipName('..png ')).toBe('file.png');
    expect(uniqueZipNames(['.png', '   .png', 'file.png'])).toEqual([
      'file.png',
      'file (2).png',
      'file (3).png',
    ]);
    // 점이 더 있으면 확장자만 있는 이름이 아니다 (앞의 점만 지운다)
    expect(sanitizeZipName('.숨김.jpg')).toBe('숨김.jpg');
    // 확장자로 보기에 너무 긴 덩어리는 이름으로 본다
    expect(sanitizeZipName('.verylongname1')).toBe('verylongname1');
  });

  it('위 첨자 번호(¹²³)·0번의 COM·LPT도 장치 이름으로 본다', () => {
    expect(sanitizeZipName('COM¹.txt')).toBe('_COM¹.txt');
    expect(sanitizeZipName('lpt²')).toBe('_lpt²');
    expect(sanitizeZipName('LPT³.tar.gz')).toBe('_LPT³.tar.gz');
    expect(sanitizeZipName('com0.jpg')).toBe('_com0.jpg');
    expect(sanitizeZipName('com¹a.txt')).toBe('com¹a.txt');
    expect(sanitizeZipName('com10.txt')).toBe('com10.txt');
  });

  it('macOS의 분리된 한글(NFD)을 합친다(NFC)', () => {
    const nfd = '캔들.jpg'.normalize('NFD');
    expect(sanitizeZipName(nfd)).toBe('캔들.jpg'.normalize('NFC'));
  });

  it('긴 이름은 확장자를 남기고 200바이트 안으로 자른다 (한글이 반으로 잘리지 않게)', () => {
    const name = sanitizeZipName(`${'가'.repeat(100)}.mp4`);
    expect(Buffer.byteLength(name)).toBeLessThanOrEqual(200);
    expect(name.endsWith('.mp4')).toBe(true);
    expect(name).toMatch(/^가+\.mp4$/);
  });
});

describe('uniqueZipNames', () => {
  it('겹치는 이름(대소문자 무시)에 번호를 붙이고 순서는 그대로 둔다', () => {
    expect(uniqueZipNames(['a.jpg', 'A.JPG', 'a.jpg', 'b.mp4'])).toEqual([
      'a.jpg',
      'A (2).JPG',
      'a (3).jpg',
      'b.mp4',
    ]);
  });

  it('원래 있던 "a (2).jpg"는 그 파일에 남겨 두고 겹친 이름은 다음 번호를 받는다', () => {
    expect(uniqueZipNames(['a.jpg', 'a.jpg', 'a (2).jpg'])).toEqual([
      'a.jpg',
      'a (3).jpg',
      'a (2).jpg',
    ]);
  });

  it('정리한 뒤에 같아지는 이름도 겹친 것으로 본다', () => {
    expect(uniqueZipNames(['../a.jpg', '/a.jpg', 'x'])).toEqual(['_a.jpg', '_a (2).jpg', 'x']);
  });

  it('번호를 붙여도 길이 제한을 넘지 않는다', () => {
    const long = `${'나'.repeat(80)}.png`;
    const [first, second] = uniqueZipNames([long, long]);
    expect(Buffer.byteLength(second)).toBeLessThanOrEqual(200);
    expect(second.endsWith(' (2).png')).toBe(true);
    expect(first).not.toBe(second);
  });
});
