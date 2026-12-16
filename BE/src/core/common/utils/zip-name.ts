// ZIP 안에 넣을 파일 이름 정리. (납품 회차 ZIP, domains/deliveries/delivery-archive.service.ts)
//
// [왜 정리하나?]
//   파일 이름은 업로드한 사람이 정한 값(files.original_name)이라 무엇이든 들어 있을 수 있다.
//   ZIP의 항목 이름은 받는 쪽에서 그대로 "풀 경로"가 되므로, 정리하지 않으면
//     - "../../a.jpg", "/etc/a", "C:\a" 처럼 압축을 푸는 폴더 밖을 가리키는 이름
//     - 제어 문자·Windows에서 못 쓰는 문자(<>:"|?*)·끝의 점/공백 때문에 풀다가 실패하는 이름
//     - 오른쪽→왼쪽 표시 문자(U+202E)로 "gpj.exe"를 "exe.jpg"처럼 보이게 하는 이름
//     - 같은 이름(대소문자만 다른 이름 포함) 때문에 앞 파일을 덮어쓰는 경우
//   가 생긴다. 그래서 폴더 없이 "파일 이름 하나"로만 만들고, 겹치면 "이름 (2).jpg"처럼 번호를 붙인다.
//
// [길이]  대부분의 파일 시스템은 이름 하나를 255바이트까지 받는다. 한글은 UTF-8로 3바이트라서
//   여유를 두고 MAX_NAME_BYTES(200바이트)로 자른다. 확장자는 남기고 앞부분을 자른다.
//
// DB·네트워크를 쓰지 않는 순수 함수라 단위 테스트(zip-name.spec.ts)로 확인한다.

const MAX_NAME_BYTES = 200;
// 이 길이를 넘는 "확장자"는 확장자로 보지 않는다 (예: "보고서.최종본입니다정말로마지막" 은 이름 전체)
const MAX_EXT_CHARS = 10;
const FALLBACK = 'file';

// 제어 문자(C0·DEL·C1)와 글자 방향을 바꾸는 서식 문자(LRE·RLE·PDF·LRO·RLO, LRI·RLI·FSI·PDI, LRM·RLM·ALM)
// eslint-disable-next-line no-control-regex
const INVISIBLE = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u061c\u202a-\u202e\u2066-\u2069]/g;
// 경로 구분자(/ \)와 Windows에서 파일 이름에 쓸 수 없는 문자
const RESERVED_CHARS = /[/\\<>:"|?*]/g;
// Windows 장치 이름. 확장자가 있어도("CON.txt") 만들 수 없다.
// Windows는 "첫 번째 점 앞부분"(끝 공백 제외)이 장치 이름이면 확장자가 몇 개든 예약 이름으로 본다
// ("NUL.tar.gz"도 NUL과 같다). 그래서 마지막 점이 아니라 첫 점 앞부분으로 검사한다 (isDeviceName)
// 번호에는 0~9와 위 첨자 ¹·²·³(U+00B9·U+00B2·U+00B3)이 있다: Windows는 "COM¹"·"LPT²"도 COM1·LPT2처럼 장치 이름으로 본다.
// (위 첨자는 NFC 정규화로 바뀌지 않아 그대로 남으므로 따로 적는다. COM0·LPT0도 Windows 문서의 예약 이름 목록에 있다)
const DEVICE_NAMES = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])$/i;
// 이름 없이 확장자만 있는 이름. 예: ".png", "   .png", "..png" (앞뒤 점·공백 사이에 점 없는 한 덩어리)
const EXTENSION_ONLY = /^[.\s]*\.([^.\s]+)[.\s]*$/;

const utf8Bytes = (s: string): number => Buffer.byteLength(s, 'utf8');

/** 글자(코드 포인트) 단위로 자르면서 UTF-8 바이트 수를 maxBytes 이하로 맞춘다 (한글·이모지가 반으로 잘리지 않게) */
function truncateBytes(s: string, maxBytes: number): string {
  let out = '';
  let bytes = 0;
  for (const ch of s) {
    const b = utf8Bytes(ch);
    if (bytes + b > maxBytes) break;
    out += ch;
    bytes += b;
  }
  return out;
}

