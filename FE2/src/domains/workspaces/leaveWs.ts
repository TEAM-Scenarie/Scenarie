// 작업실 나가기 (BE POST /workspaces/:wid/leave). 사이드바 ⋯ 메뉴와 설정이 같이 쓴다.
// 화면 없는 작은 파일로 둔다: 사이드바(첫 화면)가 이것만 바로 import해도 초대 링크 화면 같은 다른 코드가 딸려 오지 않게 (감사 O5)
import { api, type Ws } from '../../core/api';

/** 사이드바 ⋯ 메뉴의 '작업실 나가기'와 설정이 같이 쓰는 나가기 (BE POST /workspaces/:wid/leave) */
export const leaveWs = (ws: Ws) => api.post(`/workspaces/${ws.id}/leave`);
