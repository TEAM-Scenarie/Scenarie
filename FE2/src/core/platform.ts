// 브라우저에만 있는 동작을 한곳에 모은다: 바깥 주소 열기·파일 내려받기·글 복사·떠날 때 경고·웹 주소.
//
// [왜 모으나?] 나중에 디스코드처럼 Electron 데스크톱 앱으로 감쌀 계획이다. Electron 안에서는
//   - target="_blank"·window.open이 앱 창을 새로 띄우거나 막히고,
//   - <a download> 내려받기가 저장 창 없이 사라지거나 경로가 정해지지 않고,
//   - beforeunload에 값을 걸면 묻는 창 없이 창 닫기 자체가 막혀 앱이 안 꺼지고,
//   - location.origin이 app:// · file:// 같은 앱 주소라 공유 링크·결제 돌아올 주소가 깨진다.
//   화면 곳곳에서 브라우저 API를 바로 부르면 그때 수십 곳을 고쳐야 한다. 여기만 고치면 되게 한다.
//
// [Electron 이음매] 데스크톱 앱의 preload 스크립트가 window.scenarieDesktop을 넣으면 그 함수를 먼저 쓴다
//   (contextBridge.exposeInMainWorld('scenarieDesktop', {...})). 없으면(지금의 웹) 브라우저 방식으로 한다.
//   Electron: replace via preload bridge (window.scenarieDesktop) — 아래 Desktop 타입이 약속이다.

import { ApiError, errorText } from './api';
import { downloadName, externalAddress, publicOrigin, type DesktopBridge } from './desktopBridge';
type Desktop = DesktopBridge;

export const PLATFORM_ERROR_EVENT = 'scenarie:platform-error';
export const reportPlatformError = (error: unknown) => window.dispatchEvent(new CustomEvent(PLATFORM_ERROR_EVENT, { detail: errorText(error) }));
const unavailable = (message: string) => new ApiError(0, 'DESKTOP_UNAVAILABLE', message);

declare global {
  interface Window {
    scenarieDesktop?: Desktop;
  }
}

const desktop = (): Desktop | undefined => window.scenarieDesktop;

/** 데스크톱 앱 안에서 돌고 있는지 (브라우저 전용 경고 등을 끌 때) */
export const isDesktop = () => !!desktop();

/**
 * 웹 사이트 주소 (공유 링크·결제 돌아올 주소처럼 바깥에서 다시 여는 주소에 쓴다).
 * 빌드 값 VITE_SITE_URL을 먼저 쓴다: 데스크톱 앱에서는 location.origin이 app:// 같은 앱 주소라 남에게 보낼 수 없다.
 * 값이 없는 개발 빌드는 지금 주소를 쓴다
 */
export const webOrigin = (): string => {
  try { return publicOrigin(import.meta.env.VITE_SITE_URL || location.origin); }
  catch { throw unavailable('앱의 웹 주소가 설정되지 않았어요. 앱 업데이트 후 다시 시도해 주세요.'); }
};

/**
 * 바깥 주소(영수증·약관·원본 파일 등)를 새 창으로 연다.
 * noopener: 열린 남의 페이지가 window.opener로 이 화면을 다른 주소로 바꿔치지 못하게 (reverse tabnabbing)
 */
export async function openExternal(url: string) {
  let address: string;
  try { address = externalAddress(url, location.href); }
  catch { throw unavailable('이 주소는 외부에서 열 수 없어요.'); }
  const d = desktop();
  if (d) {
    if (!d.openExternal) throw unavailable('이 앱에서는 외부 링크를 열 수 없어요. 앱 업데이트 후 다시 시도해 주세요.');
    try { await d.openExternal(address); }
    catch { throw unavailable("브라우저를 열지 못했어요. 기본 브라우저 설정을 확인하고 다시 시도해 주세요."); }
    return;
  }
  window.open(address, '_blank', 'noopener,noreferrer');
}

/**
 * 주소를 나중에 받아 새 창으로 여는 경우 (서명 URL을 누른 뒤에 받아 오는 원본 보기).
 * 브라우저는 누른 순간에 창을 먼저 열어 둬야 팝업 차단기에 안 막힌다 → 창을 먼저 열고 주소를 받으면 채운다.
 * 데스크톱 앱은 팝업 차단이 없어 주소를 받은 뒤 바로 연다
 */
export function openLater(): { go: (url: string) => Promise<void>; cancel: () => void } {
  if (desktop()) return { go: (url) => openExternal(url), cancel: () => undefined };
  const w = window.open('', '_blank');
  if (w) w.opener = null; // 위 openExternal의 noopener와 같은 이유 (빈 창은 noopener로 열면 핸들을 못 받는다)
  return {
    go: async (url) => {
      const address = externalAddress(url, location.href);
      if (w) w.location.href = address;
      else location.href = address; // 팝업이 막힌 브라우저: 이 화면에서라도 연다
    },
    cancel: () => w?.close(),
  };
}

/**
 * 파일 내려받기. Blob(CSV·ZIP 등 화면이 받은 내용) 또는 서버가 준 서명 URL.
 * 서명 URL은 이 화면을 그 주소로 보내 브라우저가 첨부(Content-Disposition)로 받게 한다 (화면은 그대로 남는다)
 */
