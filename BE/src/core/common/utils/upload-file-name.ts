// 업로드한 파일의 원래 이름(multipart filename)을 저장할 이름(files.original_name)으로 정리한다.
// (domains/files/file.service.ts의 일반 업로드·납품 파일 업로드가 같이 쓴다)
//
// [무엇을 하나] 순서대로
//   1) 글자 깨짐 복구: multer는 multipart의 파일 이름을 latin1로 읽어 한글 이름이 깨진다 ("ìº”ë“¤.jpg").
//      같은 바이트를 UTF-8로 다시 읽어 원래 이름으로 되돌린다.
//   2) NFC: macOS·iOS가 보내는 NFD 한글 이름("캔들" = 자모를 나눈 표기)을 완성형으로 맞춘다.
//      그대로 두면 목록·검색·다운로드 이름·ZIP 항목에서 자모가 풀어져 보이고 같은 이름끼리도 다르게 비교된다
//      (요청 본문·쿼리는 core/common/request-input.ts가 맞추지만, 파일 이름은 그보다 뒤에 multer가 읽는다).
//   3) 제어 문자·글자 방향 제어 문자 지우기 (text-rules.ts stripUnsafeTextChars). 이름·제목 입력처럼 400으로 거절하지 않는 이유:
//      파일 이름은 사용자가 직접 타이핑한 값이 아니라 운영체제·다른 프로그램이 정한 값이라, 거절하면 그 파일을 올릴 방법이 없다.
//      지우지 않으면 "\u202Egnp.exe"처럼 화면에 실제와 다른 확장자로 보이는 이름, 다운로드 헤더·ZIP 항목·목록에서 줄이 나뉘는 이름이 남는다.
//   4) 경로 문자(/·\)는 _로 바꾼다. (아래 [경로가 붙은 이름])
//   5) 앞뒤 공백과 끝의 점을 지운다: "최종본.jpg " · "최종본.jpg." → "최종본.jpg"
//      그대로 두면 다음 단계가 끝의 "jpg "·""를 확장자로 읽어 실제 형식의 확장자를 한 번 더 붙인다 ("최종본.jpg .jpg", "최종본.jpg..jpg").
//      Windows도 파일을 저장할 때 이름 끝의 공백·점을 지우므로, 받은 사람이 저장할 때와 같은 이름이 된다.
//   6) 확장자가 내용으로 판별한 형식과 다르면 실제 형식의 확장자를 붙인다 ("견적서.html" → "견적서.html.jpg", type-extension.ts).
//      이름만 바꿔 올린 파일을 저장·압축 해제했을 때 다른 프로그램(HTML 등)으로 열리지 않게 한다.
//   7) 컬럼 길이(255자)에 맞춘다. 붙인 확장자가 잘리지 않도록 그 길이만큼 이름 쪽을 자른다.
//      코드 포인트 기준으로 자른다: 이모지(서로게이트 쌍) 중간에서 잘리면 짝 없는 반쪽이 남아 DB 저장이 실패한다 (max-code-points.ts)
//   남는 글자가 없으면 "file"을 이름으로 쓴다.
//
// [경로가 붙은 이름]
//   multipart의 filename에 "사진/최종본.jpg"·"C:\Users\홍길동\Desktop\최종본.jpg"처럼 경로가 붙어 오면, multer(busboy)가 이 함수보다 먼저
//   마지막 / 또는 \ 뒤의 이름("최종본.jpg")만 남긴다 (multer의 preservePath 기본값 false). 이 동작을 그대로 쓴다.
//     - 브라우저는 파일 선택(input type=file)·끌어 놓기 모두 이름만 보낸다. 경로가 붙어 오는 것은 옛 브라우저(전체 경로를 보내던 IE)나
//       직접 만든 요청뿐이고, 그 앞부분은 대개 올린 사람 컴퓨터의 폴더 경로(사용자 계정 이름 포함)라 프로젝트 참여자에게 보일 이유가 없다.
//   4)는 그 뒤에도 남을 수 있는 구분자(다른 업로드 경로에서 이름을 넘기는 경우 등)를 _로 바꿔, 저장된 이름이 경로로 해석되지 않게 하는 안전장치다.
import { truncateCodePoints } from './max-code-points';
import { stripUnsafeTextChars } from './text-rules';
import { typeExtensionSuffix } from './type-extension';

/** files.original_name 컬럼 길이 (VARCHAR(255)) */
const MAX_NAME_LENGTH = 255;

// 이름 끝에서 지울 글자: 공백류(유니코드 White_Space)와 점
const TRAILING_SPACES_AND_DOTS = /[\s.]+$/u;

/** 앞뒤 공백, 끝의 점을 지운다 (위 5단계) */
function trimNameEnds(name: string): string {
  return name.trim().replace(TRAILING_SPACES_AND_DOTS, '');
}

/**
 * multer가 준 파일 이름(raw, latin1로 읽힌 값)과 내용으로 판별한 형식(mime)으로 저장할 이름을 만든다.
 * 예) ("최종본.jpg ", "image/jpeg") → "최종본.jpg" / ("견적서.html", "image/png") → "견적서.html.png"
 */
export function decodeUploadFileName(raw: string, mime: string): string {
  const utf8 = Buffer.from(raw, 'latin1').toString('utf8');
  // 디코딩 결과에 깨진 문자(U+FFFD)가 생기면 원래 값이 이미 올바른 문자열이었던 것 (latin1로 읽히지 않은 이름)
  const name = utf8.includes('\uFFFD') ? raw : utf8;
  const cleaned = trimNameEnds(stripUnsafeTextChars(name.normalize('NFC')).replace(/[/\\]/g, '_'));
  const suffix = typeExtensionSuffix(cleaned, mime);
  // 자른 끝에 공백·점이 남으면(긴 이름) 꼬리말 앞에 다시 "이름 .jpg"가 생기므로 한 번 더 지운다
  const base = trimNameEnds(truncateCodePoints(cleaned, MAX_NAME_LENGTH - suffix.length));
  return (base || 'file') + suffix;
}

/**
 * Content-Disposition의 filename*=UTF-8''… 값 (RFC 5987/6266). encodeURIComponent는 ' ( ) *를 그대로 두는데
 * RFC 5987의 attr-char는 이 글자를 받지 않아, 엄격한 다운로드 관리자·프록시가 아포스트로피가 든 이름을 잘못 읽었다
 */
export const encodeDispositionName = (name: string): string =>
  encodeURIComponent(name).replace(
    /['()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
