// 사진 올리기 전 위치 고르기 (프로필 사진·카드 배경). 틀 안에서 사진을 끌어 옮기고 크기를 키워, 보일 부분만 잘라 올린다.
// [왜 브라우저에서 자르나?] 서버는 받은 사진을 그대로 저장하고 화면은 가운데 기준으로 채운다(object-fit: cover).
//   위치 값을 따로 저장하면 사진이 보이는 모든 곳(이름 옆 동그라미·프로필 카드·팀원 목록)이 그 값을 알아야 한다.
//   잘라서 올리면 어디서나 그대로 보이고 서버도 바꿀 필요가 없다. 덤으로 큰 원본 대신 작은 사진이 올라간다
import { useEffect, useRef, useState, type PointerEvent as RPointerEvent } from 'react';
import { Dialog, ErrorLine, Icon } from './ui';
import { I } from './icons';

type Props = {
  file: File | null;
  /** 가로 ÷ 세로 (배경 3, 프로필 1) */
  aspect: number;
  /** 동그라미로 보여 줄지 (프로필 사진) */
  round?: boolean;
  /** 잘라 낼 사진의 가로 픽셀 */
  outWidth: number;
  title: string;
  onCancel: () => void;
  onDone: (blob: Blob) => void;
};

export function PhotoCrop({ file, aspect, round = false, outWidth, title, onCancel, onDone }: Props) {
  // 읽은 그림은 어느 파일의 것인지와 함께 둔다: 새 파일을 고르면 그 파일이 읽히기 전까지 이전 그림을 쓰지 않게 (#13-1 — 예전엔
  // 이전 사진이 보이고 저장 단추도 켜져 있어 누르면 이전 사진이 다시 올라갔다). 열 수 없는 파일은 failed로 안내한다
  const [loaded, setLoaded] = useState<{ file: File; img: HTMLImageElement | null; failed: boolean } | null>(null);
  const img = loaded && loaded.file === file ? loaded.img : null;
  const failed = !!loaded && loaded.file === file && loaded.failed;
  const [zoom, setZoom] = useState(1);
  const [off, setOff] = useState({ x: 0, y: 0 });
  const [frameW, setFrameW] = useState(0);
  // 한 번이라도 옮기거나 키우면 '끌어서 옮기기' 안내를 걷는다 (처음 보는 사람에게만 필요)
  const [touched, setTouched] = useState(false);
  const frame = useRef<HTMLDivElement>(null);
  const drag = useRef<{ x: number; y: number; ox: number; oy: number } | null>(null);

  // 파일 → 그림. 새 파일마다 위치·크기를 처음으로
  useEffect(() => {
    if (!file) return;
    const url = URL.createObjectURL(file);
    const i = new Image();
    i.onload = () => {
      setLoaded({ file, img: i, failed: false });
      setZoom(1);
      setOff({ x: 0, y: 0 });
      setTouched(false);
    };
    // 브라우저가 못 여는 형식(예: '모든 파일'로 고른 HEIC)은 빈 칸만 보이던 것을 안내로
    i.onerror = () => setLoaded({ file, img: null, failed: true });
    i.src = url;
    return () => URL.revokeObjectURL(url);
  }, [file]);

  // 틀 폭은 화면 폭에 따라 달라서 잰다 (좁은 화면에서는 틀도 좁다)
  useEffect(() => {
    const el = frame.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setFrameW(el.clientWidth));
    ro.observe(el);
    return () => ro.disconnect();
  }, [img]);

  // 휠로 확대·축소. React onWheel은 passive라 페이지 스크롤을 못 막아 직접 붙인다
  useEffect(() => {
    const el = frame.current;
    if (!el) return;
    const on = (e: WheelEvent) => {
      e.preventDefault();
      setTouched(true);
      setZoom((z) => zoomTo(z - e.deltaY * 0.002));
    };
    el.addEventListener('wheel', on, { passive: false });
    return () => el.removeEventListener('wheel', on);
  }, [img]);

  const fw = frameW;
  const fh = fw / aspect;
  // 틀을 빈틈없이 덮는 가장 작은 배율 × 사용자가 키운 만큼
  const s = img && fw ? Math.max(fw / img.naturalWidth, fh / img.naturalHeight) * zoom : 1;
  const dw = img ? img.naturalWidth * s : 0;
  const dh = img ? img.naturalHeight * s : 0;
  // 사진 가장자리가 틀 안으로 들어오지 않게 옮길 수 있는 만큼만
  const clamp = (o: { x: number; y: number }) => ({
    x: Math.max(-(dw - fw) / 2, Math.min((dw - fw) / 2, o.x)),
    y: Math.max(-(dh - fh) / 2, Math.min((dh - fh) / 2, o.y)),
  });
  const pos = clamp(off);

  const down = (e: RPointerEvent<HTMLDivElement>) => {
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { x: e.clientX, y: e.clientY, ox: pos.x, oy: pos.y };
    setTouched(true);
  };
  const move = (e: RPointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (d) setOff(clamp({ x: d.ox + e.clientX - d.x, y: d.oy + e.clientY - d.y }));
  };

  const save = () => {
    if (!img || !fw) return;
    const sx = ((dw - fw) / 2 - pos.x) / s;
    const sy = ((dh - fh) / 2 - pos.y) / s;
    const c = document.createElement('canvas');
    c.width = outWidth;
    c.height = Math.round(outWidth / aspect);
    c.getContext('2d')!.drawImage(img, sx, sy, fw / s, fh / s, 0, 0, c.width, c.height);
    // JPEG에는 투명이 없어 투명 PNG의 빈 곳이 검게 칠해졌다 (#13-2, HTML 표준: 알파 없는 형식은 검정 위에 합성).
    // 투명일 수 있는 원본(PNG·WebP)은 투명을 지키는 WebP로, 사진(JPEG 등)은 그대로 JPEG로 저장한다
    const keepAlpha = file?.type === 'image/png' || file?.type === 'image/webp';
    c.toBlob((b) => b && onDone(b), keepAlpha ? 'image/webp' : 'image/jpeg', 0.9);
  };

  return (
    <Dialog open={!!file} title={title} onClose={onCancel}>
      <div className="stack-sm">
        <div
          ref={frame}
          className={round ? 'photo-crop photo-crop--round' : 'photo-crop'}
          style={{ aspectRatio: String(aspect) }}
          onPointerDown={down}
          onPointerMove={move}
          onPointerUp={() => (drag.current = null)}
          onPointerCancel={() => (drag.current = null)}
          // 키보드로도 옮긴다 (화살표 10px)
          tabIndex={0}
          role="img"
          aria-label="사진 위치. 끌거나 화살표 키로 옮겨요"
          onKeyDown={(e) => {
            const k = { ArrowLeft: [10, 0], ArrowRight: [-10, 0], ArrowUp: [0, 10], ArrowDown: [0, -10] }[e.key];
            if (!k) return;
            e.preventDefault();
            setTouched(true);
            setOff(clamp({ x: pos.x + k[0], y: pos.y + k[1] }));
          }}
        >
          {img && (
            <img
              src={img.src}
              alt=""
              draggable={false}
              style={{ width: dw, height: dh, left: (fw - dw) / 2 + pos.x, top: (fh - dh) / 2 + pos.y }}
            />
          )}
          {img && !touched && (
            <span className="photo-crop__hint" aria-hidden="true">
              <Icon d={I.swap} />
              끌어서 옮기기 · 휠로 확대
            </span>
          )}
        </div>
        <div className="photo-crop__zoom">
          <button type="button" className="icon-btn" aria-label="축소" title="축소" disabled={!img || zoom <= 1} onClick={() => setZoom(zoomTo(zoom - 0.25))}>
            <Icon d={I.minus} />
          </button>
          <input type="range" aria-label="사진 크기" min={1} max={3} step={0.01} value={zoom} disabled={!img} onChange={(e) => (setTouched(true), setZoom(Number(e.target.value)))} />
          <button type="button" className="icon-btn" aria-label="확대" title="확대" disabled={!img || zoom >= 3} onClick={() => setZoom(zoomTo(zoom + 0.25))}>
            <Icon d={I.plus} />
          </button>
          <button type="button" className="icon-btn" aria-label="처음 위치로" title="처음 위치로" disabled={!img || (zoom === 1 && pos.x === 0 && pos.y === 0)} onClick={() => (setZoom(1), setOff({ x: 0, y: 0 }))}>
            <Icon d={I.undo} />
          </button>
        </div>
        {failed && <ErrorLine text="이 사진을 열 수 없어요. JPG·PNG·WebP 사진을 골라 주세요." />}
        <div className="actions">
          <button type="button" className="btn btn--quiet" onClick={onCancel}>
            취소
          </button>
          <button type="button" className="btn" disabled={!img} onClick={save}>
            이 위치로 저장
          </button>
        </div>
      </div>
    </Dialog>
  );
}

// 확대 배율은 1(틀을 딱 덮음)~3배
const zoomTo = (z: number) => Math.min(3, Math.max(1, z));
