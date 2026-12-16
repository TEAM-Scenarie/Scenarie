// 앱 전체 말풍선: data-tip="글자"가 붙은 요소에 마우스를 올리거나 키보드로 오면, 하나뿐인 말풍선 상자를 그 옆에 띄운다.
// [예전 방식의 문제] CSS [data-tip]::after는 단추 안에 그려져서, 단추를 감싼 칸에 overflow가 있으면 잘렸다
//   (쪽지 창 연필 단추 위 흰 띠, 친구 줄 ⋯ 말풍선, 표 끝 단추, 사이드바 서랍). 칸마다 left/right/top을 덮어쓰는 규칙이 계속 늘었다.
// [지금 방식] 말풍선은 body에 하나만 두고 popover="manual"로 '최상위 층(top layer)'에 띄운다.
//   - top layer라서 열린 <dialog>(쪽지 창 등) 위에도 뜨고, 어떤 칸의 overflow에도 잘리지 않는다
//   - 자리는 단추의 화면 위치로 계산한다(tipPlace.ts): 위가 기본, 모자라면 아래, 가로는 화면 안으로 밀어 넣는다
//   - CSS 앵커 위치 지정(anchor positioning)은 Firefox가 아직 받쳐 주지 않아 쓰지 않는다 (modern-web-guidance의
//     position-aware-tooltips는 앵커 위치 지정 + popover를 권하지만, 사용자가 Firefox라 같은 결과를 내는 계산 쪽을 택했다)
//   - popover를 모르는 브라우저는 position: fixed + 높은 z-index로 같은 자리에 띄운다 (열린 모달 dialog 아래에 깔릴 수 있다)
// 호출하는 쪽은 그대로 data-tip만 붙이면 된다. 글자를 보이는 단추처럼 말풍선이 필요 없는 곳은 CSS에서 `--tip-off: 1`로 끈다
import { placeTip, type Side } from './tipPlace';
import { uiZoom } from './uiScale';

const HOVER_DELAY = 120; // 마우스가 스쳐 지나갈 때마다 깜빡이지 않게
let installed = false;

export function installTooltips(): void {
  if (installed || typeof document === 'undefined') return;
  installed = true;

  const tip = document.createElement('div');
  tip.className = 'app-tip';
  // 단추에는 이미 같은 글자의 aria-label이 있다: 화면 읽기가 같은 말을 두 번 읽지 않게 숨긴다
  tip.setAttribute('aria-hidden', 'true');
  const canPopover = typeof tip.showPopover === 'function';
  if (canPopover) tip.setAttribute('popover', 'manual');
  document.body.append(tip);

  let owner: HTMLElement | null = null;
  let timer: number | undefined;

  const hide = () => {
    window.clearTimeout(timer);
    owner = null;
    tip.removeAttribute('data-on');
    if (canPopover && tip.matches(':popover-open')) tip.hidePopover();
  };

  // 말풍선을 띄우지 않을 요소: 꺼진 단추(:disabled), CSS로 끈 곳(--tip-off: 1, 예: 글자가 이미 보이는 단추).
  // 잠긴 탭(aria-disabled 줄)은 이유를 말풍선으로 보여 줘야 해서 :disabled만 본다
  const silent = (el: HTMLElement) => el.matches(':disabled') || getComputedStyle(el).getPropertyValue('--tip-off').trim() === '1';

  // 접힌 사이드바는 아이콘만 세로로 서 있어 말풍선을 오른쪽에, 화면 맨 위 막대는 아래에 띄운다
  const preferOf = (el: HTMLElement): Side => (el.closest('.side[data-mini]') ? 'right' : el.closest('.mobilebar') ? 'bottom' : 'top');

  const show = (el: HTMLElement) => {
    const text = el.dataset.tip;
    if (!text || silent(el)) return hide();
    owner = el;
    tip.textContent = text;
    // 다른 dialog가 그 뒤에 열렸을 수 있다: 매번 다시 열어 최상위 층의 맨 위로 올린다
    if (canPopover) {
      if (tip.matches(':popover-open')) tip.hidePopover();
      tip.showPopover();
    }
    const r = el.getBoundingClientRect();
    const z = uiZoom(); // 해상도 배율 (core/uiScale.ts): 화면 좌표로 계산하고 CSS px로 적는다
    const { x, y, side } = placeTip(
      { left: r.left, top: r.top, width: r.width, height: r.height },
      { width: tip.offsetWidth * z, height: tip.offsetHeight * z },
      { width: document.documentElement.clientWidth, height: window.innerHeight },
      preferOf(el),
    );
    tip.style.left = `${Math.round(x / z)}px`;
    tip.style.top = `${Math.round(y / z)}px`;
    tip.dataset.side = side;
    tip.setAttribute('data-on', '');
  };

  const target = (e: Event) => (e.target instanceof Element ? e.target.closest<HTMLElement>('[data-tip]') : null);

  document.addEventListener('pointerover', (e) => {
    // 터치는 누른 뒤에도 hover가 남아 말풍선이 계속 떠 있었다: 마우스·펜만
    if (e.pointerType === 'touch') return;
    const el = target(e);
    if (!el || el === owner) return;
    window.clearTimeout(timer);
    timer = window.setTimeout(() => el.isConnected && show(el), HOVER_DELAY);
  });
  document.addEventListener('pointerout', (e) => {
    const el = target(e);
    if (!el) return;
    if (e.relatedTarget instanceof Node && el.contains(e.relatedTarget)) return; // 단추 안의 아이콘으로 옮겨 간 것
    if (el === owner || owner === null) hide();
  });
  // 키보드로 왔을 때만 (마우스로 눌러 생긴 포커스에는 띄우지 않는다)
  document.addEventListener('focusin', (e) => {
    const el = target(e);
    if (el && el.matches(':focus-visible')) show(el);
  });
  document.addEventListener('focusout', (e) => {
    if (target(e) === owner) hide();
  });
  document.addEventListener('pointerdown', hide, true);
  document.addEventListener('keydown', (e) => e.key === 'Escape' && hide(), true);
  // 스크롤하면 단추가 움직여 말풍선이 엉뚱한 곳에 남는다: 숨긴다 (다시 올리면 새 자리로 뜬다)
  window.addEventListener('scroll', hide, true);
  window.addEventListener('resize', hide);
  window.addEventListener('blur', hide);
}
