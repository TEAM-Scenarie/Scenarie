// 메일에 넣을 프론트 페이지 주소를 만드는 유틸.
//
//   webUrl('http://localhost:5173', '/verify-email', { token: 'abc' })
//   → 'http://localhost:5173/verify-email?token=abc'
//
// URL 객체를 쓰는 이유: 문자열을 직접 이어 붙이면 토큰에 특수문자가 있을 때 깨지거나
// 슬래시(/)가 두 번 들어가는 실수가 생긴다. URL은 인코딩과 경로 결합을 알아서 처리한다.
export function webUrl(base: string, path: string, query: Record<string, string> = {}): string {
  const url = new URL(path, base);
  for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
  return url.toString();
}
