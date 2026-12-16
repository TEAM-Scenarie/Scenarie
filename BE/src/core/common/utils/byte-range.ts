// HTTP Range 요청 헤더("Range: bytes=0-1023")를 읽어 보낼 구간을 정한다. (RFC 9110 14.1~14.4)
//
// [왜 필요한가]
//   파일 content API(domains/files/files.controller.ts)는 납품 영상(mp4·mov, 수백 MB)도 보낸다.
//   - iOS·macOS Safari는 <video>를 재생하기 전에 "bytes=0-1"처럼 일부만 요청해 보고,
//     206(일부 응답)으로 답하지 않는 서버의 영상은 재생하지 않는다.
//   - 다른 브라우저도 영상 중간으로 건너뛰기(탐색)와 끊긴 다운로드 이어받기에 Range 요청을 쓴다.
//   구간을 지원하지 않으면 항상 처음부터 파일 전체를 다시 보내야 한다.
//
// [받는 형식]  하나의 구간만 받는다.
//   bytes=100-199  → 100~199번째 바이트 (끝이 파일 크기를 넘으면 마지막 바이트까지로 줄인다)
//   bytes=100-     → 100번째부터 끝까지
//   bytes=-500     → 마지막 500바이트 (파일보다 크면 전체)
//   여러 구간(bytes=0-1,5-9)은 multipart/byteranges 응답이 필요해서 지원하지 않는다 → 무시하고 전체(200)를 보낸다.
//   RFC는 서버가 Range를 무시하고 200으로 전체를 보내도 되게 허용한다. 형식이 틀린 헤더도 같은 이유로 무시한다.
//
// [결과]
//   null            : Range를 쓰지 않는다 → 200 + 전체
//   'unsatisfiable' : 형식은 맞지만 파일 안에 해당하는 바이트가 없다 (시작 위치가 파일 크기 이상 등) → 416
//   { start, end }  : 보낼 구간 (양 끝 포함, 0부터) → 206

export interface ByteRange {
  start: number; // 첫 바이트 위치 (포함)
  end: number; // 마지막 바이트 위치 (포함)
}

// "bytes=시작-끝" 한 개. 숫자는 10진수 숫자만 (공백·부호·소수점 없음)
const SINGLE_RANGE = /^bytes=(\d*)-(\d*)$/i;

export function parseByteRange(
  header: string | undefined,
  size: number,
): ByteRange | 'unsatisfiable' | null {
  if (!header) return null;
  const m = SINGLE_RANGE.exec(header.trim());
  if (!m) return null; // 다른 단위, 여러 구간, 형식 오류 → 무시하고 전체
  const [, first, last] = m;
  if (first === '' && last === '') return null; // "bytes=-" 는 형식 오류
  // 아주 긴 숫자는 정확한 정수로 읽을 수 없다 (Number.MAX_SAFE_INTEGER 초과). 그런 크기의 파일은 없으므로 끝까지로 본다
  const toInt = (s: string) => {
    const n = Number(s);
    return Number.isSafeInteger(n) ? n : Number.MAX_SAFE_INTEGER;
  };

  if (first === '') {
    // 끝에서부터 n바이트 (bytes=-n)
    const suffix = toInt(last);
    if (suffix === 0 || size === 0) return 'unsatisfiable';
    return { start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = toInt(first);
  if (last !== '' && toInt(last) < start) return null; // 끝이 시작보다 앞 → 형식 오류로 보고 무시
  if (start >= size) return 'unsatisfiable';
  const end = last === '' ? size - 1 : Math.min(toInt(last), size - 1);
  return { start, end };
}
