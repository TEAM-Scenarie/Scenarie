// 실시간 'activity' 신호를 이 화면이 다시 읽을지 고르는 순수 함수 (refreshSignal.test.ts). 받는 쪽은 useRefreshOnFocus.
export type SignalDetail = { workspaceId?: string; projectId?: string | null; self?: boolean } | undefined;
export type SignalScope = { projectId?: string; workspaceId?: string };

/**
 * 이 신호를 건너뛸지.
 * - 이 탭이 보낸 요청으로 생긴 신호(self, BE가 X-Client-Id를 되돌려 줌)만 '내 변경'으로 버린다 (R3): 그 탭의 화면은 저장 뒤 이미 직접 다시 읽었다.
 *   예전처럼 '최근 1.5초 안에 뭔가 저장했으면 버리기'는 그 사이 온 다른 사람의 변경까지 버렸다.
 * - 화면이 범위를 정했으면(scope) 다른 프로젝트·작업실의 신호는 버린다. 범위를 모르는 신호(값 없음)는 읽는다
 */
export function skipSignal(d: SignalDetail, scope: SignalScope): boolean {
  if (d?.self) return true;
  if (scope.projectId && d?.projectId && d.projectId !== scope.projectId) return true;
  if (scope.workspaceId && d?.workspaceId && d.workspaceId !== scope.workspaceId) return true;
  return false;
}
