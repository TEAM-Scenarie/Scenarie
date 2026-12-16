import { useEffect, useRef, type ReactNode } from 'react';
import { Dialog, I, IconButton } from './ui';

/**
 * 사진 크게 보기: 창 안에서 이전·다음과 n/N으로 넘겨 본다 (공유 링크 화면과 납품 카드가 같이 쓴다).
 * 새 탭으로 원본을 열면 수십 장을 볼 때 탭이 쌓이고, 팝업이 막히면 지금 탭이 원본으로 넘어가 보던 화면을 잃는다.
 * 사진(children)과 원본 열기(extra)는 부르는 쪽이 그린다: 공유 화면은 받은 주소를, 납품은 누를 때 받는 서명 URL을 쓴다.
 * at = 사진 묶음 안의 번호 (null = 닫힘). 파일 id가 아니라 번호로 두어 ←→로 바로 옆 사진을 고른다
 */
export function PhotoViewer({
  at,
  count,
  title,
  onAt,
  extra,
  children,
}: {
  at: number | null;
  count: number;
  title: string;
  onAt: (i: number | null) => void;
  extra?: ReactNode;
  children: ReactNode;
}) {
  // ←→로 앞뒤 사진: Dialog 안의 포커스가 '닫기' 단추에 있어도 받도록 창 전체에서 듣는다 (열려 있을 때만)
  useEffect(() => {
    if (at === null) return;
    const onKey = (e: KeyboardEvent) => {
      // Alt+←(뒤로 가기)·Ctrl/Meta 조합은 브라우저 몫이다: 막고 사진을 넘기면 뒤로 가려던 사람이 갇힌다
      if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
      const next = e.key === 'ArrowLeft' ? at - 1 : e.key === 'ArrowRight' ? at + 1 : null;
      if (next === null || next < 0 || next >= count) return;
      e.preventDefault();
      onAt(next);
    };
    addEventListener('keydown', onKey);
    return () => removeEventListener('keydown', onKey);
  }, [at, count, onAt]);

  const open = at !== null && at < count;
  // 휴대폰: 사진을 옆으로 밀어 넘긴다 (작은 ‹ › 단추만 있으면 엄지로 맞히기 어렵다). 세로로 더 움직였으면 화면 스크롤로 본다
  const touch = useRef<{ x: number; y: number } | null>(null);
  const swipe = {
    // 두 손가락(핀치 확대)이면 넘기기를 취소한다: 먼저 뗀 손가락과 첫 손가락 시작점을 비교해 사진이 넘어가 버린다
    onTouchStart: (e: React.TouchEvent) =>
      (touch.current = e.touches.length > 1 ? null : { x: e.touches[0].clientX, y: e.touches[0].clientY }),
    onTouchEnd: (e: React.TouchEvent) => {
      const s = touch.current;
      touch.current = null;
      if (!s || at === null) return;
      const dx = e.changedTouches[0].clientX - s.x;
      const dy = e.changedTouches[0].clientY - s.y;
      if (Math.abs(dx) < 50 || Math.abs(dx) < Math.abs(dy)) return;
      const next = dx < 0 ? at + 1 : at - 1;
      if (next >= 0 && next < count) onAt(next);
    },
  };
  return (
    <Dialog open={open} title={title} onClose={() => onAt(null)}>
      {open && (
        <div className="shared-viewer" {...swipe}>
          {children}
          <div className="shared-viewer__bar">
            {/* 끝에 닿아도 disabled 대신 aria-disabled: 방금 누른 단추가 disabled가 되면 포커스가 dialog 밖 body로 떨어져
                스크린리더가 자리를 잃고 다음 Tab이 dialog 처음부터 돈다. 포커스는 그대로 두고 누름만 범위 안에서 무시한다 */}
            <IconButton icon={I.chevronLeft} label="이전 사진" aria-disabled={at === 0} onClick={() => at > 0 && onAt(at - 1)} />
            <span aria-live="polite">
              {at + 1}/{count}
            </span>
            <IconButton icon={I.chevronRight} label="다음 사진" aria-disabled={at === count - 1} onClick={() => at < count - 1 && onAt(at + 1)} />
            {extra}
          </div>
        </div>
      )}
    </Dialog>
  );
}
