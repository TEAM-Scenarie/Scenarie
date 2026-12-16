// 작업실 아이콘 (디스코드의 서버 아이콘). workspaces.icon 열에 128×128 WebP 몇 KB로 저장한다.
//
// [왜 파일 저장소가 아니라 DB 한 칸에, 왜 data URL로 내려주나]
//   아이콘은 작업실 하나에 한 장, 몇 KB다. 화면은 작업실 목록(GET /me)을 받을 때 아이콘도 함께 그려야 하는데,
//   파일 저장소에 두면 <img>가 로그인 헤더를 보낼 수 없어 서명 URL·전송 경로·캐시가 따로 필요하다.
//   data URL이면 응답 하나로 끝나고, 웹(다른 도메인의 API)·데스크톱 앱(CSP img-src data:)에서 그대로 보인다.
// [받는 그림] jpg·png·webp만 (앞부분 바이트로 판별, file-type.ts). 5MB까지, 픽셀 수 제한으로 압축 폭탄을 막는다.
import { Logger } from '@nestjs/common';
import sharp from 'sharp';
import { AppException } from '../../core/errors';
import { detectFileType } from '../../core/common/utils/file-type';

export const ICON_SIZE = 128;
export const ICON_MAX_BYTES = 5 * 1024 * 1024;
const ICON_EXTS = ['jpg', 'png', 'webp'];
const MAX_INPUT_PIXELS = 40_000_000; // 사진 한 장(약 6000×6000)까지. 그보다 큰 그림은 풀기 전에 거절한다

/**
 * 올린 그림을 아이콘으로: 가운데를 정사각형으로 잘라 128×128 WebP. 형식·크기가 맞지 않으면 415·413.
 * 프로필 사진(users avatar)도 같은 크기·같은 규칙이라 이 함수를 같이 쓴다. what은 오류 문장에 들어갈 이름.
 * size를 주면 그 크기로 가운데를 잘라 줄인다 (프로필 카드 배경 사진은 960×320, 3:1)
 */
export async function makeIcon(
  file: Express.Multer.File | undefined,
  what = '아이콘',
  size: { w: number; h: number } = { w: ICON_SIZE, h: ICON_SIZE },
): Promise<Uint8Array<ArrayBuffer>> {
  if (!file) throw new AppException('VALIDATION_FAILED', '이미지 파일을 골라 주세요.');
  if (file.size > ICON_MAX_BYTES)
    throw new AppException('FILE_TOO_LARGE', `${what} 그림은 5MB까지 올릴 수 있어요.`);
  const type = detectFileType(file.buffer);
  if (!type || !ICON_EXTS.includes(type.ext)) {
    throw new AppException(
      'UNSUPPORTED_FILE_TYPE',
      `${what}은 JPG·PNG·WebP 그림만 올릴 수 있어요.`,
    );
  }
  try {
    // Prisma의 Bytes 열은 ArrayBuffer로 된 Uint8Array를 받는다 (Node Buffer는 공유 메모리일 수 있어 타입이 맞지 않는다)
    return new Uint8Array(
      await sharp(file.buffer, { limitInputPixels: MAX_INPUT_PIXELS })
        .rotate() // 휴대폰 사진의 회전 정보(EXIF)대로 세운다
        .resize(size.w, size.h, { fit: 'cover' })
        .webp({ quality: 82 })
        .toBuffer(),
    );
  } catch {
    throw new AppException(
      'UNSUPPORTED_FILE_TYPE',
      '이미지를 읽을 수 없어요. 다른 파일로 올려 주세요.',
    );
  }
}

/**
 * 저장된 아이콘을 <img src>에 바로 쓰는 data URL로 (없으면 null)
 *
 * [사진 칸 빠짐 검사] users.avatar·banner, workspaces.icon은 PrismaService에서 기본으로 읽지 않는다 (omit, #15).
 *   사진을 내보내는 쿼리가 select: { avatar: true } / omit: { avatar: false }를 빠뜨리면 그 칸은 undefined로 온다.
 *   그대로 두면 오류 없이 사진만 사라져(첫 글자 동그라미) 화면을 보기 전까지 아무도 모른다. 사진이 없는 사람은 null이므로
 *   undefined는 "읽지 않았다"는 뜻이다 → 개발·테스트에서는 바로 던져 e2e가 잡게 하고, 운영에서는 화면을 깨지 않게
 *   한 번만 경고 로그를 남기고 null로 넘어간다 (photo-omit.e2e-spec.ts가 사진을 보여 주는 주요 API를 확인한다)
 */
export const iconDataUrl = (icon: Uint8Array | null | undefined): string | null => {
  if (icon === undefined) photoNotRead();
  return icon && icon.length
    ? `data:image/webp;base64,${Buffer.from(icon).toString('base64')}`
    : null;
};

let photoWarned = false;
function photoNotRead(): void {
  const msg =
    '사진 칸(avatar·banner·icon)을 읽지 않은 행을 사진 URL로 바꾸려 했어요. 쿼리에 select: { avatar: true } 또는 omit: { avatar: false }를 넣어 주세요 (prisma.service.ts omit 참고)';
  if (process.env.NODE_ENV !== 'production') throw new Error(msg);
  if (photoWarned) return;
  photoWarned = true;
  new Logger('PhotoOmit').warn(`${msg}\n${new Error().stack ?? ''}`);
}
