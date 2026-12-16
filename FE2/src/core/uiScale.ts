// 해상도 비례 배율: FHD(1920×1080)에서 맞춘 배치를 QHD·4K에서도 같은 모양으로 키운다.
// 화면 폭·높이 중 작은 쪽 비율을 쓴다 (울트라와이드 3440×1440은 높이 기준 1.33배). FHD 이하는 1배 그대로 두고 기존 반응형 규칙이 맡는다.
// 글자 크기 설정(data-text)은 rem이라 이 배율 위에 곱해진다.
// Windows 배율(150%·200%)을 켠 4K는 브라우저가 이미 1920 근처 폭으로 알려 주므로 이 배율은 1에 가깝게 남는다 (두 번 키우지 않는다).
const BASE_W = 1920;
const BASE_H = 1080;
const MAX = 2;

export const scaleFor = (w: number, h: number) => Math.min(MAX, Math.max(1, Math.min(w / BASE_W, h / BASE_H)));

export function startUiScale() {
  const apply = () => {
    // html의 CSS zoom은 innerWidth·innerHeight를 바꾸지 않는다 (창 크기 그대로) → 그대로 나눈다
    const s = scaleFor(innerWidth, innerHeight);
    const z = Math.round(s * 1000) / 1000;
    document.documentElement.style.zoom = z === 1 ? '' : String(z);
    // vh·vw는 zoom이 걸려도 줄지 않아 100dvh 상자가 화면보다 z배 커진다: CSS가 이 값으로 나눈다 (calc(100dvh / var(--ui-zoom)))
    document.documentElement.style.setProperty('--ui-zoom', String(z));
  };
  apply();
  addEventListener('resize', apply);
}

/**
 * 지금 배율. html에 zoom이 걸리면 getBoundingClientRect·innerWidth는 확대된 화면 좌표이고,
 * style.left·top과 offsetWidth는 확대 전 CSS px이다. 좌표로 위치를 적는 곳(말풍선·프로필 카드·fixed 메뉴)은
 * 크기에 이 값을 곱해 계산하고, 적을 때 나눈다
 */
export const uiZoom = () => Number(document.documentElement.style.zoom) || 1;
