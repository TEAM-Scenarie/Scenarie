// 초대 링크를 못 쓰는 까닭 (BE reason 값 → 화면 글자). 설정의 링크 목록(InviteLinks)과 링크 진입 화면(InviteLinkPage)이 같이 쓴다.
// 작은 파일로 둔 것: 두 화면이 서로를 import하면 늦게 부르는 진입 화면에 설정 코드가 딸려 가서
export const WHY: Record<string, string> = { revoked: '취소됨', expired: '기간 끝', used_up: '다 씀' };
