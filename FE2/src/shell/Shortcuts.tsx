// 키보드 단축키를 실제로 처리하는 곳 (목록·판정은 core/shortcuts.ts). 앱(로그인 뒤)과 관리자 화면이 각각 하나씩 띄운다.
//
// 처리 순서: 전역 keydown 하나 → 판정기(createMatcher)가 id를 고른다 → 여기서 바로 할 수 있는 일(주소 이동·목록 이동·
// 보내기 단추 누르기·도움말)은 직접 하고, 화면이 가진 일(프로젝트 탭, 알림 창 …)은 SHORTCUT_EVENT 신호로 넘긴다.
// 화면 쪽 처리는 두 가지 중 하나:
//   - useShortcut(id, fn): 상태를 바꿔야 하는 일 (알림 창 열기, 탭 바꾸기)
//   - data-shortcut="id" 표시: 그 단추를 누르거나(입력칸이면 커서를 옮긴다). 단추가 화면에 있을 때만 동작해서
//     "권한이 없어 단추가 안 보이면 단축키도 안 된다"가 따로 코드 없이 지켜진다 (단추와 단축키의 규칙이 한 곳)
import { useEffect, useMemo, useRef, useState } from 'react';
import { createMatcher, isTypingTarget, keyLabel, searchShortcuts, SHORTCUT_EVENT, SHORTCUTS, type Shortcut } from '../core/shortcuts';
import { go } from '../core/router';
import { openDm } from '../core/dm';
import { Dialog } from '../core/ui';

const mac = /Mac|iPhone|iPad/.test(navigator.platform);

/** 화면이 자기 단축키를 받는다. fn은 매 렌더 새 함수여도 되게 ref로 둔다 (구독을 다시 걸지 않게) */
export function useShortcut(id: string, fn: () => void) {
  const ref = useRef(fn);
  useEffect(() => {
    ref.current = fn;
  });
  useEffect(() => {
    const on = (e: Event) => {
      if ((e as CustomEvent<string>).detail !== id) return;
      e.preventDefault(); // 받았다고 알린다 (Shortcuts가 키의 기본 동작을 막을지 정한다)
      ref.current();
    };
    addEventListener(SHORTCUT_EVENT, on);
    return () => removeEventListener(SHORTCUT_EVENT, on);
  }, [id]);
}

const visible = (el: Element) => (el as HTMLElement).offsetParent !== null || getComputedStyle(el).position === 'fixed';

/** 지금 맨 위에 떠 있는 창. 쪽지 창이면 'dm', 다른 창·메뉴·알림 상자면 'layer', 없으면 'page' */
function whereNow(): 'page' | 'dm' | 'layer' {
  const dlg = [...document.querySelectorAll('dialog[open]')].at(-1);
  if (dlg) return dlg.querySelector('.dm') ? 'dm' : 'layer';
  if ([...document.querySelectorAll('[role="menu"], .bell__panel')].some(visible)) return 'layer';
  return 'page';
}

/** j/k: 지금 칸이 들어 있는 목록(data-keylist) 안에서, 없으면 본문의 첫 목록에서 다음·앞 항목으로 */
function moveInList(step: 1 | -1) {
  const active = document.activeElement as HTMLElement | null;
  const list =
    active?.closest<HTMLElement>('[data-keylist]') ??
    // 본문 목록을 먼저 (사이드바가 문서 앞쪽에 있어도): 화면에서 다루는 건 대개 본문 목록이다
    [...document.querySelectorAll<HTMLElement>('#main [data-keylist]'), ...document.querySelectorAll<HTMLElement>('[data-keylist]')].find(visible);
  if (!list) return;
  // 목록의 항목 = 그 목록에 바로 속한 링크·단추 (안쪽 ⋯ 메뉴 단추는 Shift+F10으로 연다)
  const items = [...list.querySelectorAll<HTMLElement>('a[href], button:not([disabled])')].filter(
    (el) => visible(el) && el.closest('[data-keylist]') === list && el.getAttribute('aria-haspopup') !== 'menu',
  );
  if (!items.length) return;
  const i = items.findIndex((el) => el === active || el.contains(active));
  const next = items[i < 0 ? (step === 1 ? 0 : items.length - 1) : Math.min(items.length - 1, Math.max(0, i + step))];
  next.focus();
  next.scrollIntoView({ block: 'nearest' });
}

