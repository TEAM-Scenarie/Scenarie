// 배포 뒤 옛 탭의 "화면 조각을 못 불러옴" 처리.
// 화면 조각 파일 이름에는 내용 꼬리표가 붙고(SettingsPanel-BZ1hxoTF.js), 배포하면 새 이름으로 바뀐다.
// 배포 전에 열어 둔 탭이 아직 안 받은 조각(설정 창 등)을 열려고 하면 옛 이름을 찾다가 실패한다
// ("error loading dynamically imported module"). Vite는 이때 window에 'vite:preloadError'를 쏜다
// (https://vite.dev/guide/build#load-error-handling) → 한 번만 새로 고침해 새 index.html·새 조각 이름을 받는다.
// 같은 탭에서 1분 안에 또 실패하면 다시 새로 고치지 않는다: 진짜로 파일이 없는 경우 끝없이 새로 고치는 것을 막는다
const KEY = 'scenarie.stale-chunk-reload';
const WINDOW_MS = 60_000;

/** 지난 새로 고침이 window 안이면 다시 하지 않는다 (순수 함수, staleChunk.test.ts) */
export function shouldReload(last: number | null, now: number): boolean {
  return last === null || now - last > WINDOW_MS;
}

export function installStaleChunkReload(): void {
  window.addEventListener('vite:preloadError', (event) => {
    let last: number | null = null;
    try {
      const v = sessionStorage.getItem(KEY);
      last = v ? Number(v) : null;
    } catch {
      /* 저장이 막혀도 한 번은 새로 고친다 */
    }
    const now = Date.now();
    if (!shouldReload(last, now)) return; // 그대로 오류를 올려 오류 수집(reportError)에 남긴다
    try {
      sessionStorage.setItem(KEY, String(now));
    } catch {
      /* 무시 */
    }
    event.preventDefault(); // 이번 실패는 새로 고침으로 처리했으니 오류로 올리지 않는다
    // 그래도 얼마나 자주 생기는지는 알아야 한다: 관리자 '오류'에 '화면 조각' 종류로 남기고 새로 고친다 (keepalive라 새로 고쳐도 간다)
    // reportError는 import 시점에 API 주소(import.meta.env)를 읽어서, 순수 함수 테스트(node --test)가 이 파일을 불러올 수 있게 늦게 부른다.
    // 이미 main 묶음에 있는 모듈이라 새 화면 조각을 받지 않는다 (그래서 조각을 못 받는 지금도 된다)
    const payload = (event as Event & { payload?: unknown }).payload ?? new Error('화면을 불러오지 못했어요');
    void import('./reportError')
      .then((m) => m.reportError(payload, 'chunk'))
      .catch(() => undefined)
      .finally(() => location.reload());
  });
}
