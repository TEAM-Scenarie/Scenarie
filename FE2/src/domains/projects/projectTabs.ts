// 프로젝트 탭 목록을 따로 둔 이유: 사이드바(앱 틀, 첫 화면 묶음)도 쓰는데, Project.tsx는 늦게 받는(lazy) 화면이라
// 거기서 가져오면 프로젝트 화면 전체가 첫 화면 묶음에 딸려 온다
import { stepName, stepOf } from "../../core/labels";
import type { Status } from "../../core/api";
import { I } from "../../core/ui";
import type { SettingsSection } from "./settingsNav";

/**
 * 프로젝트 탭 목록 (프로젝트 화면의 탭 줄과 사이드바의 펼친 프로젝트가 같이 쓴다 — 한 곳에서만 정한다).
 * locked: 아직 열리지 않은 단계의 탭 (안내 문장). 광고주도 같은 탭을 본다 (권한은 각 탭·BE가 막는다)
 */
export type ProjectTab = { key: string; label: string; icon: string; locked?: string };
export function projectTabs(status: Status): ProjectTab[] {
  // 탭은 아이콘 + 글자: 아이콘만 보고도 자리를 찾되, 처음 쓰는 사람도 글자로 확인한다 (아이콘 사전 I와 같은 그림 = 같은 일)
  // 단계별 해금: 시안은 '시안 만들기', 납품은 '촬영·제작'부터 연다. 아직 쓸 일이 없는 탭이 처음부터 열려 있으면
  // 무엇부터 해야 할지 헷갈린다 (준비 단계에 빈 납품 칸·새 회차 단추가 보이는 등). 잠긴 탭도 숨기지 않고 자물쇠로 두어
  // 앞으로 무엇이 열리는지 미리 보이게 한다. 화면 안내일 뿐 BE 권한은 그대로다
  const step = stepOf(status);
  const lockedUntil = (s: Status) =>
    step < stepOf(s)
      ? `${stepOf(s) + 1}단계 ${stepName(s)}부터 열려요`
      : undefined;
  return [
      { key: "brief", label: "브리프", icon: I.fileText },
      { key: "files", label: "자료", icon: I.file },
      {
        key: "drafts",
        label: "시안",
        icon: I.image,
        locked: lockedUntil("DRAFTING"),
      },
      {
        key: "deliveries",
        label: "납품",
        icon: I.package,
        locked: lockedUntil("PRODUCTION"),
      },
      // 기록·견적서·사람과 프로젝트 정보·알림·공유 링크·보관/삭제는 '설정' 하나에 왼쪽 목록으로 모았다 (디스코드 채널 설정처럼).
      // 위 탭 줄에는 매일 하는 일(브리프→자료→시안→납품)만 남겨 한 줄에 다 보이게 한다. 톱니는 늘 맨 끝
      { key: "settings", label: "설정", icon: I.settings },
  ];
}

/** 설정 탭 왼쪽 목록의 이름·아이콘 (어느 칸이 누구에게 보이는지는 settingsNav.ts settingsKeys). 광고주의 위험 구역은 '나가기' 하나라 그 이름으로 */
export function settingsLabel(key: SettingsSection, isClient: boolean): { label: string; icon: string } {
  if (key === "danger" && isClient) return { label: "나가기", icon: I.logout };
  return SETTINGS_LABELS[key];
}
const SETTINGS_LABELS: Record<SettingsSection, { label: string; icon: string }> = {
  activity: { label: "기록", icon: I.clock },
  quote: { label: "견적서", icon: I.receipt },
  people: { label: "사람", icon: I.users },
  info: { label: "프로젝트 정보", icon: I.info },
  notify: { label: "알림", icon: I.bell },
  trash: { label: "휴지통", icon: I.trash },
  links: { label: "공유 링크", icon: I.link },
  danger: { label: "위험 구역", icon: I.alert },
};
