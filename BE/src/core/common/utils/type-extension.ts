// 파일 이름의 확장자를 실제 형식(내용으로 판별한 MIME, file-type.ts)과 맞춘다.
//
// [왜 필요한가]
//   업로드는 내용(매직 넘버)으로 형식을 확인하지만, 파일 이름은 보낸 쪽이 정한 값 그대로다.
//   JPEG 내용에 "견적서.html"이라는 이름을 붙여 올리면, 응답은 image/jpeg + nosniff라 브라우저 안에서는 이미지로만 보이지만
//   저장하거나 ZIP을 풀면 .html 파일이 생긴다. 그 파일을 열면 OS·브라우저는 확장자를 보고 HTML(또는 .hta·.bat 등)로 연다.
//   그래서 이름의 확장자가 실제 형식과 다르면 실제 형식의 확장자를 뒤에 붙인다: "견적서.html" → "견적서.html.jpg"
//   원래 이름을 지우지 않고 뒤에 붙이는 이유: 사용자가 붙인 이름을 알아볼 수 있게 남기면서, 마지막 확장자(실제로 쓰이는 것)만 바로잡는다.
//
// [어디서 쓰나]
//   저장할 때(domains/files/file.service.ts decodeFileName) + 내려줄 때(파일 content의 Content-Disposition, 납품 ZIP 항목 이름).
//   내려줄 때도 다시 맞추는 이유: 저장할 때 이름을 컬럼 길이(255자)에 맞춰 자르면, 형식과 맞던 확장자가 잘려 나갈 수 있다
//   (이름이 길고 확장자가 이미 맞아 붙일 꼬리말이 없던 경우). 내보내는 이름은 저장된 값과 관계없이 늘 이 규칙을 지키게 한다.

// 형식별로 그대로 두는 확장자 (소문자, 점 없이). 첫 번째가 붙일 때 쓰는 대표 확장자 (file-type.ts의 ext와 같다)
const EXTENSIONS: Record<string, readonly string[]> = {
  'image/jpeg': ['jpg', 'jpeg', 'jpe', 'jfif'],
  'image/png': ['png'],
  'image/webp': ['webp'],
  'image/heic': ['heic', 'heif'],
  'application/pdf': ['pdf'],
  'video/mp4': ['mp4', 'm4v'],
  'video/quicktime': ['mov', 'qt'],
  'application/zip': ['zip'],
};

/**
 * 이름의 확장자가 mime 형식과 맞지 않으면 붙일 꼬리말(".jpg" 등), 맞으면 빈 문자열.
 * 모르는 형식이면 빈 문자열 (바꿀 기준이 없다).
 */
export function typeExtensionSuffix(name: string, mime: string): string {
  const exts = EXTENSIONS[mime];
  if (!exts) return '';
  const dot = name.lastIndexOf('.');
  const ext = dot >= 0 ? name.slice(dot + 1).toLowerCase() : '';
  return exts.includes(ext) ? '' : `.${exts[0]}`;
}

/** 이름의 확장자를 mime 형식과 맞춘 이름. 예: ("견적서.html", "image/jpeg") → "견적서.html.jpg" */
export function withTypeExtension(name: string, mime: string): string {
  return name + typeExtensionSuffix(name, mime);
}
