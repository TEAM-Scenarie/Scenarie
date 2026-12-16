// 브리프 API의 요청 형식과 검증 규칙. (기능 명세 C-5)
// 검증 방식과 데코레이터 읽는 법은 domains/auth/auth.schema.ts 상단 주석 참고.
//
// 브리프 = 광고주가 원하는 촬영 방향을 정리한 문서. 2차에서 AI 시안 생성의 입력이 된다.
// 그래서 분위기·색감·조명·구도는 자유 문장이 아니라 "키워드 배열"로 받는다. (AI 프롬프트로 바꾸기 쉽게)
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import { toIntIfNumeric } from '../../core/common/utils/int-string';
import {
  ArrayMaxSize,
  IsArray,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsObject,
  IsOptional,
  IsString,
  Length,
  Max,
  Min,
  ValidateBy,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { MaxCodePoints } from '../../core/common/utils/max-code-points';
import { MaxVisibleChars } from '../../core/common/utils/visible-length';
import { MultiLineText, SingleLineText } from '../../core/common/utils/text-rules';

/**
 * 글자 값 공통 정리: 유니코드 정규화(NFC) 후 앞뒤 공백 제거.
 *
 * [왜 NFC로 맞추나?]
 *   같은 글자도 두 가지로 적을 수 있다. "캔들"을 완성형(NFC, 글자당 코드 포인트 1개)으로 보내는 기기가 있고,
 *   macOS 파일 이름·일부 입력기처럼 자모를 나눈 형태(NFD, "ㅋ+ㅐ+ㄴ…")로 보내는 기기가 있다. 화면에는 똑같이 보이지만
 *   문자열 비교로는 다른 값이라, 그대로 두면 키워드 중복 제거가 같은 키워드를 둘 다 남기고, 버전 비교(brief-diff.ts)에서
 *   글자가 바뀌지 않았는데 바뀐 것으로 나온다. 코드 포인트 수도 달라 길이 검사 결과가 기기마다 달라진다.
 *   그래서 검증·중복 제거보다 먼저(@Transform은 검증 전에 실행된다) 한 형태(NFC)로 맞춘다.
 *   NFKC(호환 정규화)는 쓰지 않는다: "①"→"1", "ﬁ"→"fi"처럼 사용자가 고른 글자 모양까지 바꾸기 때문이다.
 */
const normalizeText = (value: string): string => value.normalize('NFC').trim();

const trim = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? normalizeText(value) : value;

// "키를 아예 안 보낸 경우"만 검사를 건너뛴다. null은 검사해서 400으로 거절한다.
// @IsOptional()은 null도 "없음"으로 보고 통과시키는데, 그러면 class-transformer가 필드 기본값('' 또는 [])을
// null로 덮어쓴 채 서비스까지 넘어간다. 이 필드들은 DB에서 필수(NOT NULL 문자열·JSON)라 저장 단계에서 실패하고,
// 클라이언트 입력 오류가 400이 아니라 서버 오류(500)로 보이게 된다. (같은 방식: domains/users/user.schema.ts UpdateMeDto)
// 비우고 싶으면 null 대신 빈 값(""·[])을 보내거나 키를 빼면 된다. null로 지울 수 있는 것은 memo뿐이다.
const isPresent = (_: object, value: unknown) => value !== undefined;

// baseVersion은 생략(undefined)과 null(브리프가 없을 때 편집을 시작함)을 모두 받고, 그 밖의 값만 정수 검사를 한다
const isBaseVersionGiven = (_: object, value: unknown) => value !== undefined && value !== null;

/**
 * 키워드 중복을 가릴 때만 쓰는 비교 키: NFKC(호환 정규화) + 대소문자 접기.
 *   "Beige"·"beige"·"ＢＥＩＧＥ"(전각)는 화면에서 같은 키워드로 읽히고 AI 프롬프트에도 같은 뜻으로 들어가므로 하나로 본다.
 *   저장하는 값에는 쓰지 않는다: 위 normalizeText 주석처럼 NFKC는 사용자가 고른 글자 모양("①", "ﬁ")까지 바꾸고,
 *   대소문자도 사용자가 고른 표기("iPhone")라서, 남기는 것은 처음 나온 키워드의 표기 그대로다.
 *   대소문자 접기는 toUpperCase → toLowerCase로 한다 ("ß"처럼 대문자가 두 글자인 문자도 "ss"와 같게 본다).
 */
const keywordKey = (value: string): string => value.normalize('NFKC').toUpperCase().toLowerCase();

// 키워드 배열 공통 규칙: NFC 정규화·앞뒤 공백 제거(normalizeText), 빈 값·중복 제거.
// 정규화를 중복 제거보다 먼저 해야 "캔들"(NFC)과 자모로 나뉜 "캔들"(NFD)이 같은 키워드 하나로 합쳐진다.
// 중복은 keywordKey(NFKC + 대소문자 무시)로 가리고, 같은 키의 첫 키워드를 그 표기 그대로 남긴다
const keywords = ({ value }: { value: unknown }): unknown => {
  if (!Array.isArray(value)) return value; // 배열이 아니면 그대로 두고 @IsArray()가 거부하게 한다
  const trimmed = (value as unknown[]).map((v) => (typeof v === 'string' ? normalizeText(v) : v));
  const seen = new Set<unknown>();
  return trimmed.filter((v) => {
    if (v === '') return false;
    // 글자가 아닌 값은 비교 키를 만들지 않고 그대로 둔다 (@IsString({ each: true })가 400으로 거부한다)
    const key = typeof v === 'string' ? keywordKey(v) : v;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
};

// 브리프 버전 번호의 최댓값 (briefs.version은 INT 컬럼). 이보다 큰 값은 DB까지 가지 않는다 (쿼리는 400, 경로는 404)
export const MAX_BRIEF_VERSION = 2_147_483_647;

export const DELIVERABLE_TYPES = ['PHOTO', 'VIDEO', 'ETC'] as const;

/**
 * 영상 길이(seconds)는 type이 VIDEO인 항목에만 받는다. 값이 없으면(생략·null) 이 검사까지 오지 않는다 (@IsOptional).
 *
 * [왜 거절하나?]
 *   사진(PHOTO)·기타(ETC)에 길이를 적어 보내면 그대로 저장되어, 브리프 화면·버전 비교·AI 프롬프트를 읽는 쪽마다
 *   "사진 10장, 15초"를 어떻게 해석할지 달라진다. 뜻이 없는 값을 받아 두기보다 입력 단계에서 400으로 알려 바로잡게 한다.
 */
function OnlyForVideo(): PropertyDecorator {
  return ValidateBy({
    name: 'onlyForVideo',
    validator: {
      // 같은 항목 객체의 type을 본다. class-validator가 검사 중인 객체를 args.object로 넘겨준다
      validate: (_value: unknown, args) => (args?.object as { type?: unknown }).type === 'VIDEO',
      defaultMessage: () => 'seconds는 type이 VIDEO인 항목에만 보낼 수 있어요.',
    },
  });
}

/** 납품물 한 종류. 예: { "type": "VIDEO", "seconds": 15, "count": 1 } */
export class DeliverableDto {
  /** PHOTO | VIDEO | ETC */
  @IsIn(DELIVERABLE_TYPES)
  type: (typeof DELIVERABLE_TYPES)[number];

  /** 수량 */
  @IsInt()
  @Min(1)
  @Max(1000)
  count: number;

  /** 영상 길이(초). type이 VIDEO일 때만 보낼 수 있다 (다른 type에 보내면 400). 생략·null이면 길이 없음 */
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(3600)
  @OnlyForVideo()
  seconds?: number | null;

  /**
   * 규격 등 메모. 예: "1:1 정사각형, 4K" (보이는 글자 200자까지)
   * 앞뒤 공백을 잘라 빈 값이 되면 메모 없음으로 저장한다 (brief.service.ts toStoredDeliverable)
   */
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxVisibleChars(200) // 보이는 글자(그래핌) 기준. 코드 포인트 상한도 함께 본다 (visible-length.ts)
  @MultiLineText() // 줄바꿈·탭 외의 제어 문자, 글자 방향 제어 문자, 보이는 글자가 없는 값 거부 (text-rules.ts)
  note?: string | null;
}

/**
 * PUT /projects/:pid/brief
 * 저장할 때마다 새 버전이 만들어진다. 일부만 바꾸더라도 브리프 전체를 보낸다. (PATCH가 아니라 PUT인 이유)
 * 필수는 productName 하나다. 나머지는 생략하면 빈 값("", [], null)으로 저장된다.
 *
 * [Swagger의 필수 표시]
 *   Swagger 플러그인은 TypeScript의 "?" 표시만 보고 필수 여부를 정한다. 생략할 수 있는 필드 중 기본값('' 또는 [])을 갖는
 *   필드는 "?"가 없어서(서비스가 늘 값이 있는 것으로 다룰 수 있게) 플러그인이 필수로 표시한다.
 *   그래서 그 필드에는 @ApiPropertyOptional로 "필수 아님"을 직접 적는다. type도 함께 적는 이유: 직접 적은 값이
 *   플러그인 값보다 우선하는데, type을 비워 두면 배열 필드가 "배열"로만 남고 요소 타입(string)이 문서에서 빠진다.
 *   (설명·기본값은 플러그인이 주석과 초기값으로 채운다)
 */
export class SaveBriefDto {
  /** 제품명. 예: "핸드메이드 캔들" */
  @Transform(trim)
  @IsString()
  @Length(1, 200)
  @MaxCodePoints(200) // DB 컬럼과 같은 기준(코드 포인트)으로 센 상한
  @SingleLineText() // 줄바꿈·제어 문자·글자 방향 제어 문자, 보이는 글자가 없는 값 거부 (text-rules.ts)
  productName: string;

  /** 제품 특징. 예: "소이왁스, 우드윅" */
  @ApiPropertyOptional({ type: String }) // 생략할 수 있음 (클래스 주석 [Swagger의 필수 표시])
  @ValidateIf(isPresent)
  @Transform(trim)
  @IsString()
  @MaxVisibleChars(5000) // 보이는 글자(그래핌) 기준. 코드 포인트 상한도 함께 본다 (visible-length.ts)
  @MultiLineText() // 줄바꿈·탭 외의 제어 문자, 글자 방향 제어 문자, 보이는 글자가 없는 값 거부 (text-rules.ts)
  productFeatures: string = '';

  /** 홍보 목적·채널. 예: "스마트스토어 상세페이지·인스타 릴스" */
  @ApiPropertyOptional({ type: String }) // 생략할 수 있음 (클래스 주석 [Swagger의 필수 표시])
  @ValidateIf(isPresent)
  @Transform(trim)
  @IsString()
  @MaxVisibleChars(5000) // 보이는 글자(그래핌) 기준. 코드 포인트 상한도 함께 본다 (visible-length.ts)
  @MultiLineText() // 줄바꿈·탭 외의 제어 문자, 글자 방향 제어 문자, 보이는 글자가 없는 값 거부 (text-rules.ts)
  purpose: string = '';

  /** 분위기 키워드. 예: ["따뜻한", "미니멀"] (최대 20개, 각 30자) */
  @ApiPropertyOptional({ type: [String] }) // 생략할 수 있음 (클래스 주석 [Swagger의 필수 표시])
  @ValidateIf(isPresent)
  @Transform(keywords)
  @IsArray()
  @ArrayMaxSize(20)
  @IsString({ each: true })
  @IsNotEmpty({ each: true })
  @MaxVisibleChars(30, { each: true }) // 보이는 글자(그래핌) 기준 30자 (visible-length.ts)
  @SingleLineText({ each: true }) // 각 키워드: 줄바꿈·제어 문자·글자 방향 제어 문자, 보이는 글자가 없는 값 거부 (text-rules.ts)
  mood: string[] = [];

  /** 색감 키워드. 예: ["베이지", "우드톤"] */
  @ApiPropertyOptional({ type: [String] }) // 생략할 수 있음 (클래스 주석 [Swagger의 필수 표시])
  @ValidateIf(isPresent)
  @Transform(keywords)
  @IsArray()
  @ArrayMaxSize(20)
  @IsString({ each: true })
  @IsNotEmpty({ each: true })
  @MaxVisibleChars(30, { each: true }) // 보이는 글자(그래핌) 기준 30자 (visible-length.ts)
  @SingleLineText({ each: true }) // 각 키워드: 줄바꿈·제어 문자·글자 방향 제어 문자, 보이는 글자가 없는 값 거부 (text-rules.ts)
  color: string[] = [];

  /** 조명 키워드. 예: ["자연광", "역광"] */
  @ApiPropertyOptional({ type: [String] }) // 생략할 수 있음 (클래스 주석 [Swagger의 필수 표시])
  @ValidateIf(isPresent)
  @Transform(keywords)
  @IsArray()
  @ArrayMaxSize(20)
  @IsString({ each: true })
  @IsNotEmpty({ each: true })
  @MaxVisibleChars(30, { each: true }) // 보이는 글자(그래핌) 기준 30자 (visible-length.ts)
  @SingleLineText({ each: true }) // 각 키워드: 줄바꿈·제어 문자·글자 방향 제어 문자, 보이는 글자가 없는 값 거부 (text-rules.ts)
  lighting: string[] = [];

  /** 구도 키워드. 예: ["탑뷰", "클로즈업"] */
  @ApiPropertyOptional({ type: [String] }) // 생략할 수 있음 (클래스 주석 [Swagger의 필수 표시])
  @ValidateIf(isPresent)
  @Transform(keywords)
  @IsArray()
  @ArrayMaxSize(20)
  @IsString({ each: true })
  @IsNotEmpty({ each: true })
  @MaxVisibleChars(30, { each: true }) // 보이는 글자(그래핌) 기준 30자 (visible-length.ts)
  @SingleLineText({ each: true }) // 각 키워드: 줄바꿈·제어 문자·글자 방향 제어 문자, 보이는 글자가 없는 값 거부 (text-rules.ts)
  composition: string[] = [];

  /** 납품 형식·수량 (최대 20종류) */
  @ValidateIf(isPresent)
  @IsArray()
  @ArrayMaxSize(20)
  // 각 항목은 "배열이 아닌 객체"여야 한다. @ValidateNested만으로는 부족하다:
  // ValidateNested는 항목이 배열이면 그 배열의 원소를 하나씩 검사하는데, 빈 배열([[]])은 검사할 원소가 없어
  // 오류 없이 통과하고, [[{...}]]처럼 한 겹 더 감싼 입력도 안쪽 객체만 검사하고 통과한다.
  // 그렇게 통과한 항목은 type·count 없는 납품 항목({})으로 저장되어 응답 계약(type·count 필수)이 깨진다.
  // null·숫자·글자 항목은 ValidateNested도 거절하지만, 여기서 "각 항목은 객체" 규칙으로 함께 400을 낸다.
  @IsObject({ each: true })
  // 배열 안의 객체도 DeliverableDto 규칙으로 검사하려면 두 데코레이터가 모두 필요하다
  @ValidateNested({ each: true })
  @Type(() => DeliverableDto)
  // Swagger 문서용 타입은 직접 적는다.
  // 플러그인은 같은 파일의 클래스를 가리키는 타입을 파일 경로 require로 만드는데, 프로젝트 경로에
  // 한글 같은 비ASCII 문자가 있으면(예: E:/02.코딩/...) 상대 경로로 바꾸지 못하고 src의 절대 경로를 남긴다.
  // 그러면 그 PC의 개발 서버에서 /api/docs가 MODULE_NOT_FOUND로 열리지 않는다.
  // 여기 적은 type이 플러그인이 만든 값보다 우선해서, 그 require는 호출되지 않는다 (설명은 플러그인 값 그대로)
  // 이 필드도 생략할 수 있어 required: false를 함께 적는다 (클래스 주석 [Swagger의 필수 표시])
  @ApiProperty({ type: () => DeliverableDto, isArray: true, required: false })
  deliverables: DeliverableDto[] = [];

  /** 메모. 예: "로고가 잘 보이게" */
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxVisibleChars(5000) // 보이는 글자(그래핌) 기준. 코드 포인트 상한도 함께 본다 (visible-length.ts)
  @MultiLineText() // 줄바꿈·탭 외의 제어 문자, 글자 방향 제어 문자, 보이는 글자가 없는 값 거부 (text-rules.ts)
  memo?: string | null;

  /**
   * 편집을 시작할 때 불러온 브리프 버전 (동시 편집 확인용, 선택이지만 프론트는 항상 보내야 한다).
   * 저장하는 순간의 최신 버전이 이 값과 다르면(그 사이 다른 사람이 저장함) 409 BRIEF_NOT_LATEST (details: [{ latestVersion }]).
   * 브리프가 아직 없을 때 편집을 시작했으면 null. 생략하면 확인하지 않는다 (예전 동작, 나중 저장이 앞 저장을 덮어씀).
   * 내용과 함께 저장하지는 않는다 (brief.service.ts save)
   */
  @ValidateIf(isBaseVersionGiven)
  @Transform(toIntIfNumeric) // 정수 표기("3")만 숫자로 바꾼 뒤 검증한다 (int-string.ts)
  @IsInt()
  @Min(1)
  @Max(MAX_BRIEF_VERSION)
  baseVersion?: number | null;
}

/**
 * POST /projects/:pid/brief/versions/:v/restore  복원. 본문은 생략할 수 있다
 * baseVersion의 뜻은 저장(SaveBriefDto)과 같다: 복원 화면을 열 때 본 최신 버전. 다르면 409 BRIEF_NOT_LATEST
 */
export class RestoreBriefDto {
  /** 복원을 고를 때 본 최신 브리프 버전 (선택, 프론트는 항상 보내야 한다) */
  @ValidateIf(isBaseVersionGiven)
  @Transform(toIntIfNumeric)
  @IsInt()
  @Min(1)
  @Max(MAX_BRIEF_VERSION)
  baseVersion?: number | null;
}

/**
 * GET /projects/:pid/brief/diff?from=2&to=3
 * from → to 방향으로 무엇이 바뀌었는지 본다. from이 더 나중 버전이어도 된다 (그 방향 그대로 비교)
 */
export class BriefDiffQuery {
  @Transform(toIntIfNumeric) // 쿼리 값은 문자열이라 정수 표기("2")만 숫자로 바꾼 뒤 검증한다 (int-string.ts)
  @IsInt()
  @Min(1)
  @Max(MAX_BRIEF_VERSION)
  from: number;

  @Transform(toIntIfNumeric) // 쿼리 값은 문자열이라 정수 표기("2")만 숫자로 바꾼 뒤 검증한다 (int-string.ts)
  @IsInt()
  @Min(1)
  @Max(MAX_BRIEF_VERSION)
  to: number;
}
