// 요청 DTO(JSON 본문·쿼리스트링)의 정수 필드에 @Transform으로 쓰는 변환. 숫자는 그대로, "정수 모양의 문자열"("2")만 숫자로 바꾼다.
// 테스트: 쓰는 곳의 검증 spec (domains/drafts/draft.schema.spec.ts, domains/share-links/share-link.schema.spec.ts)
//
// [왜 @Type(() => Number)를 쓰지 않나?]
//   @Type(() => Number)는 값이 무엇이든 Number(value)로 바꾼다. Number("") = 0, Number(" ") = 0, Number(false) = 0,
//   Number(true) = 1 이라서, 빈 문자열이나 true/false가 정수 검증(@IsInt·@Min·@Max)을 그대로 통과한다.
//   예) 승인에서 imageIndex를 ""로 보내면 "버전 전체 승인"이 아니라 "첫 번째 이미지 승인"으로 남고,
//       공유 링크의 expiresInDays에 true를 보내면 400 대신 "1일짜리 링크"가 만들어진다.
//   그래서 정수 모양이 아닌 값은 바꾸지 않고 넘겨 @IsInt가 400으로 거절하게 한다.
//   null·undefined도 그대로 두어 @IsOptional이 "값 없음"으로 본다 (생략과 같은 뜻).
//   숫자를 문자열로 보내는 요청("imageCount": "2")은 계속 받는다.
//
// [어떤 문자열을 숫자로 바꾸나: 0 또는 0으로 시작하지 않는 자연수 표기만]
//   "2"·"10"·"0"만 바꾼다. " 2"·"2 "(앞뒤 공백), "02"(앞에 0), "+2", "-2", "2.0", "1e3"은 바꾸지 않아 400이 된다.
//   한 값을 여러 표기로 받으면 프론트·기록·캐시 키마다 같은 값이 다른 문자열로 남고, 공백이 섞인 값이
//   "형식이 맞는 값"처럼 통과하게 된다. 그래서 정수 표기는 하나("2")만 받는다.
//   음수 문자열("-1")도 바꾸지 않는다: 이 변환을 쓰는 필드는 모두 0 이상이라 어차피 400이고, 숫자 -1은 그대로 @Min이 거절한다.
//   JSON 숫자(2)는 문자열이 아니라 이 변환과 관계없이 그대로 쓰인다.
//
// [쿼리스트링(?page=2)에도 쓴다]
//   쿼리 값은 언제나 문자열이라 true/false는 들어오지 않지만, @Type(() => Number)는 "02"·"+2"·" 2"·"2.0"·"1e0"도 숫자로 바꿔
//   본문과 쿼리가 받는 정수 표기가 달라진다 (예: 생성 요청은 "02"를 400으로 거절하는데 비용 미리 보기는 받음).
//   그래서 쿼리의 정수 값(page·size·imageCount·브리프 버전 번호·서명 URL의 exp)도 이 변환으로 같은 규칙을 쓴다.
//
// [왜 한 곳에 두나?]
//   여러 도메인의 schema 파일이 같은 함수를 각자 갖고 있으면, 한쪽만 고쳤을 때 도메인마다 받는 값이 달라진다. (trim-string.ts와 같은 이유)
// 사용: @Transform(toIntIfNumeric)
const CANONICAL_INT = /^(0|[1-9]\d*)$/;

export const toIntIfNumeric = ({ value }: { value: unknown }) =>
  typeof value === 'string' && CANONICAL_INT.test(value) ? Number(value) : value;
