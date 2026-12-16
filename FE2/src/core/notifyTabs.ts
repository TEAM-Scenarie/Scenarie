// 안 읽은 알림이 프로젝트의 어느 탭 소식인지 (순수 함수, notifyTabs.test.ts).
//
// [왜]  사이드바에서 프로젝트를 펼치면 탭 줄(브리프·자료·시안·납품·사람·기록·견적서)이 나온다. 알림이 온 탭을
//   빨간 그라데이션으로 칠해 "시안이 올라왔으면 시안, 브리프가 오면 브리프"를 바로 보이게 한다 (FE2 shell/SideNav.tsx).
//   그 탭을 열면 그 탭의 알림만 읽음으로 바꾼다 (POST /me/notifications/read { ids }) — 다른 기기에서도 사라진다.
// [규칙]  알림 종류(type) = BE 활동 action 이름. 앞부분으로 '자리'를 고른다. 모르는 종류는 탭에 칠하지 않는다(프로젝트 줄만).
// [자리]  탭 key, 또는 설정 탭 안의 칸이면 'settings/<칸>' (견적서·사람은 설정 탭 왼쪽 목록에 있다, projects/settingsNav.ts).
//   사이드바는 'settings/…'가 하나라도 있으면 설정 탭을 칠하고, 설정 탭은 그 칸을 칠한다. 읽음 처리는 연 칸의 것만 한다

const RULES: [prefix: string, tab: string][] = [
  ['draft_comment.', 'drafts'],
  ['draft_version.', 'drafts'],
  ['draft.', 'drafts'],
  ['delivery_comment.', 'deliveries'],
  ['delivery.', 'deliveries'],
  ['brief.', 'brief'],
  ['file.', 'files'],
  ['quote.', 'settings/quote'],
  ['project.assignee_', 'settings/people'],
  ['project.client_', 'settings/people'],
  ['member.', 'settings/people'],
  ['invitation.', 'settings/people'],
];

/** 알림 종류 → 자리 (탭 key 또는 'settings/<칸>'). 해당 없으면 null */
export function tabOfNotification(type: string): string | null {
  return RULES.find(([prefix]) => type.startsWith(prefix))?.[1] ?? null;
}

export type UnreadNote = { id: string; type: string; project?: { id: string } | null };

/**
 * 안 읽은 알림을 프로젝트·탭별로 모은다.
 * 반환: projectId → (자리 → 알림 id 목록). 탭을 모르는 알림은 '' 키에 모은다 (프로젝트 줄만 칠한다)
 */
export function groupUnreadByTab(notes: UnreadNote[]): Map<string, Map<string, string[]>> {
  const out = new Map<string, Map<string, string[]>>();
  for (const n of notes) {
    const pid = n.project?.id;
    if (!pid) continue;
    const tab = tabOfNotification(n.type) ?? '';
    const byTab = out.get(pid) ?? new Map<string, string[]>();
    byTab.set(tab, [...(byTab.get(tab) ?? []), n.id]);
    out.set(pid, byTab);
  }
  return out;
}

/** 자리 → { 탭, 설정 칸 }. 'settings/quote' → { tab: 'settings', section: 'quote' } */
export function splitPlace(place: string): { tab: string; section: string | null } {
  const [tab, section] = place.split('/');
  return { tab, section: section ?? null };
}

/** 지금 보는 자리 (주소의 탭·칸). 설정 탭이면 'settings/<칸>' */
export const placeOf = (tab: string, section: string | null) => (tab === 'settings' && section ? `settings/${section}` : tab);

/** 이 탭(설정 탭이면 그 안의 어느 칸이든)에 안 읽은 알림이 있는지 */
export const tabMarked = (marked: Map<string, string[]> | undefined, tab: string) =>
  !!marked && [...marked.keys()].some((k) => splitPlace(k).tab === tab);
