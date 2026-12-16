// 파일 API의 요청 형식과 검증 규칙. (기능 명세 D-1 ~ D-3)
// 검증 방식과 데코레이터 읽는 법은 domains/auth/auth.schema.ts 상단 주석 참고.
import { Transform } from 'class-transformer';
import { toIntIfNumeric } from '../../core/common/utils/int-string';
import { IsIn, IsInt, IsOptional, IsString, Length } from 'class-validator';

/**
 * POST /projects/:pid/files 의 multipart 텍스트 필드
 * (파일 자체는 "file" 필드로 오고, 컨트롤러의 @UploadedFile()로 따로 받는다)
 */
// 사용자가 직접 올릴 수 있는 종류. DRAFT_IMAGE는 AI 시안 생성만, DELIVERABLE은 납품 API만 만든다
export const UPLOADABLE_KINDS = ['PRODUCT_PHOTO', 'REFERENCE', 'ETC'] as const;

export class UploadFileDto {
  /** PRODUCT_PHOTO(제품 사진) | REFERENCE(레퍼런스) | ETC(기타) */
  @IsIn(UPLOADABLE_KINDS, {
    message: '자료 종류는 제품 사진, 참고 사진, 문서 중에서 선택해 주세요.',
  })
  kind: (typeof UPLOADABLE_KINDS)[number];
}

/** PATCH /files/:fid  자료 종류 바꾸기 (예: 참고 사진 → 제품 사진). { "kind": "PRODUCT_PHOTO" } */
export class UpdateFileDto extends UploadFileDto {}

/**
 * GET /projects/:pid/files?kind=
 * 일반 업로드 종류만 고를 수 있다. 시안 이미지·납품 파일은 공개 범위 규칙이 있는 시안·납품 API로만 조회한다
 */
export class ListFilesQuery {
  @IsOptional()
  @IsIn(UPLOADABLE_KINDS, {
    message: '자료 종류는 제품 사진, 참고 사진, 문서 중에서 선택해 주세요.',
  })
  kind?: (typeof UPLOADABLE_KINDS)[number];
}

// original = 원본, thumbnail = 400px 미리보기, preview = 긴 변 1600px 크게 보기용 (thumbnail·preview는 jpg·png·webp만 있음)
// preview를 둔 이유: 크게 보기 창이 원본(수 MB)을 받으면 집 서버의 올림 대역폭에서 몇 초씩 걸렸다. 원본은 '원본 열기'·내려받기에만
export const FILE_VARIANTS = ['original', 'thumbnail', 'preview'] as const;
export type FileVariant = (typeof FILE_VARIANTS)[number];

/** GET /files/:fid/download?variant= */
export class DownloadQuery {
  @IsOptional()
  @IsIn(FILE_VARIANTS)
  variant: FileVariant = 'original';
}

/** GET /files/:fid/content?variant=&exp=&sig=  (서명 URL. download API가 만들어 준다) */
export class ContentQuery {
  @IsIn(FILE_VARIANTS)
  variant: FileVariant;

  /** 만료 시각 (유닉스 초) */
  @Transform(toIntIfNumeric) // 쿼리 값은 문자열이라 정수 표기("2")만 숫자로 바꾼 뒤 검증한다 (int-string.ts)
  @IsInt()
  exp: number;

  /** 서명 */
  @IsString()
  @Length(1, 100)
  sig: string;
}
