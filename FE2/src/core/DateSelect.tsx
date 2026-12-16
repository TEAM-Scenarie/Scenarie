// 날짜 고르기: 칸을 누르면 바로 아래에 달력이 열리고, 날짜를 한 번 누르면 끝난다.
// 왜 네이티브 date 입력이 아닌가: 브라우저·OS마다 모양과 조작이 달라(휴대폰은 휠, 데스크톱은 숫자칸) 헷갈리고,
//   '안 정함'으로 되돌리는 길이 잘 보이지 않는다. 예전 연·월·일 드롭다운 셋은 한 날짜에 세 번 골라야 해서 번거로웠다.
// 마감은 대개 '이번 주 금요일'·'다음 주' 같은 가까운 날이라 달력 아래에 빠른 선택을 둔다.
// 값은 'YYYY-MM-DD' 또는 ''(정하지 않음)
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { I, Icon, IconButton } from './ui';
import { uiZoom } from './uiScale';

const pad = (n: number) => String(n).padStart(2, '0');
const iso = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const fromIso = (v: string) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
  return m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : null;
};
const addDays = (d: Date, n: number) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
const DOW = '일월화수목금토';

/** 보이는 글: 11월 28일 (금) · D-3 */
function shown(v: string) {
  const d = fromIso(v);
  if (!d) return '';
  const today = new Date();
  const days = Math.round((d.getTime() - new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime()) / 86400000);
  const rel = days === 0 ? '오늘' : days === 1 ? '내일' : days > 0 ? `D-${days}` : `${-days}일 지남`;
  const year = d.getFullYear() !== today.getFullYear() ? `${d.getFullYear()}년 ` : '';
  return `${year}${d.getMonth() + 1}월 ${d.getDate()}일 (${DOW[d.getDay()]}) · ${rel}`;
}

/** 빠른 선택: 다가오는 금요일 (오늘이 금요일이면 오늘), 그다음 금요일 */
function quick() {
  const t = new Date();
  const today = new Date(t.getFullYear(), t.getMonth(), t.getDate());
  const fri = addDays(today, (5 - today.getDay() + 7) % 7);
  return [
    { label: '오늘', v: iso(today) },
    { label: '내일', v: iso(addDays(today, 1)) },
    { label: '이번 주 금요일', v: iso(fri) },
    { label: '다음 주 금요일', v: iso(addDays(fri, 7)) },
    { label: '2주 뒤', v: iso(addDays(today, 14)) },
  ];
}

