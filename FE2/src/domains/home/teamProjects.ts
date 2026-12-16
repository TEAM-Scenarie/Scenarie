// 작업실의 팀 프로젝트 전부. 작업실 대시보드·홈·초대하기 칸이 함께 쓴다 (대시보드 파일에 두면 홈 첫 화면 조각에 대시보드 전체가 묶인다)
import { api, type Project } from '../../core/api';

// 팀 프로젝트는 한 번에 100개까지만 오므로 meta.total을 보고 다음 쪽을 이어 받는다.
// 한 쪽만 받으면 끝난 것·마감 없는 것이 앞자리를 먹어 단계 숫자와 먼 달 달력이 조용히 틀린다
export const PAGE_CAP = 10; // shortcut: 1,000개까지만 센다. 그보다 큰 작업실이 생기면 서버 집계 API로 바꾼다
export async function teamProjects(wid: string): Promise<{ list: Project[]; cut: boolean }> {
  const list: Project[] = [];
  for (let page = 1; page <= PAGE_CAP; page++) {
    // 첫 쪽은 page를 붙이지 않는다: 날개·왼쪽 목록과 주소가 같아야 동시에 나간 요청이 하나로 합쳐진다 (api.ts)
    const { data, meta } = await api.list<Project>(`/workspaces/${wid}/projects?size=100&sort=dueDate${page > 1 ? `&page=${page}` : ''}`);
    list.push(...data);
    if (!meta || page * meta.size >= meta.total) return { list, cut: false };
  }
  return { list, cut: true };
}
