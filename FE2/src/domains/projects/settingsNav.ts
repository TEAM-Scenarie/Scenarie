// 프로젝트 '설정' 탭의 왼쪽 목록 규칙 (순수 함수, settingsNav.test.ts). 이름·아이콘은 projectTabs.ts가 붙인다.
// [왜 설정 탭으로 모았나] 위 탭 줄에 브리프·자료·시안·납품·사람·기록·견적서가 한 줄로 서 있으면 노트북 폭에서 넘치고,
//   매일 쓰는 일(만들고 주고받기)과 가끔 보는 것(기록·견적서·사람·보관)이 섞여 있었다. 디스코드 채널 설정처럼
//   가끔 보는 것은 톱니 하나 뒤의 왼쪽 목록으로 모은다.

/** 설정 탭 왼쪽 목록의 칸 (주소 ?tab=settings&section=…) */
export type SettingsSection = 'activity' | 'quote' | 'people' | 'info' | 'notify' | 'trash' | 'links' | 'danger';

/**
 * 이 사람에게 보일 칸 (순서대로).
 * - 팀: 기록 · 견적서 · 사람 · 프로젝트 정보 · 알림 · 휴지통 · 공유 링크(쓸 수 있는 사람만) · 위험 구역(대표·관리자만)
 * - 광고주: 견적서(받은 것이 있을 때) · 사람 · 알림 · 휴지통 · 나가기 (광고주도 자료를 올리고 지운다)
 *   광고주에게 기록·프로젝트 정보·공유 링크는 BE도 막는 일이라 빈 칸만 보인다. 보낸 견적서가 없으면 빈 칸이라 뺀다
 */
export function settingsKeys(who: { isClient: boolean; canManage: boolean; canWrite: boolean; quoteSent?: boolean }): SettingsSection[] {
  if (who.isClient) return [...(who.quoteSent ? (['quote'] as const) : []), 'people', 'notify', 'trash', 'danger'];
  return [
    'activity',
    'quote',
    'people',
    'info',
    'notify',
    'trash',
    ...(who.canWrite ? (['links'] as const) : []),
    ...(who.canManage ? (['danger'] as const) : []),
  ];
}

/** 주소의 section이 이 사람에게 없는 칸이면(권한이 바뀜·손으로 고친 주소) 첫 칸으로 */
export function pickSection(asked: string | null, keys: SettingsSection[]): SettingsSection | null {
  return (keys as string[]).includes(asked ?? '') ? (asked as SettingsSection) : (keys[0] ?? null);
}

/**
 * 예전 탭 주소(?tab=quote·people·activity)를 설정 탭의 칸으로. 메일·북마크에 남은 옛 주소가 빈 화면이 되지 않게 옮긴다.
 * 옛 탭이 아니면 null
 */
export function movedTab(tab: string | null): { tab: 'settings'; section: SettingsSection } | null {
  return tab === 'quote' || tab === 'people' || tab === 'activity' ? { tab: 'settings', section: tab } : null;
}