/** Shift+F10·메뉴 키: 고른 항목 줄에 있는 ⋯ 메뉴 단추를 연다 */
function openRowMenu(): boolean {
  const active = document.activeElement as HTMLElement | null;
  if (!active || active === document.body) return false;
  for (let row: HTMLElement | null = active; row && row !== document.body; row = row.parentElement) {
    const btn = row.querySelector<HTMLElement>('[aria-haspopup="menu"]');
    if (btn && visible(btn)) {
      btn.click();
      return true;
    }
    if (row.matches('[data-keylist]')) break; // 목록 바깥의 다른 메뉴를 잘못 열지 않게
  }
  return false;
}

/** Ctrl+Enter: 맨 위 창(없으면 지금 칸이 든 폼)의 보내기 단추. 막힌(disabled) 단추면 아무것도 하지 않는다 (단추와 같은 규칙) */
function submitTop(): boolean {
  const active = document.activeElement as HTMLElement | null;
  const scope = active?.closest('form') ?? [...document.querySelectorAll('dialog[open]')].at(-1);
  if (!scope) return false;
  const btn = scope.querySelector<HTMLButtonElement>('button[type="submit"], [data-shortcut="submit"]');
  if (!btn || btn.disabled) return !!btn;
  btn.click();
  return true;
}

/** Alt+↑/↓: 사이드바 프로젝트 줄 사이를 오간다. onlyUnread면 빨간(새 소식) 줄만 */
function stepProject(step: 1 | -1, onlyUnread: boolean) {
  const links = [...document.querySelectorAll<HTMLAnchorElement>('a.side__proj')].filter(visible);
  const here = links.findIndex((a) => a.pathname === location.pathname);
  const pool = links.map((a, i) => ({ a, i })).filter(({ a }) => !onlyUnread || a.classList.contains('side__proj--urgent'));
  const target =
    step === 1 ? pool.find(({ i }) => i > here) : [...pool].reverse().find(({ i }) => (here < 0 ? true : i < here));
  if (target) {
    go(target.a.pathname + target.a.search);
    // 키보드로 옮겼으면 커서도 그 줄에 둔다 (다음 Tab이 그 프로젝트의 탭으로 이어지게)
    requestAnimationFrame(() => document.querySelector<HTMLElement>(`a.side__proj[href="${target.a.getAttribute('href')}"]`)?.focus());
  }
}

/** '/': 이 화면의 찾기 칸으로. 맨 위 창 안을 먼저, 없으면 본문 */
function focusSearch(): boolean {
  const root = [...document.querySelectorAll('dialog[open]')].at(-1) ?? document;
  const box = [...root.querySelectorAll<HTMLInputElement>('input[type="search"], [data-shortcut="search"]')].find(visible);
  if (!box) return false;
  box.focus();
  box.select?.();
  return true;
}

/** data-shortcut="id" 표시가 붙은 것을 누르거나 커서를 옮긴다 */
function pressMarked(id: string): boolean {
  const el = [...document.querySelectorAll<HTMLElement>(`[data-shortcut="${id}"]`)].find(visible);
  if (!el) return false;
  if (isTypingTarget(el as HTMLInputElement)) el.focus();
  else el.click();
  return true;
}

/**
 * 전역 단축키 처리기 + 도움말 창 (Ctrl+/).
 * admin: 관리자 화면 모드 — 목록 이동·찾기·도움말·Ctrl+K만 (core/shortcuts.ts의 admin 표시)
 */
