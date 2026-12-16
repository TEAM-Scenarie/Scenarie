import { useEffect, useState, type AnchorHTMLAttributes } from 'react';
import { flushSync } from 'react-dom';
import { NavigationController } from './navigation';

let controller: NavigationController | undefined;
export function navigation() {
  if (!controller) {
    controller = new NavigationController({
      url: () => location.href, state: () => history.state,
      push: (state, to) => history.pushState(state, '', to),
      replace: (state, to) => history.replaceState(state, '', to),
      traverse: delta => history.go(delta),
    // crypto.randomUUID는 https·localhost에서만 있다: http로 연 관리자 화면(사설망 주소:3100)에서 시작부터 멈췄다.
    // 이 값은 이 탭의 기록 표시일 뿐이라 어디서나 되는 getRandomValues로 만든다
    }, Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join(''));
    addEventListener('popstate', event => {
      if (event.state !== 'app' && controller?.pop()) event.stopImmediatePropagation();
    }, true);
  }
  return controller;
}

/** OAuth/결제 복귀 주소 정리도 history의 이동 번호를 보존한다. 알림은 별도다. */
export const replaceCurrentURL = (to: string) => history.replaceState(history.state, '', to);
export const guardAction = (action: () => void) => navigation().action(action);

// 화면 위치(탭 포함)는 주소에 둔다: 새로고침·뒤로 가기·링크 공유가 그대로 된다
// shortcut: 라우터 라이브러리 없이 pathname만 본다. 화면이 중첩 레이아웃을 갖게 되면 react-router로 바꾼다

/**
 * 화면·탭이 바뀌는 이동인지 (주소 경로 또는 ?tab= 이 다르다). 설정창 열기(?settings=)처럼 위에 겹치는 이동은 아니다:
 * 겹치는 창은 자기 움직임이 있어서, 뒤 화면까지 겹쳐 바꾸면 두 번 움직인다
 */
const changesScreen = (to: string) => {
  const next = new URL(to, location.href);
  return next.pathname !== location.pathname || next.searchParams.get('tab') !== new URLSearchParams(location.search).get('tab');
};

/** 움직임 줄이기: 기기 설정 또는 앱 설정(접근성 > 움직임 줄이기, html[data-motion="reduce"]) */
const reduceMotion = () => document.documentElement.dataset.motion === 'reduce' || matchMedia('(prefers-reduced-motion: reduce)').matches;

function navigate(to: string, replace = false, committed = false) {
  const screenChange = changesScreen(to);
  const animate = !!document.startViewTransition && !reduceMotion() && changesScreen(to);
  // 승인 전에는 주소를 바꾸지 않는다. 처리 완료 후 이동은 goAfterCommit을 쓴다.
  // 앱 내부 이동 알림은 네이티브 history 이동과 구분한다.
  const tell = () => dispatchEvent(new PopStateEvent('popstate', { state: 'app' }));
  // 화면이 바뀌면 앞뒤 화면을 짧게 겹쳐 바꾼다 (View Transitions API, 데스크톱 앱처럼 깜빡이지 않게. 길이는 app.css ::view-transition).
  // flushSync: React가 새 화면을 콜백 안에서 다 그려야 브라우저가 '바뀐 뒤' 모습을 찍는다 (안 그러면 옛 화면끼리 겹친다).
  // 콜백은 React 밖(다음 프레임)에서 돌아 flushSync를 써도 된다. 지원하지 않는 브라우저·움직임 줄이기에서는 그냥 바꾼다
  return navigation().navigate(to, replace, () => {
    if (animate) document.startViewTransition(() => flushSync(tell));
    else tell();
    // 앱 틀에서는 본문, 틀 밖/모바일에서는 창을 스크롤한다.
    if (!replace && screenChange) {
      window.scrollTo({ top: 0 });
      document.getElementById('main')?.scrollTo({ top: 0 });
    }
  }, undefined, committed);
}

export const go = (to: string, replace = false) => { navigate(to, replace); };
/** 삭제·탈퇴·로그아웃 완료 후에는 사라진 데이터를 가리키는 화면에 머물지 않는다. */
export const goAfterCommit = (to: string, replace = false) => { navigate(to, replace, true); };

export function useLocation() {
  const [loc, setLoc] = useState(() => ({ path: location.pathname, search: location.search }));
  useEffect(() => {
    const on = () => setLoc({ path: location.pathname, search: location.search });
    addEventListener('popstate', on);
    return () => removeEventListener('popstate', on);
  }, []);
  return { path: loc.path, query: new URLSearchParams(loc.search) };
}

/** 주소의 ?key= 값을 바꾼다 (탭 등) */
export function setQuery(key: string, value: string | null) {
  setQueries({ [key]: value });
}

/** 여러 키를 한 번의 이동으로 바꾼다 (#8-2): setQuery를 연달아 부르면 이동·전체 렌더가 키 수만큼 일어났다 */
export function setQueries(values: Record<string, string | null>) {
  const q = new URLSearchParams(location.search);
  for (const [key, value] of Object.entries(values)) {
    if (value === null) q.delete(key);
    else q.set(key, value);
  }
  const s = q.toString();
  go(location.pathname + (s ? `?${s}` : ''), true);
}

/** 지금 화면 위에 설정창을 여는 주소 (?settings=탭). 주소에 두어 새로고침·뒤로 가기·ESC가 그대로 된다 */
export function settingsUrl(tab: string) {
  const q = new URLSearchParams(location.search);
  q.set('settings', tab);
  return `${location.pathname}?${q}`;
}

// 링크에 마우스를 올리거나 포커스가 오면 그 화면을 미리 받게 하는 고리 (#6-1). App이 프로젝트 화면 조각·데이터 미리 받기를 꽂는다.
// router가 api·화면 모듈을 직접 알지 않게 바깥에서 꽂는다 (router는 의존이 없는 바닥 모듈로 둔다)
let onIntent: ((to: string) => void) | null = null;
export const setLinkIntent = (fn: (to: string) => void) => void (onIntent = fn);

export function Link({ to, ...rest }: AnchorHTMLAttributes<HTMLAnchorElement> & { to: string }) {
  return (
    <a
      {...rest}
      href={to}
      onPointerEnter={(e) => {
        rest.onPointerEnter?.(e);
        onIntent?.(to);
      }}
      onFocus={(e) => {
        rest.onFocus?.(e);
        onIntent?.(to);
      }}
      onClick={(e) => {
        // 보조 키(새 탭·새 창·Alt 내려받기)나 다른 단추 누르기는 브라우저 몫으로 둔다
        rest.onClick?.(e);
        if (e.defaultPrevented || rest.target && rest.target !== '_self' || rest.download !== undefined || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
        e.preventDefault();
        go(to);
      }}
    />
  );
}
