// preload는 이 좁은 계약만 노출한다. ipcRenderer/파일 경로/임의 채널은 renderer에 주지 않는다.
export type DesktopDownload =
  | { kind: 'url'; url: string; name: string }
  | { kind: 'bytes'; bytes: Uint8Array; name: string; mimeType: string };

export type DesktopBridge = {
  version: 1;
  openExternal: (url: string) => Promise<void>;
  download: (request: DesktopDownload) => Promise<'saved' | 'cancelled'>;
  copyText: (text: string) => Promise<void>;
  /** 외부 브라우저 인증 후 단회 티켓 교환으로 이 앱의 세션까지 연결하는 host가 제공한다. */
  startOAuth?: (url: string) => Promise<void>;
  setUnsavedChanges?: (dirty: boolean) => void;
  onCloseRequested?: (listener: (requestId: string) => void) => () => void;
  finishClose?: (requestId: string, discard: boolean) => Promise<void>;
  /** main에서 신뢰한 deep link를 내부 경로로 변환한 뒤 전달한다. 토큰/외부 URL을 그대로 넘기지 않는다. */
  onNavigate?: (listener: (path: string) => void) => () => void;
};

export function externalAddress(raw: string, base: string): string {
  const url = new URL(raw, base);
  if (!['https:', 'http:', 'mailto:', 'tel:'].includes(url.protocol) || url.username || url.password) throw new Error('허용되지 않은 외부 주소');
  return url.href;
}

export function publicOrigin(raw: string): string {
  const url = new URL(raw);
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) throw new Error('공개 웹 주소가 필요함');
  return url.origin;
}

export function downloadName(raw: string): string {
  // 제어 문자와 Windows 파일명 예약 문자를 제거한다.
  // eslint-disable-next-line no-control-regex
  const name = raw.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').replace(/[. ]+$/, '').slice(0, 180);
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)) return `_${name}`;
  return name && name !== '.' && name !== '..' ? name : 'scenarie-download';
}

export function internalDesktopPath(raw: string): boolean {
  // eslint-disable-next-line no-control-regex
  return raw.startsWith('/') && !raw.startsWith('//') && !/[\\\u0000-\u0020]/.test(raw) && !raw.startsWith('/oauth/');
}
