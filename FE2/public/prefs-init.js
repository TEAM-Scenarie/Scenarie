// 개인화 설정(src/core/prefs.ts)의 테마·글자 크기를 첫 그림 전에 건다: 밝은 화면이 번쩍이거나 글자가 커졌다 작아지지 않게.
// index.html 안에 직접 쓰지 않고 파일로 둔 이유: 보안 헤더(CSP)가 페이지 안 스크립트를 막아도(script-src 'self') 그대로 돌게
try { var p = JSON.parse(localStorage.getItem('scenarie.prefs') || '{}') || {}, r = document.documentElement.dataset; if (p.theme === 'dark' || p.theme === 'light') r.mode = p.theme; if (/^(sm|lg|xl)$/.test(p.text)) r.text = p.text; } catch { /* 저장소를 못 읽으면 기본 테마로 둔다 */ }
