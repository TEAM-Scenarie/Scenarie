// Range 요청 헤더 해석 (byte-range.ts) 단위 테스트
import { parseByteRange } from './byte-range';

describe('parseByteRange', () => {
  const SIZE = 1000;

  it('헤더가 없으면 전체를 보낸다 (null)', () => {
    expect(parseByteRange(undefined, SIZE)).toBeNull();
    expect(parseByteRange('', SIZE)).toBeNull();
  });

  it('시작-끝 구간을 그대로 돌려주고, 끝이 파일을 넘으면 마지막 바이트까지로 줄인다', () => {
    expect(parseByteRange('bytes=0-1', SIZE)).toEqual({ start: 0, end: 1 }); // Safari의 첫 확인 요청
    expect(parseByteRange('bytes=100-199', SIZE)).toEqual({ start: 100, end: 199 });
    expect(parseByteRange('bytes=900-5000', SIZE)).toEqual({ start: 900, end: 999 });
    expect(parseByteRange('bytes=999-999', SIZE)).toEqual({ start: 999, end: 999 });
  });

  it('끝을 생략하면 시작부터 파일 끝까지', () => {
    expect(parseByteRange('bytes=250-', SIZE)).toEqual({ start: 250, end: 999 });
    expect(parseByteRange('bytes=0-', SIZE)).toEqual({ start: 0, end: 999 });
  });

  it('bytes=-n 은 마지막 n바이트이고, 파일보다 크면 전체', () => {
    expect(parseByteRange('bytes=-100', SIZE)).toEqual({ start: 900, end: 999 });
    expect(parseByteRange('bytes=-5000', SIZE)).toEqual({ start: 0, end: 999 });
  });

  it('파일 안에 해당하는 바이트가 없으면 unsatisfiable (416)', () => {
    expect(parseByteRange('bytes=1000-', SIZE)).toBe('unsatisfiable');
    expect(parseByteRange('bytes=1000-2000', SIZE)).toBe('unsatisfiable');
    expect(parseByteRange('bytes=-0', SIZE)).toBe('unsatisfiable');
    expect(parseByteRange('bytes=0-0', 0)).toBe('unsatisfiable');
    expect(parseByteRange('bytes=-10', 0)).toBe('unsatisfiable');
  });

  it('여러 구간·다른 단위·형식 오류는 무시하고 전체를 보낸다 (null)', () => {
    expect(parseByteRange('bytes=0-1,5-9', SIZE)).toBeNull();
    expect(parseByteRange('items=0-1', SIZE)).toBeNull();
    expect(parseByteRange('bytes=-', SIZE)).toBeNull();
    expect(parseByteRange('bytes=5-1', SIZE)).toBeNull(); // 끝이 시작보다 앞
    expect(parseByteRange('bytes=a-b', SIZE)).toBeNull();
    expect(parseByteRange('bytes=1.5-2', SIZE)).toBeNull();
    expect(parseByteRange('bytes=+1-2', SIZE)).toBeNull();
  });

  it('단위 이름의 대소문자와 앞뒤 공백은 가리지 않는다', () => {
    expect(parseByteRange(' Bytes=0-9 ', SIZE)).toEqual({ start: 0, end: 9 });
  });

  it('정수로 정확히 읽을 수 없을 만큼 큰 값은 파일 끝으로 본다', () => {
    expect(parseByteRange('bytes=0-99999999999999999999', SIZE)).toEqual({ start: 0, end: 999 });
    expect(parseByteRange('bytes=99999999999999999999-', SIZE)).toBe('unsatisfiable');
  });
});