export function DateSelect({ label, value, onChange }: { label: string; value: string; onChange: (v: string) => void }) {
  const [open, setOpen] = useState(false);
  const picked = fromIso(value);
  const [month, setMonth] = useState(() => {
    const d = picked ?? new Date();
    return new Date(d.getFullYear(), d.getMonth(), 1);
  });
  // 머리의 '2026년'·'11월'을 누르면 날짜 칸 대신 연도(12개씩)·달(12개) 고르기 칸이 된다: 먼 날짜를 달마다 넘기지 않게
  const [view, setView] = useState<'days' | 'years' | 'months'>('days');
  const wrap = useRef<HTMLDivElement>(null);
  const pop = useRef<HTMLDivElement>(null);
  const id = useId();

  // 달력은 화면 맨 위 층(popover)에 띄운다: 흐름 안에 열면 페이지·창이 길어져 스크롤이 생겼다.
  // 칸 바로 아래에 두고, 아래 공간이 모자라면 칸 위로 연다 (좌표는 화면 배율 기준 → CSS px로 적는다)
  useLayoutEffect(() => {
    const el = pop.current;
    const box = wrap.current?.querySelector('.date-select__box');
    if (!open || !el || !box) return;
    if (typeof el.showPopover === 'function' && !el.matches(':popover-open')) el.showPopover();
    const z = uiZoom();
    const r = box.getBoundingClientRect();
    const h = el.offsetHeight * z;
    const w = el.offsetWidth * z;
    const below = r.bottom + 4 + h <= innerHeight - 8;
    const top = below ? r.bottom + 4 : Math.max(8, r.top - 4 - h);
    const left = Math.min(r.left, innerWidth - w - 8);
    el.style.top = `${top / z}px`;
    el.style.left = `${Math.max(8, left) / z}px`;
  }, [open, month, view]);

  // 열 때마다 고른 날의 달(없으면 이번 달)을 보여 준다
  const toggle = () => {
    if (!open) {
      const d = picked ?? new Date();
      setMonth(new Date(d.getFullYear(), d.getMonth(), 1));
      setView('days');
    }
    setOpen(!open);
  };
  const pick = (v: string) => {
    onChange(v);
    setOpen(false);
  };

  // 바깥을 누르거나 Esc면 닫는다 (Esc는 떠 있는 창까지 닫지 않게 여기서 멈춘다)
  useEffect(() => {
    if (!open) return;
    const down = (e: PointerEvent) => !wrap.current?.contains(e.target as Node) && setOpen(false);
    const key = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
    };
    addEventListener('pointerdown', down);
    wrap.current?.addEventListener('keydown', key);
    const el = wrap.current;
    return () => {
      removeEventListener('pointerdown', down);
      el?.removeEventListener('keydown', key);
    };
  }, [open]);

  // 달력 칸: 월요일 시작 6주
  const first = new Date(month.getFullYear(), month.getMonth(), 1);
  const start = addDays(first, -((first.getDay() + 6) % 7));
  const cells = Array.from({ length: 42 }, (_, i) => addDays(start, i));
  const weeks = cells[35].getMonth() === month.getMonth() ? 6 : 5;
  const todayIso = iso(new Date());
  const yearStart = month.getFullYear() - 4; // 연도 칸 12개: 보던 해의 4년 앞부터 (마감일은 대개 앞날이라 뒤쪽을 더 보인다)
  const shift = (n: number) =>
    setMonth(view === 'years' ? new Date(month.getFullYear() + n * 12, month.getMonth(), 1) : view === 'months' ? new Date(month.getFullYear() + n, month.getMonth(), 1) : new Date(month.getFullYear(), month.getMonth() + n, 1));
  const unit = view === 'years' ? '12년' : view === 'months' ? '해' : '달';

  return (
    <div className="field date-select" ref={wrap}>
      <span className="field__label" id={`${id}-label`}>{label}</span>
      <div className="input date-select__box">
        <button type="button" className="date-select__open" aria-labelledby={`${id}-label`} aria-expanded={open} aria-haspopup="dialog" onClick={toggle}>
          <Icon d={I.calendar} />
          <span className={value ? '' : 'date-select__empty'}>{value ? shown(value) : '정하지 않음'}</span>
        </button>
        {value && (
          <button type="button" className="date-select__clear" aria-label={`${label} 지우기`} onClick={() => onChange('')}>
            ×
          </button>
        )}
      </div>
      {open && (
        <div className="date-pop" ref={pop} popover="manual" role="dialog" aria-label={`${label} 고르기`}>
          <div className="date-pop__head">
            <IconButton icon={I.chevronLeft} label={`이전 ${unit}`} onClick={() => shift(-1)} />
            <span className="date-pop__title">
              <button type="button" className="date-pop__pick" aria-pressed={view === 'years'} onClick={() => setView(view === 'years' ? 'days' : 'years')}>
                {view === 'years' ? `${yearStart}~${yearStart + 11}년` : `${month.getFullYear()}년`}
              </button>
              {view !== 'years' && (
                <button type="button" className="date-pop__pick" aria-pressed={view === 'months'} onClick={() => setView(view === 'months' ? 'days' : 'months')}>
                  {month.getMonth() + 1}월
                </button>
              )}
            </span>
            <IconButton icon={I.chevronRight} label={`다음 ${unit}`} onClick={() => shift(1)} />
          </div>
          {view === 'years' && (
            <div className="date-pop__cells">
              {Array.from({ length: 12 }, (_, i) => yearStart + i).map((y) => (
                <button
                  key={y}
                  type="button"
                  className={['date-pop__day', y === new Date().getFullYear() && 'is-today', y === month.getFullYear() && 'is-on'].filter(Boolean).join(' ')}
                  aria-pressed={y === month.getFullYear()}
                  onClick={() => (setMonth(new Date(y, month.getMonth(), 1)), setView('months'))}
                >
                  {y}
                </button>
              ))}
            </div>
          )}
          {view === 'months' && (
            <div className="date-pop__cells">
              {Array.from({ length: 12 }, (_, m) => m).map((m) => {
                const now = new Date();
                return (
                  <button
                    key={m}
                    type="button"
                    className={['date-pop__day', m === now.getMonth() && month.getFullYear() === now.getFullYear() && 'is-today', m === month.getMonth() && 'is-on'].filter(Boolean).join(' ')}
                    aria-pressed={m === month.getMonth()}
                    onClick={() => (setMonth(new Date(month.getFullYear(), m, 1)), setView('days'))}
                  >
                    {m + 1}월
                  </button>
                );
              })}
            </div>
          )}
          {view === 'days' && (
          <div className="date-pop__grid" role="grid">
            {'월화수목금토일'.split('').map((d) => (
              <span key={d} className="date-pop__dow" aria-hidden="true">{d}</span>
            ))}
            {cells.slice(0, weeks * 7).map((d) => {
              const v = iso(d);
              const cls = ['date-pop__day', d.getMonth() !== month.getMonth() && 'is-out', v === todayIso && 'is-today', v === value && 'is-on'].filter(Boolean).join(' ');
              return (
                <button key={v} type="button" className={cls} aria-pressed={v === value} aria-label={`${d.getMonth() + 1}월 ${d.getDate()}일 ${DOW[d.getDay()]}요일`} onClick={() => pick(v)}>
                  {d.getDate()}
                </button>
              );
            })}
          </div>
          )}
          <div className="date-pop__quick">
            {quick().map((q) => (
              <button key={q.label} type="button" className={q.v === value ? 'chip is-on' : 'chip'} onClick={() => pick(q.v)}>
                {q.label}
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
