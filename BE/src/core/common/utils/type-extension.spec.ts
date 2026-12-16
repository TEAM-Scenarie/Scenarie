// 파일 이름 확장자 맞추기 (type-extension.ts) 단위 테스트
import { typeExtensionSuffix, withTypeExtension } from './type-extension';

describe('withTypeExtension', () => {
  it('확장자가 실제 형식과 맞으면 그대로 둔다 (대소문자·별칭 포함)', () => {
    expect(withTypeExtension('캔들.jpg', 'image/jpeg')).toBe('캔들.jpg');
    expect(withTypeExtension('캔들.JPEG', 'image/jpeg')).toBe('캔들.JPEG');
    expect(withTypeExtension('IMG_0001.HEIF', 'image/heic')).toBe('IMG_0001.HEIF');
    expect(withTypeExtension('최종본.mov', 'video/quicktime')).toBe('최종본.mov');
    expect(withTypeExtension('견적서.pdf', 'application/pdf')).toBe('견적서.pdf');
  });

  it('확장자가 실제 형식과 다르면 실제 형식의 확장자를 뒤에 붙인다', () => {
    expect(withTypeExtension('견적서.html', 'image/jpeg')).toBe('견적서.html.jpg');
    expect(withTypeExtension('run.hta', 'image/png')).toBe('run.hta.png');
    expect(withTypeExtension('영상.mp4', 'video/quicktime')).toBe('영상.mp4.mov');
    expect(withTypeExtension('묶음.zip.exe', 'application/zip')).toBe('묶음.zip.exe.zip');
  });

  it('확장자가 없거나 점으로 끝나는 이름에도 붙인다', () => {
    expect(withTypeExtension('photo', 'image/webp')).toBe('photo.webp');
    expect(withTypeExtension('photo.', 'image/webp')).toBe('photo..webp');
  });

  it('모르는 형식이면 이름을 바꾸지 않는다', () => {
    expect(withTypeExtension('a.html', 'text/html')).toBe('a.html');
    expect(typeExtensionSuffix('a.html', 'application/octet-stream')).toBe('');
  });

  it('붙일 꼬리말만 따로 구한다 (길이 제한 안에서 이름을 자를 때 쓴다)', () => {
    expect(typeExtensionSuffix('견적서.html', 'image/jpeg')).toBe('.jpg');
    expect(typeExtensionSuffix('견적서.jpg', 'image/jpeg')).toBe('');
  });
});
