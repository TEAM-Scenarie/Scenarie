import { useEffect } from 'react';
import { skipSignal, type SignalDetail } from './refreshSignal';
import { REFRESH_EVENT } from './realtime';

/**
 * 창이나 브라우저 탭으로 돌아오면 목록을 다시 불러온다.
 * 왜: 탭을 열어 둔 사이 다른 사람이 바꾼 것(광고주의 수령·수정 요청, 기한이 지나 자동 확정, 팀원이 올린 파일)이
 *   보이지 않으면, 이미 끝난 회차에 '잘 받았어요'를 눌러 409만 받는 일이 생긴다. 슬랙·리니어처럼 돌아오면 바로 최신으로 맞춘다.
 *   focus와 visibilitychange가 함께 오는 경우가 많아, 한 번 부른 뒤 잠깐(1초)은 다시 부르지 않는다.
 *
 * 실시간 신호(core/realtime.ts의 'scenarie:refresh')가 와도 다시 읽는다: 같은 화면을 보는 상대의 변경이 바로 보이게.
 * scope를 주면 다른 프로젝트·작업실에서 온 신호는 버린다 (#3 — 바쁜 작업실에서는 열어 두기만 해도 화면마다 계속 다시 읽었다).
 * 범위를 모르는 신호(detail 없음)는 그대로 읽는다. 이 탭이 보낸 변경의 신호(self)만 버린다: 화면이 이미 직접 다시 읽었다 (refreshSignal.ts).
 * 일괄 처리(여러 파일 올리기 등)로 신호가 몰려오면 마지막 신호 뒤 1초에 한 번만 읽는다.
 * 숨긴 창은 읽지 않는다: 돌아올 때 위 규칙으로 어차피 다시 읽는다
 */
export function useRefreshOnFocus(reload: () => void, scope?: { projectId?: string; workspaceId?: string }) {
  const projectId = scope?.projectId;
  const workspaceId = scope?.workspaceId;
  useEffect(() => {
    let last = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const on = () => {
      if (document.visibilityState !== 'visible' || Date.now() - last < 1000) return;
      last = Date.now();
      reload();
    };
    const onSignal = (e: Event) => {
      if (skipSignal((e as CustomEvent<SignalDetail>).detail, { projectId, workspaceId })) return;
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (document.visibilityState !== 'visible') return;
        last = Date.now();
        reload();
      }, 1000);
    };
    window.addEventListener('focus', on);
    document.addEventListener('visibilitychange', on);
    window.addEventListener(REFRESH_EVENT, onSignal);
    return () => {
      clearTimeout(timer);
      window.removeEventListener('focus', on);
      document.removeEventListener('visibilitychange', on);
      window.removeEventListener(REFRESH_EVENT, onSignal);
    };
  }, [reload, projectId, workspaceId]);
}