export function Shortcuts({ admin = false, actions = {} }: { admin?: boolean; actions?: Partial<Record<string, () => void>> }) {
  const [help, setHelp] = useState(false);
  const act = useRef(actions);
  useEffect(() => {
    act.current = actions;
  });
  useEffect(() => {
    const match = createMatcher(SHORTCUTS, mac);
    const onKey = (e: KeyboardEvent) => {
      // 다른 곳(입력칸의 자기 처리, 메뉴의 화살표 등)이 이미 처리한 키, 한글 조합 중인 키는 건드리지 않는다
      if (e.defaultPrevented || e.isComposing || e.keyCode === 229 || e.repeat) return;
      const where = whereNow();
      const id = match(e, { typing: isTypingTarget(e.target as HTMLElement), where, now: performance.now(), admin });
      if (!id) return;
      if (id === 'pending') {
        e.preventDefault(); // 'g'를 누른 뒤 브라우저의 '찾으며 입력'이 켜지지 않게
        return;
      }
      const done = run(id);
      if (done !== false) e.preventDefault();
    };
    // 바로 할 수 있는 일은 여기서, 나머지는 화면으로 신호를 보낸다. false = 할 일이 없어 키의 기본 동작을 그대로 둔다
    const run = (id: string): boolean | void => {
      const own = act.current[id];
      if (own) return own();
      switch (id) {
        case 'help':
          return setHelp((v) => !v);
        case 'go.home':
          return go('/');
        case 'go.projects':
          return go('/projects');
        case 'go.workspace':
          return go('/workspace');
        case 'go.settings':
          return run('settings');
        case 'dm':
          return openDm();
        case 'friends':
          return openDm({ friends: true });
        case 'project.prev':
        case 'project.next':
        case 'project.prevUnread':
        case 'project.nextUnread':
          return stepProject(id.includes('next') ? 1 : -1, id.includes('Unread'));
        case 'list.next':
          return moveInList(1);
        case 'list.prev':
          return moveInList(-1);
        case 'list.menu':
          return openRowMenu();
        case 'search':
          return focusSearch();
        case 'submit':
          return submitTop();
      }
      // 화면이 맡는 일: 표시가 붙은 단추를 누르고, 화면이 들을 수 있게 신호도 보낸다
      const pressed = pressMarked(id);
      const heard = !dispatchEvent(new CustomEvent(SHORTCUT_EVENT, { detail: id, cancelable: true }));
      // 아무도 받지 않았으면(그 화면이 아님) 키의 기본 동작을 막지 않는다
      return pressed || heard;
    };
    addEventListener('keydown', onKey);
    return () => removeEventListener('keydown', onKey);
  }, [admin]);
  return help ? <ShortcutHelp admin={admin} onClose={() => setHelp(false)} /> : null;
}

/** 키 하나를 kbd로 ('Mod+K' → Ctrl + K) */
export function KeyCombo({ combo }: { combo: string }) {
  const seq = combo.includes(' ');
  return (
    <span className="kbd-combo">
      {keyLabel(combo, mac).map((x, i) => (
        <span key={i}>
          {i > 0 && (seq ? ' 다음 ' : ' + ')}
          <kbd className="kbd">{x}</kbd>
        </span>
      ))}
    </span>
  );
}

/** 단축키 표 (도움말 창과 설정 > 단축키가 같이 쓴다). 묶음별로 */
export function ShortcutTable({ list }: { list: Shortcut[] }) {
  const groups = [...new Set(list.map((s) => s.group))];
  if (!list.length) return <p className="muted">맞는 단축키가 없어요.</p>;
  return (
    <div className="stack-lg">
      {groups.map((g) => (
        <table key={g} className="table">
          <caption className="kbd-caption">{g}</caption>
          <thead className="visually-hidden">
            <tr>
              <th scope="col">키</th>
              <th scope="col">하는 일</th>
            </tr>
          </thead>
          <tbody>
            {list
              .filter((s) => s.group === g)
              .map((s) => (
                <tr key={s.id}>
                  <td>
                    {s.keys.map((k, i) => (
                      <span key={k}>
                        {i > 0 && ' 또는 '}
                        <KeyCombo combo={k} />
                      </span>
                    ))}
                  </td>
                  <td>{s.desc}</td>
                </tr>
              ))}
          </tbody>
        </table>
      ))}
    </div>
  );
}

/** Ctrl+/ 도움말 창: 찾기 칸 + 표. 닫으면 Dialog가 커서를 연 자리로 돌려준다 */
function ShortcutHelp({ admin, onClose }: { admin: boolean; onClose: () => void }) {
  const [q, setQ] = useState('');
  const list = useMemo(() => searchShortcuts(admin ? SHORTCUTS.filter((s) => s.admin) : SHORTCUTS, q, mac), [q, admin]);
  return (
    <Dialog open title="단축키" onClose={onClose}>
      <div className="stack-lg">
        <input className="input" type="search" placeholder="단축키 찾기 (예: 쪽지, ctrl k)" aria-label="단축키 찾기" value={q} onChange={(e) => setQ(e.target.value)} autoFocus />
        <ShortcutTable list={list} />
      </div>
    </Dialog>
  );
}
