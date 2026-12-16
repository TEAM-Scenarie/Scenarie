// 만들기 한도(작업실 수·작업실당 프로젝트 수)를 만들기 창을 열 때 미리 본다.
// 예전엔 창을 다 채우고 '만들기'를 누른 뒤에야 서버가 403(PLAN_LIMIT_REACHED)으로 한도를 알려 줘서, 적은 내용이 헛수고가 됐다.
// 숫자는 화면에 박지 않고 서버가 내려 주는 판별 한도(/me/billing createLimits, 관리자 '요금제')와 지금 판(라이선스)을 쓴다.
// 서버 검사는 그대로 남는다(동시에 만들기·다른 탭 등): 여기는 미리 알려 주는 안내일 뿐이다
import { api, type Me } from '../../core/api';
import type { License } from '../../core/labels';
import { useLoad } from '../../core/ui';

import { editionOf, limitHit, limitLine, type Limits } from './planLimitRules';

/** 내 계정이 작업실을 더 만들 수 있는지 (내가 대표인 작업실 수로 센다, 서버와 같은 규칙) */
export function useWorkspaceLimit() {
  const s = useLoad(
    () =>
      Promise.all([
        api.get<{ current: License | null }>('/me/license'),
        api.get<{ createLimits: Limits }>('/me/billing'),
        api.get<Me>('/me'),
      ]),
    [],
  );
  if (!s.data) return null;
  const ownedCount = s.data[2].workspaces.filter((w) => w.role === 'OWNER').length;
  const edition = editionOf(s.data[0].current);
  const limit = s.data[1].createLimits[edition]?.maxWorkspaces;
  return limitHit(limit, ownedCount) ? { edition, line: limitLine(edition, '작업실', limit!) } : null;
}

/** 이 작업실에 프로젝트를 더 만들 수 있는지: 작업실 대표의 판 기준 (보관한 것도 센다, 서버와 같은 규칙) */
export function useProjectLimit(wsId: string) {
  const s = useLoad(
    () =>
      Promise.all([
        api.get<{ current: License | null }>(`/workspaces/${wsId}/license`),
        api.get<{ createLimits: Limits }>('/me/billing'),
        api.list<unknown>(`/workspaces/${wsId}/projects?size=1`),
        api.list<unknown>(`/workspaces/${wsId}/projects?size=1&archived=true`),
      ]),
    [wsId],
  );
  if (!s.data) return null;
  const [lic, billing, live, archived] = s.data;
  const edition = editionOf(lic.current);
  const limit = billing.createLimits[edition]?.maxProjectsPerWorkspace;
  const count = (live.meta?.total ?? 0) + (archived.meta?.total ?? 0);
  return limitHit(limit, count) ? { edition, line: limitLine(edition, '프로젝트', limit!) } : null;
}
