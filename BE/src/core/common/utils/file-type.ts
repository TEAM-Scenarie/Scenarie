// 업로드된 파일의 "실제" 형식을 파일 앞부분 바이트(매직 넘버)로 판별한다.
//
// [왜 확장자나 Content-Type을 믿지 않나?]
//   둘 다 브라우저(또는 공격자)가 마음대로 정해서 보내는 값이다.
//   evil.html을 photo.jpg로 이름만 바꿔 올리면 확장자·Content-Type 검사는 통과해 버린다.
//   파일 내용의 시작 부분은 형식마다 정해진 값이 있어서 속이기 어렵다.
//     JPEG  FF D8 FF
//     PNG   89 50 4E 47 0D 0A 1A 0A
//     WEBP  "RIFF" ???? "WEBP"
//     PDF   "%PDF-"
//     HEIC  ???? "ftyp" + 브랜드(heic, heix, mif1 ...)   (아이폰 사진)
//     MP4   ???? "ftyp" + 브랜드(isom, mp42, avc1 ...)   (3차: 납품 영상)
//     MOV   ???? "ftyp" + "qt  "                          (3차: 납품 영상)
//     ZIP   "PK" 03 04                                      (3차: 납품 원본 묶음)
//
// [어떤 형식을 받을지는 업로드 종류마다 다르다]
//   일반 업로드(제품 사진·레퍼런스): UPLOAD_EXTS (기능 명세 D)
//   납품 파일                     : DELIVERY_EXTS (영상·zip 추가)
//   이 함수는 "무슨 형식인지"만 알려주고, 받을지 말지는 호출하는 쪽이 위 목록으로 정한다.

export interface DetectedType {
  mime: string;
  ext: string;
}

/** 일반 파일 업로드에서 받는 형식 */
export const UPLOAD_EXTS = ['jpg', 'png', 'webp', 'heic', 'pdf'] as const;
/**
 * 제품 사진·참고 사진(PRODUCT_PHOTO·REFERENCE)으로 받는 형식: 사진만. PDF는 문서(ETC)로만 올린다.
 * 사진 칸에 PDF가 섞이면 화면의 사진 모음에 그림 없는 칸이 생기고, 시안을 만들 때 참고 사진으로 넘길 수도 없다
 */
export const PHOTO_EXTS = ['jpg', 'png', 'webp', 'heic'] as const;
/** 납품 파일에서 받는 형식 */
export const DELIVERY_EXTS = [...UPLOAD_EXTS, 'mp4', 'mov', 'zip'] as const;
/**
 * AI가 만든 시안 이미지로 받는 형식. 화면에 바로 보여 주고 썸네일을 만들 수 있는 이미지 형식만.
 * (일반 업로드 목록의 pdf·heic는 시안 이미지가 아니고, 썸네일·크기도 만들 수 없다)
 */
export const DRAFT_IMAGE_EXTS = ['jpg', 'png', 'webp'] as const;

const HEIC_BRANDS = ['heic', 'heix', 'heim', 'heis', 'hevc', 'hevx', 'mif1', 'msf1'];
// MP4 계열 브랜드. 카메라·편집 프로그램마다 다른 값을 쓴다 (iPhone은 주로 qt 또는 isom)
const MP4_BRANDS = ['isom', 'iso2', 'iso4', 'iso5', 'iso6', 'mp41', 'mp42', 'avc1', 'M4V ', 'dash'];

const startsWith = (buf: Buffer, bytes: number[], offset = 0) =>
  buf.length >= offset + bytes.length && bytes.every((b, i) => buf[offset + i] === b);

const ascii = (buf: Buffer, start: number, end: number) =>
  buf.length >= end ? buf.toString('latin1', start, end) : '';

/** 판별에 필요한 앞부분 길이. 디스크에 받은 큰 파일은 이만큼만 읽어서 넘긴다 */
export const FILE_TYPE_HEAD_BYTES = 64;

/** 아는 형식이면 { mime, ext }, 아니면 null */
export function detectFileType(buf: Buffer): DetectedType | null {
  if (startsWith(buf, [0xff, 0xd8, 0xff])) return { mime: 'image/jpeg', ext: 'jpg' };
  if (startsWith(buf, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    return { mime: 'image/png', ext: 'png' };
  }
  if (ascii(buf, 0, 4) === 'RIFF' && ascii(buf, 8, 12) === 'WEBP') {
    return { mime: 'image/webp', ext: 'webp' };
  }
  if (ascii(buf, 0, 5) === '%PDF-') return { mime: 'application/pdf', ext: 'pdf' };
  if (ascii(buf, 4, 8) === 'ftyp') {
    // HEIC·MP4·MOV는 모두 같은 상자 구조(ISO BMFF)라서 "ftyp" 뒤의 브랜드로 구분한다
    const brand = ascii(buf, 8, 12);
    if (HEIC_BRANDS.includes(brand)) return { mime: 'image/heic', ext: 'heic' };
    if (brand === 'qt  ') return { mime: 'video/quicktime', ext: 'mov' };
    if (MP4_BRANDS.includes(brand)) return { mime: 'video/mp4', ext: 'mp4' };
  }
  if (startsWith(buf, [0x50, 0x4b, 0x03, 0x04])) {
    return { mime: 'application/zip', ext: 'zip' };
  }
  return null;
}
