// 말풍선(data-tip) 자리 계산 (순수 함수, tipPlace.test.ts).
// 단추의 화면 위치(getBoundingClientRect)와 말풍선 크기로 어디에 띄울지 정한다:
//   1) 원하는 쪽(보통 위, 접힌 사이드바는 오른쪽)에 자리가 있으면 그쪽
//   2) 없으면 반대쪽으로 뒤집는다 (위↔아래, 오른쪽↔왼쪽)
//   3) 가로·세로로 화면 가장자리(MARGIN) 안으로 밀어 넣는다 — 절대 화면 밖으로 잘리지 않게
// [왜 CSS ::after가 아니라 계산인가] ::after는 단추를 감싼 칸의 overflow에 잘렸다(쪽지 창·표 끝·사이드바 서랍).
//   CSS 앵커 위치 지정(anchor positioning)은 Firefox가 아직 받쳐 주지 않아, 모든 브라우저에서 같은 결과가 나오게 직접 계산한다

export type Side = 'top' | 'bottom' | 'left' | 'right';
export type Rect = { left: number; top: number; width: number; height: number };
export type Size = { width: number; height: number };

const GAP = 6; // 단추와 말풍선 사이
const MARGIN = 8; // 화면 가장자리와 말풍선 사이

const clamp = (v: number, min: number, max: number) => Math.max(min, Math.min(v, Math.max(min, max)));

/** 말풍선의 왼쪽 위 좌표(화면 기준)와 실제로 쓴 쪽 */
export function placeTip(anchor: Rect, tip: Size, view: Size, prefer: Side = 'top'): { x: number; y: number; side: Side } {
  const fits: Record<Side, boolean> = {
    top: anchor.top - GAP - tip.height >= MARGIN,
    bottom: anchor.top + anchor.height + GAP + tip.height <= view.height - MARGIN,
    left: anchor.left - GAP - tip.width >= MARGIN,
    right: anchor.left + anchor.width + GAP + tip.width <= view.width - MARGIN,
  };
  const flip: Record<Side, Side> = { top: 'bottom', bottom: 'top', left: 'right', right: 'left' };
  // 원하는 쪽 → 반대쪽 → (옆으로 띄우려다 둘 다 안 되면) 위·아래
  const side = fits[prefer] ? prefer : fits[flip[prefer]] ? flip[prefer] : fits.top ? 'top' : 'bottom';

  let x: number;
  let y: number;
  if (side === 'top' || side === 'bottom') {
    x = anchor.left + anchor.width / 2 - tip.width / 2;
    y = side === 'top' ? anchor.top - GAP - tip.height : anchor.top + anchor.height + GAP;
  } else {
    x = side === 'left' ? anchor.left - GAP - tip.width : anchor.left + anchor.width + GAP;
    y = anchor.top + anchor.height / 2 - tip.height / 2;
  }
  return {
    x: clamp(x, MARGIN, view.width - MARGIN - tip.width),
    y: clamp(y, MARGIN, view.height - MARGIN - tip.height),
    side,
  };
}
