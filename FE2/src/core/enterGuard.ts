// 폼 안 한 줄 입력칸의 Enter가 폼을 몰래 제출하는 것(HTML 'implicit submission')을 막는다.
// 돈이 드는 생성(새 시안)이나 되돌리기 어려운 저장(브리프 새 버전 → 광고주 확인 초기화)이 Enter 한 번에 나가던 문제 (#11-1·3).
// 여러 줄 칸(textarea)·단추·체크박스의 Enter는 원래 동작을 둔다. 한글 조합 중 Enter는 글자 확정이라 건드리지 않는다.
// 쓰는 법: <form onKeyDown={blockEnterSubmit}> — 제출은 단추로만
import type { KeyboardEvent } from 'react';

const TEXTISH = new Set(['text', 'search', 'email', 'number', 'tel', 'url', 'password', 'date', '']);

/** 이 Enter가 한 줄 입력칸에서 폼을 제출하는 Enter인지 (순수 판정, enterGuard.test.ts) */
export function isImplicitSubmitEnter(key: string, tagName: string, inputType: string | null, composing: boolean): boolean {
  if (key !== 'Enter' || composing) return false;
  return tagName === 'INPUT' && TEXTISH.has((inputType ?? '').toLowerCase());
}

export function blockEnterSubmit(e: KeyboardEvent<HTMLElement>) {
  const t = e.target as HTMLElement;
  if (isImplicitSubmitEnter(e.key, t.tagName, t.getAttribute('type'), e.nativeEvent.isComposing)) e.preventDefault();
}
