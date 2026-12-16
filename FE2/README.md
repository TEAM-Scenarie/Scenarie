# FE2 — Scenarié 작업실 (웹)

React + Vite. 사용자 웹 앱(`index.html`)과 관리자 웹(`admin.html`).

```powershell
npm.cmd install
npm.cmd run dev           # http://localhost:5173 (BE http://localhost:3000 을 먼저 켠다)
npm.cmd run dev:admin     # http://localhost:5180 (관리자 서버 3100)
npm.cmd run build         # dist/
npm.cmd run build:admin   # dist-admin/ (BE 관리자 서버가 제공)
npm.cmd run build:devserver # dist-dev/ (dev.scenarie.xyz, 같은 출처 /api)
npm.cmd run build:zerotier # dist-zt/ (ZeroTier 개발 서버, 같은 출처 /api)
```

화면 구조·코드 설명은 팀 문서 웹페이지(`Scenarie-문서/`의 `fe2-guide.html` · `code-fe.html`)에 있습니다.

Electron으로 확장할 때의 사용자 동선, main/preload 계약, 로그인·결제 세션 연결 조건은 데스크톱 연동 문서(`Scenarie-문서/fe2-desktop-integration.md`)에 있습니다.

개발 서버는 Docker 컨테이너(`docker/Dockerfile`, `docker/nginx.conf`)로 올라갑니다. 배포는 상위 폴더에서 `pwsh BE/docker/deploy-dev.ps1` 한 줄이고, 자세한 세팅은 `Scenarie-문서/deploy.html`에 있습니다. 모드별 환경 파일은 `env/`에 있습니다.
