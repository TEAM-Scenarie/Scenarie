// 로컬 관리자 화면(FE2 관리자 빌드)을 관리자 서버가 직접 서빙한다.
//   FE2에서 npm run build:admin → FE2/dist-admin (ADMIN_WEB_DIR, 기본: BE 폴더 기준 ../FE2/dist-admin)
//   /api가 아닌 GET은 파일이 있으면 그 파일, 없으면 index.html (화면 안의 주소를 새로고침해도 열리게: SPA)
//   폴더가 없으면 빌드하라는 안내 HTML(스크립트 없음)을 보낸다. 요청마다 확인하므로 빌드 뒤 서버를 다시 켤 필요가 없다.
//
// [Nest 컨트롤러가 아니라 express 미들웨어로 두는 이유]
//   정적 파일 전송(Content-Type·ETag·Range·경로 탈출 막기)은 express.static이 이미 잘 한다. 그런데 미들웨어는
//   Nest 가드(AccessGuard)를 거치지 않으므로, 같은 접속 확인을 앞에 붙인다 (allowedOnly, setupAdminApp에서 가장 먼저).
//
// [CSP]  화면 파일은 모두 같은 서버에서 오고(외부 CDN 없음), 인라인 스크립트는 없다(Vite 빌드는 외부 .js 파일만 만든다).
//   style-src에만 'unsafe-inline'을 둔다: React의 style={{...}} 속성은 HTML의 style 속성이 되어 'self'만으로는 막힌다.
//   스타일 속성은 스크립트를 실행하지 못하므로(CSS로 할 수 있는 일은 모양 바꾸기뿐) 감수하고, script-src는 'self'만 둔다.
//   connect-src 'self' = 같은 관리자 서버의 /api만 부를 수 있다. 응답이 JSON이어도 같은 헤더가 붙지만 영향은 없다.
import express, { NextFunction, Request, RequestHandler, Response } from 'express';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { NOT_ALLOWED_MESSAGE, remoteAllowed } from './admin-access';

export const ADMIN_CSP = {
  'default-src': ["'self'"],
  'script-src': ["'self'"],
  'style-src': ["'self'", "'unsafe-inline'"],
  'img-src': ["'self'", 'data:', 'blob:'],
  'font-src': ["'self'", 'data:'],
  'connect-src': ["'self'"],
  'base-uri': ["'none'"],
  'form-action': ["'none'"],
  'frame-ancestors': ["'none'"],
};

// 빌드가 없을 때의 안내. 스크립트·인라인 스타일 없이 글만 (CSP를 그대로 지킨다)
const MISSING_HTML = `<!doctype html>
<html lang="ko"><head><meta charset="utf-8"><title>Scenarié 관리자</title></head>
<body><h1>관리자 화면이 아직 빌드되지 않았어요</h1>
<p>FE2 폴더에서 <code>npm run build:admin</code>을 실행한 뒤 이 페이지를 새로고침하세요.</p>
<p>빌드 폴더 위치는 .env의 ADMIN_WEB_DIR로 바꿀 수 있어요 (기본: BE 폴더 기준 ../FE2/dist-admin).</p>
</body></html>`;

/** 모든 요청(정적 파일 포함): 루프백 또는 허용 대역에서 온 접속만. 이유는 admin-access.ts 상단 주석 1) */
export function allowedOnly(allow: string[]) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (remoteAllowed(req.socket.remoteAddress, allow)) return next();
    res.status(403).json({ error: { code: 'FORBIDDEN', message: NOT_ALLOWED_MESSAGE } });
  };
}

const isApi = (path: string) => path === '/api' || path.startsWith('/api/');
// 마지막 조각에 점이 있으면 파일 요청(/assets/x.js)으로 본다. 없는 파일은 index.html이 아니라 404로 (빠진 파일이 HTML로 오면 원인을 찾기 어렵다)
const looksLikeFile = (path: string) => /\.[^/]+$/.test(path);

export function adminWeb(dir: string): RequestHandler {
  // cacheControl: false → noStoreByDefault가 붙인 no-store를 덮어쓰지 않는다 (관리자 화면은 늘 새 빌드를 받게)
  const serve = express.static(dir, { index: false, dotfiles: 'ignore', cacheControl: false });
  const index = join(dir, 'index.html');
  return (req, res, next) => {
    if ((req.method !== 'GET' && req.method !== 'HEAD') || isApi(req.path)) return next();
    if (!existsSync(index)) {
      res.type('html').send(MISSING_HTML);
      return;
    }
    serve(req, res, () => {
      if (looksLikeFile(req.path)) return next(); // → Nest의 404 응답
      res.sendFile(index, { cacheControl: false });
    });
  };
}
