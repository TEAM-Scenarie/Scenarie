import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';

/**
 * 관리자 빌드에서 admin.html을 index.html로 내보낸다: 관리자 서버(BE src/admin)는 dist-admin/index.html을 연다.
 * 입력 파일 이름을 index.html로 두면 사용자 앱(index.html)과 겹쳐 같은 폴더에 둘 수 없어, 내보낼 때 이름만 바꾼다
 */
const adminAsIndex = (): Plugin => ({
  name: 'admin-as-index',
  enforce: 'post', // vite의 html 플러그인이 admin.html을 내보낸 뒤에 이름을 바꿔야 한다
  generateBundle(_, bundle) {
    const html = bundle['admin.html'];
    if (html) html.fileName = 'index.html';
  },
});

// 5173: BE의 CORS_ORIGINS·APP_WEB_URL 기본값과 같은 포트 (메일 링크도 이 주소로 열린다)
// /api는 BE(3000)로 넘긴다: 같은 출처가 되어 refresh_token 쿠키(Path=/api/v1/auth)가 그대로 오간다
// --mode admin (npm run dev:admin·build:admin): 관리자 화면(admin.html)만. 5180에서 열고 /api는 관리자 서버(3100)로 넘긴다.
//   기본 모드의 입력은 index.html 하나라 관리자 화면이 사용자 앱 빌드(dist)에 섞이지 않는다
export default defineConfig(({ mode }) => {
  const isAdmin = mode === 'admin';
  return {
    // 모드별 .env 파일은 env/ 폴더에 모아 둔다 (저장소 맨 위를 가볍게)
    envDir: 'env',
    plugins: [react(), ...(isAdmin ? [adminAsIndex()] : [])],
    server: {
      port: isAdmin ? 5180 : 5173,
      strictPort: true,
      proxy: { '/api': isAdmin ? 'http://127.0.0.1:3100' : 'http://localhost:3000' },
      open: isAdmin ? '/admin.html' : undefined,
      // 이 드라이브(E:)에서는 파일 변경 알림을 놓쳐 예전 화면이 남는 일이 있어 직접 확인한다
      watch: { usePolling: true, interval: 300 },
    },
    build: {
      ...(isAdmin && { outDir: 'dist-admin', emptyOutDir: true }),
      rolldownOptions: {
        ...(isAdmin && { input: 'admin.html' }),
        // react·react-dom은 따로 묶는다: 앱 코드만 바뀐 배포에서도 이 조각은 브라우저 캐시를 그대로 쓴다
        // (Vite 8은 manualChunks 객체 형식을 없애고 codeSplitting groups로 바꿨다)
        output: {
          codeSplitting: {
            groups: [{ name: 'react', test: /node_modules[/\\](react|react-dom|scheduler)[/\\]/ }],
          },
        },
      },
    },
  };
});