/** "이름.확장자" → ['이름', '.확장자']. 확장자가 없거나 너무 길면 ['이름 전체', ''] */
function splitExt(name: string): [string, string] {
  const dot = name.lastIndexOf('.');
  if (dot <= 0 || name.length - dot - 1 > MAX_EXT_CHARS) return [name, ''];
  return [name.slice(0, dot), name.slice(dot)];
}

/** 이름 + 꼬리말(" (2)" 등) + 확장자가 길이 제한을 넘지 않게 이름 부분만 자른다 */
function compose(base: string, suffix: string, ext: string): string {
  const room = MAX_NAME_BYTES - utf8Bytes(suffix) - utf8Bytes(ext);
  const cut = truncateBytes(base, Math.max(room, 1)).replace(/[.\s]+$/, '');
  return `${cut || FALLBACK}${suffix}${ext}`;
}

/**
 * 파일 이름 하나를 ZIP 항목 이름으로 쓸 수 있게 정리한다. 결과에는 경로 구분자가 없다 (항상 최상위 파일).
 *   "../../보정본.jpg" → "보정본.jpg" 가 아니라 ".._.._보정본.jpg" → 앞의 점 제거 → "_.._보정본.jpg"
 *   (경로처럼 보이던 부분을 지우지 않고 문자로 남겨서, 어떤 파일이었는지는 알아볼 수 있게 한다)
 */
export function sanitizeZipName(raw: string): string {
  let name = raw.normalize('NFC'); // macOS에서 올린 한글(NFD, 자모 분리)을 Windows에서도 같은 글자로 보이게
  name = name.replace(INVISIBLE, '').replace(RESERVED_CHARS, '_');
  // 이름 없이 확장자만 있으면(".png") 앞에 기본 이름을 붙여 확장자를 지킨다 → "file.png".
  // 아래에서 앞의 점을 그냥 지우면 "png"가 되어 확장자가 사라지고, 받은 사람의 컴퓨터가 어떤 프로그램으로 열지 모르게 된다.
  // 확장자로 보기에 너무 긴 것(MAX_EXT_CHARS 초과)은 splitExt와 같은 기준으로 이름으로 보고 아래 규칙을 따른다
  const extOnly = EXTENSION_ONLY.exec(name);
  if (extOnly && extOnly[1].length <= MAX_EXT_CHARS) name = `${FALLBACK}.${extOnly[1]}`;
  // 앞의 점·공백(숨김 파일, ".", ".."), 끝의 점·공백(Windows가 지워 버려 이름이 겹친다)을 없앤다
  name = name.replace(/^[.\s]+/, '').replace(/[.\s]+$/, '');
  if (!name) return FALLBACK;
  // 장치 이름이면 앞에 "_"를 붙인다. 확장자를 나누기 전에 붙여서, 확장자가 여러 개("con.tar.gz")여도 그대로 남긴다
  if (isDeviceName(name)) name = `_${name}`;
  const [base, ext] = splitExt(name);
  return compose(base, '', ext);
}

/** Windows가 장치 이름으로 보는 이름인지: 첫 점 앞부분(끝 공백 제외)이 CON·NUL·COM1·COM¹ 등. 예: "nul.tar.gz", "CON .txt" */
function isDeviceName(name: string): boolean {
  return DEVICE_NAMES.test(name.split('.')[0].trimEnd());
}

/**
 * 여러 파일 이름을 정리하고, 겹치는 이름(대소문자 무시)에는 " (2)", " (3)" ... 을 붙인다. 순서는 그대로다.
 * 원래 "a (2).jpg"라는 파일이 따로 있으면 그 이름은 그 파일에 남겨 두고, 겹친 "a.jpg"는 " (3)"을 받는다.
 */
export function uniqueZipNames(rawNames: readonly string[]): string[] {
  const names = rawNames.map(sanitizeZipName);
  const key = (n: string) => n.toLowerCase();
  // 원래 이름들. 번호를 붙인 이름이 뒤에 나올 원래 이름을 빼앗지 않게 미리 잡아 둔다
  const originals = new Set(names.map(key));
  const used = new Set<string>();
  return names.map((name) => {
    if (!used.has(key(name))) {
      used.add(key(name));
      return name;
    }
    const [base, ext] = splitExt(name);
    for (let n = 2; ; n++) {
      const candidate = compose(base, ` (${n})`, ext);
      if (!used.has(key(candidate)) && !originals.has(key(candidate))) {
        used.add(key(candidate));
        return candidate;
      }
    }
  });
}
