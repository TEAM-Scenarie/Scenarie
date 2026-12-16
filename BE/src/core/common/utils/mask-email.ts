// 이메일 주소 일부 가리기. 로그·알림 본문처럼 주소 전체를 보여줄 필요가 없는 곳에 쓴다.
//
// [왜 가리나?]
//   이메일 주소는 개인정보다. 운영 로그는 여러 사람이 보고 오래 보관되므로,
//   어떤 메일이 어느 계정 쪽으로 갔는지 짐작할 수 있을 정도만 남기고 나머지는 가린다.
//   (auth-mail·delivery-notice 워커도 같은 이유로 받는 사람 주소를 로그에 남기지 않는다)

/**
 * "hong.gildong@example.com" → "ho**********@example.com"
 * 앞 2글자(짧으면 1글자)만 남기고 나머지 아이디는 같은 길이의 *로 바꾼다. 도메인은 그대로 둔다.
 */
export function maskEmail(email: string): string {
  const at = email.lastIndexOf('@');
  if (at <= 0) return '***';
  const local = email.slice(0, at);
  const keep = local.length <= 2 ? 1 : 2;
  return `${local.slice(0, keep)}${'*'.repeat(Math.max(local.length - keep, 1))}${email.slice(at)}`;
}