export async function download(data: Blob | string, name: string) {
  const safeName = downloadName(name);
  const d = desktop();
  if (d) {
    if (!d.download) throw unavailable('이 앱에서는 파일을 저장할 수 없어요. 앱 업데이트 후 다시 시도해 주세요.');
    const request = typeof data === 'string'
      ? { kind: 'url' as const, url: externalAddress(data, location.href), name: safeName }
      : { kind: 'bytes' as const, bytes: new Uint8Array(await data.arrayBuffer()), mimeType: data.type, name: safeName };
    // Blob은 IPC로 직접 넘기지 않는다. 저장 취소는 정상 결과다.
    try { await d.download(request); }
    catch { throw unavailable("파일을 저장하지 못했어요. 저장할 폴더와 권한을 확인하고 다시 시도해 주세요."); }
    return;
  }
  if (typeof data === 'string') {
    location.href = externalAddress(data, location.href);
    return;
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(data);
  a.download = safeName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000); // 바로 풀면 일부 브라우저가 받기 전에 주소를 잃는다
}

/**
 * 구글 로그인·연결 시작 (서버의 /auth/oauth/... 또는 구글 주소로 떠난다).
 * 웹은 이 창이 그대로 다녀온다(돌아오면 /oauth/callback). 데스크톱 앱은 앱 창 안에서 구글 로그인을 하면 구글이 막으므로
 * 기본 브라우저로 열고 앱이 딥 링크로 결과를 받는다 — 그 처리는 preload의 startOAuth가 맡는다
 */
export async function startOAuth(url: string) {
  const address = externalAddress(url, location.href);
  const d = desktop();
  if (d) {
    if (!d.startOAuth) throw unavailable('이 앱 버전은 구글 계정 연결을 지원하지 않아요. 이메일로 로그인하거나 앱을 업데이트해 주세요.');
    try { await d.startOAuth(address); }
    catch { throw unavailable("구글 계정 연결을 시작하지 못했어요. 다시 시도해 주세요."); }
    return;
  }
  location.href = address;
}

/** 글 복사. 실패(권한 없음·http 주소)는 부르는 쪽이 catch로 안내한다 */
export function copyText(text: string): Promise<void> {
  const d = desktop();
  if (d) return d.copyText ? d.copyText(text) : Promise.reject(unavailable('이 앱에서는 복사할 수 없어요.'));
  if (!navigator.clipboard) return Promise.reject(new Error('clipboard unavailable'));
  return navigator.clipboard.writeText(text);
}

/**
 * 쓰던 내용이 있을 때 창·탭 닫기/새로고침 전에 브라우저가 묻게 한다. 끄는 함수를 돌려준다 (useEffect 정리용).
 * 데스크톱 앱에서는 걸지 않는다: Electron은 beforeunload를 막으면 묻는 창 없이 창 닫기 자체를 막아 앱이 안 꺼진다.
 * (앱에서는 메인 프로세스가 닫기 전에 따로 묻는다)
 */
// 일이 이미 끝나 일부러 새로 고치는 중 (작업실 지우기·나가기 뒤). 이때는 '떠나시겠어요?'를 묻지 않는다 (#13-8 —
// 삭제가 끝난 뒤에 물어 '머무르기'를 누르면 지워진 작업실 설정 화면에 남았다)
let leaving = false;
/** 끝난 일 뒤의 새로 고침: 남아 있는 '저장 안 함' 경고를 건너뛴다 */
export function reloadNow() {
  leaving = true;
  location.reload();
}

const unsaved = new Set<symbol>();
export const hasUnsavedChanges = () => unsaved.size > 0;
export function warnBeforeLeave(): () => void {
  const id = Symbol();
  unsaved.add(id);
  desktop()?.setUnsavedChanges?.(true);
  if (isDesktop()) return () => { unsaved.delete(id); desktop()?.setUnsavedChanges?.(hasUnsavedChanges()); };
  const warn = (e: BeforeUnloadEvent) => {
    if (!leaving) e.preventDefault();
  };
  addEventListener('beforeunload', warn);
  return () => { unsaved.delete(id); removeEventListener('beforeunload', warn); };
}

/**
 * 구글 로그인 링크(<a href=".../auth/oauth/google">)의 onClick에 붙인다.
 * 웹은 링크 그대로 떠나게 두고(가운데 클릭·주소 복사 같은 링크 동작 유지), 데스크톱 앱에서만 startOAuth로 돌린다
 */
export function oauthLinkClick(e: { preventDefault: () => void; currentTarget: HTMLAnchorElement }) {
  if (!isDesktop()) return;
  e.preventDefault();
  void startOAuth(e.currentTarget.href).catch(reportPlatformError);
}

/** 새 창 링크도 Electron에서는 기본 브라우저로 보내고, 실패는 앱 안에서 안내한다. */
export function externalLinkClick(e: { preventDefault: () => void; currentTarget: HTMLAnchorElement }) {
  if (!isDesktop()) return;
  e.preventDefault();
  void openExternal(e.currentTarget.href).catch(reportPlatformError);
}

export function downloadLinkClick(name: string) {
  return (e: { preventDefault: () => void; currentTarget: HTMLAnchorElement }) => {
    if (!isDesktop()) return;
    e.preventDefault();
    void download(e.currentTarget.href, name).catch(reportPlatformError);
  };
}
