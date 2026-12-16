import { useEffect, useRef, useState } from 'react';
import { internalDesktopPath } from './desktopBridge';
import { go } from './router';
import { hasUnsavedChanges, PLATFORM_ERROR_EVENT, reportPlatformError } from './platform';
import { ConfirmDialog, Dialog, type ConfirmAsk } from './ui';

/** Electron 이벤트는 이 경계에서만 UI/라우터에 연결한다. 웹에서도 네이티브 기능 오류를 표시한다. */
export function DesktopHost() {
  const [error, setError] = useState('');
  const [ask, setAsk] = useState<ConfirmAsk | null>(null);
  const pending = useRef<string | null>(null);
  useEffect(() => {
    const onError = (event: Event) => setError(String((event as CustomEvent<string>).detail));
    addEventListener(PLATFORM_ERROR_EVENT, onError);
    const bridge = window.scenarieDesktop;
    const answer = async (id: string, discard: boolean) => {
      if (pending.current !== id) return;
      pending.current = null;
      setAsk(null);
      try { await bridge?.finishClose?.(id, discard); } catch (e) { reportPlatformError(e); }
    };
    const stopClose = bridge?.finishClose && bridge.onCloseRequested?.(id => {
      if (typeof id !== 'string' || !id || id.length > 128 || pending.current) return;
      pending.current = id;
      if (!hasUnsavedChanges()) { void answer(id, true); return; }
      setAsk({ title: '저장하지 않고 앱을 닫을까요?', question: '작성 중인 내용은 사라져요. 계속 작성하려면 취소를 눌러 주세요.', confirmLabel: '버리고 닫기', onConfirm: () => answer(id, true) });
    });
    const stopNavigate = bridge?.onNavigate?.(to => {
      if (typeof to !== 'string' || !internalDesktopPath(to)) return;
      go(to);
    });
    return () => {
      removeEventListener(PLATFORM_ERROR_EVENT, onError);
      stopClose?.();
      stopNavigate?.();
    };
  }, []);
  const cancelClose = () => {
    const id = pending.current;
    pending.current = null;
    setAsk(null);
    if (id) void window.scenarieDesktop?.finishClose?.(id, false).catch(reportPlatformError);
  };
  return <>
    <ConfirmDialog ask={ask} onClose={cancelClose} />
    <Dialog open={!!error} title="작업을 완료하지 못했어요" onClose={() => setError('')}><p>{error}</p></Dialog>
  </>;
}
