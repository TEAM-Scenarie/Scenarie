// 요청 DTO의 @Transform에 쓰는 "앞뒤 공백 제거" 변환.
//
// [왜 검증 전에 자르나?]
//   @Transform은 class-validator의 검증 데코레이터보다 먼저 적용된다. 저장할 때 자르면 "   "처럼 공백만 보낸 값이
//   길이 검사(@Length(1, …))를 통과한 뒤 빈 문자열로 저장된다. 검증 전에 잘라야 빈 값이 400으로 걸러진다.
//
// [왜 한 곳에 두나?]
//   여러 도메인의 schema 파일이 똑같은 함수를 각자 갖고 있으면, 한쪽만 고쳤을 때 도메인마다 공백 처리가 달라진다.
//
// 문자열이 아닌 값(null, 숫자 등)은 그대로 둔다. 타입이 틀린 값은 뒤따르는 @IsString 등이 400으로 거절한다.
// 사용: @Transform(trimString)
export const trimString = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;
