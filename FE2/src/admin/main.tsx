import { DesktopHost } from '../core/DesktopHost';
// 관리자 화면 시작점 (admin.html → npm run dev:admin / build:admin).
// 사용자 앱(src/main.tsx)과 같은 글꼴·app.css를 쓰지만, 오류 보고·데스크톱·개인화(계정 설정 API)는 걸지 않는다:
// 모두 사용자 API(/api/v1)를 부르는데, 관리자 서버(127.0.0.1:3100)에는 그 API가 없다
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '../assets/fonts/pretendard/pretendardvariable-dynamic-subset.css';
import '@fontsource/geist-mono/latin-400.css';
import '../app.css';
import './admin.css';
import './console.css';
import AdminApp, { applyTheme } from './AdminApp';
import { ConfirmHost } from '../core/ui';
import { installStaleChunkReload } from '../core/staleChunk';
import { installTooltips } from '../core/tooltip';

installStaleChunkReload(); // 배포 뒤 옛 탭이 사라진 화면 조각을 찾으면 한 번 새로 고침
installTooltips(); // data-tip 말풍선 (core/tooltip.ts)

// 관리자 서버의 CSP는 인라인 스크립트를 막아(script-src 'self') 사용자 앱 index.html처럼 첫 그림 전 테마를 걸 수 없다.
// 그래서 이 모듈에서 가장 먼저 건다 (모듈은 문서를 다 읽은 뒤 돌아 잠깐 기기 테마로 보일 수 있다)
applyTheme();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <AdminApp />
    <ConfirmHost />
      <DesktopHost />
  </StrictMode>,
);
