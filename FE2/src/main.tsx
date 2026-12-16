import { DesktopHost } from './core/DesktopHost';
import { Component, StrictMode, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
// 글꼴은 CDN 대신 앱에 담는다 (app.css의 "글꼴" 설명). Pretendard는 쓰인 글자 조각만, Geist Mono는 숫자용 라틴 400만
import './assets/fonts/pretendard/pretendardvariable-dynamic-subset.css';
import '@fontsource/geist-mono/latin-400.css';
import './app.css';
import './shell/messages.css';
// 데스크톱에서 한 화면에 담는 배치: 앞의 규칙을 덮어야 해서 맨 마지막에 읽는다
import './fit.css';
import { applyPrefs } from './core/prefs';
import { ConfirmHost, I, Icon } from './core/ui';
import { installErrorReporting, reportError } from './core/reportError';
import { installStaleChunkReload } from './core/staleChunk';
import { installTooltips } from './core/tooltip';
import { startUiScale } from './core/uiScale';

installErrorReporting(); // 가장 먼저: 아래 준비 단계에서 나는 오류도 모은다
installStaleChunkReload(); // 배포 뒤 옛 탭이 사라진 화면 조각을 찾으면 한 번 새로 고침
installTooltips(); // data-tip 말풍선: 하나뿐인 상자를 최상위 층에 띄운다 (칸 overflow에 잘리지 않게)
applyPrefs(); // 개인화 설정 (index.html이 첫 그림 전에 건 테마·글자 크기에 움직임·밑줄을 더한다)
startUiScale(); // 해상도 비례 배율 (core/uiScale.ts)

/**
 * 화면을 그리다 깨지면 빈 흰 화면 대신 새로고침 안내를 보이고 오류를 보낸다.
 * 왜: React는 렌더 오류가 나면 앱 전체를 지워 버려, 사용자는 무엇이 일어났는지 모른 채 멈춘 화면만 본다
 */
class Boundary extends Component<{ children: ReactNode }, { broken: boolean }> {
  state = { broken: false };
  static getDerivedStateFromError() {
    return { broken: true };
  }
  componentDidCatch(error: unknown) {
    reportError(error, 'boundary');
  }
  render() {
    if (!this.state.broken) return this.props.children;
    return (
      <div className="frame">
        <div className="container">
          <div className="notice notice--error" role="alert">
            <p>문제가 생겼어요. 새로고침하면 대부분 다시 열려요.</p>
            <button type="button" className="btn btn--quiet" onClick={() => location.reload()}>
              <Icon d={I.refresh} />
              새로고침
            </button>
          </div>
        </div>
      </div>
    );
  }
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <Boundary>
      <App />
      <ConfirmHost />
      <DesktopHost />
    </Boundary>
  </StrictMode>,
);
