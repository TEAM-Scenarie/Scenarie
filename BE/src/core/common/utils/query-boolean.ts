// 쿼리스트링 불리언(?archived=true 같은 값)을 boolean으로 바꾸는 @Transform 함수.
//
// [왜 "true/false가 아니면 그대로 둔다"인가?]
//   쿼리스트링 값은 항상 문자열이라("true"), 검증 전에 boolean으로 바꿔야 @IsBoolean을 통과한다.
//   이때 value === 'true' 처럼 "true가 아니면 모두 false"로 바꾸면 결과가 항상 boolean이 되어 @IsBoolean이 아무것도 거르지 못한다.
//   그러면 ?archived=1, ?archived=TRUE, ?archived=yes, 같은 키를 두 번 보낸 값(배열) 등이 모두 조용히 false로 처리되어,
//   요청한 것과 반대인 목록을 200으로 돌려준다.
//   그래서 정확히 "true"·"false"(또는 이미 boolean인 값)만 바꾸고 나머지는 그대로 넘겨, 뒤따르는 @IsBoolean이
//   400 VALIDATION_FAILED로 거절하게 한다. (전역 ValidationPipe의 forbidNonWhitelisted처럼 "잘못된 입력을 조용히 무시하지 않는다")
//
// 사용: @IsOptional() @Transform(queryBoolean) @IsBoolean()
export const queryBoolean = ({ value }: { value: unknown }): unknown => {
  if (value === 'true' || value === true) return true;
  if (value === 'false' || value === false) return false;
  return value;
};
