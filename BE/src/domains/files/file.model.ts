// 업로드 파일의 응답용 모양과 변환 함수.
// storage_key·checksum 같은 내부 값은 응답에 넣지 않는다. 파일 내용은 download API의 서명 URL로만 받는다.
import { File, FileKind } from '../../generated/prisma/client';
import { PersonRef, PersonRefUser, toPersonRef } from '../projects/project.model';

// 썸네일을 만드는 형식. HEIC는 서버의 이미지 라이브러리(sharp)가 읽지 못해서 원본만 저장한다
export const THUMBNAIL_MIME_TYPES = ['image/jpeg', 'image/png', 'image/webp'];

// 썸네일을 만들려고 펼치는(디코딩하는) 이미지의 최대 화소 수 (가로 × 세로).
// 압축 파일은 몇 MB여도 화면 크기를 아주 크게 적어 둘 수 있다(압축 폭탄). sharp 기본 상한(약 2.68억 화소)까지 펼치면
// 한 장에 1GB가 넘는 메모리와 긴 CPU가 들어, 동시 업로드 몇 건으로 서버가 멈출 수 있다.
// 그렇다고 파일을 거절하면 1억 화소급 중형 카메라(약 1.02억 화소)·이어 붙인 파노라마 같은 실제 납품 사진을 못 올린다.
// 그래서 크기는 머리 정보만 읽어(펼치지 않음, 기존 상한 그대로) 기록하고, 이 상한을 넘으면 썸네일만 만들지 않는다
// (화면은 썸네일이 없는 파일처럼 아이콘으로 보인다 → hasThumbnail이 false)
export const MAX_THUMBNAIL_INPUT_PIXELS = 120_000_000;

/**
 * 이 파일에 썸네일(.thumb.webp)이 있는지. 업로드(file.service.ts inspect)는 상한을 넘는 이미지의 썸네일을 건너뛰고,
 * 저장한 width·height도 같은 가로 × 세로 값이라(회전 보정 뒤에도 곱은 같다) 같은 계산으로 판단할 수 있다.
 * 형식만 보고 true라고 하면 화면·공유 페이지가 없는 썸네일을 요청해 404로 깨진다
 */
export const hasThumbnail = (f: {
  mimeType: string;
  width: number | null;
  height: number | null;
}): boolean =>
  THUMBNAIL_MIME_TYPES.includes(f.mimeType) &&
  (f.width ?? 0) * (f.height ?? 0) <= MAX_THUMBNAIL_INPUT_PIXELS;

/** 썸네일은 원본 key 옆에 같은 이름 + .thumb.webp로 저장한다 (별도 컬럼 없이 규칙으로 찾음) */
export const thumbnailKeyOf = (storageKey: string): string => `${storageKey}.thumb.webp`;

/** 크게 보기용(긴 변 1600px WebP)도 같은 규칙으로 원본 옆에 둔다. 없으면(예전 파일·큰 이미지) 원본으로 대신 보낸다 (file.service.ts openContent) */
export const previewKeyOf = (storageKey: string): string => `${storageKey}.preview.webp`;

export interface FileView {
  id: string; // files.public_id
  kind: FileKind;
  originalName: string; // 업로드할 때의 파일 이름
  mimeType: string; // 내용으로 판별한 실제 형식 (core/common/utils/file-type.ts)
  sizeBytes: number;
  width: number | null; // 이미지일 때만 (HEIC 제외)
  height: number | null;
  hasThumbnail: boolean; // true면 download?variant=thumbnail 사용 가능
  uploadedBy: PersonRef;
  createdAt: string;
}

// 올린 사람은 이름만 쓰므로 사용자 행 전체가 아니라 PERSON_REF_SELECT로 읽은 열만 받는다 (project.model.ts PERSON_REF_SELECT 주석)
export const toFileView = (f: File & { uploadedBy: PersonRefUser }): FileView => ({
  id: f.publicId,
  kind: f.kind,
  originalName: f.originalName,
  mimeType: f.mimeType,
  // BIGINT 컬럼이라 bigint로 나오는데, JSON은 bigint를 못 담으므로 number로 바꾼다
  // (납품 파일 최대 수백 MB라도 number가 정확히 표현하는 범위(약 9PB) 안이라 안전)
  sizeBytes: Number(f.sizeBytes),
  width: f.width,
  height: f.height,
  hasThumbnail: hasThumbnail(f),
  uploadedBy: toPersonRef(f.uploadedBy),
  createdAt: f.createdAt.toISOString(),
});
