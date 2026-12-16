// 앱 단축키의 단 하나뿐인 목록(레지스트리)과 키 판정. 순수 함수만 두어 node --test로 검사한다 (shortcuts.test.ts).
//
// 왜 한곳에 모으나: 예전엔 Ctrl+K는 NavTools, Ctrl+,는 App, 설정의 '단축키' 표는 Preferences에 손으로 따로 적어
// 키를 바꾸면 표가 틀린 채로 남았다. 이제 실제 처리(shell/Shortcuts.tsx), 도움말 창(Ctrl+/), 설정의 단축키 표가
// 모두 이 목록을 읽는다 → 표에 있는 키는 실제로 동작하고, 동작하는 키는 표에 있다.
//
// 키 모델은 디스코드·슬랙·리니어를 따른다:
//   - 어디서나: Ctrl/⌘ 조합 (Ctrl+K 이동, Ctrl+, 설정, Ctrl+/ 도움말 …)
//   - 글을 쓰지 않을 때만: 글자 하나(n·c·e·j·k·/) 와 g로 시작하는 두 글자(g h = 홈). 입력칸에서 'n'을 치면 글자가 들어가야 한다
//   - 입력칸 안에서도 되는 것은 Esc(닫기)와 Ctrl+Enter(보내기)뿐
// 브라우저·데스크톱 앱(Electron)이 창 조작에 쓰는 키(Ctrl+R·W·Q·T·Tab, F5 …)는 쓰지 않는다 (RESERVED, 테스트가 막는다).

/** 단축키가 동작하는 곳.
 *  page: 떠 있는 창이 없을 때 / dm: 쪽지 창이 떠 있을 때 / anywhere: 창이 떠 있어도 */
export type ShortcutWhen = 'page' | 'dm' | 'anywhere';
export type ShortcutGroup = '어디서나' | '이동' | '프로젝트' | '목록' | '창·입력' | '쪽지';

export interface Shortcut {
  id: string;
  /** 키 표기. 'Mod'는 윈도우 Ctrl·맥 ⌘. 띄어 쓴 두 마디('g h')는 차례로 누르는 키 */
  keys: string[];
  desc: string;
  group: ShortcutGroup;
  when: ShortcutWhen;
  /** 입력칸에 글을 쓰는 중에도 동작하는지 (Esc·Ctrl+Enter처럼 글자를 넣지 않는 키만) */
  inInput?: boolean;
  /** 표에 보이기만 하고 처리는 브라우저·창이 직접 하는 키 (Esc·Tab·Enter) */
  native?: boolean;
  /** 관리자 화면에서도 같은 뜻으로 쓰는 키 */
  admin?: boolean;
}

export const SHORTCUTS: Shortcut[] = [
  // ---- 어디서나 ----
  { id: 'jump', keys: ['Mod+K'], desc: '프로젝트로 빠르게 이동', group: '어디서나', when: 'anywhere', inInput: true, admin: true },
  { id: 'settings', keys: ['Mod+,'], desc: '내 설정 열기', group: '어디서나', when: 'anywhere', inInput: true },
  { id: 'help', keys: ['Mod+/'], desc: '단축키 도움말 열기', group: '어디서나', when: 'anywhere', inInput: true, admin: true },
  { id: 'dm', keys: ['Mod+Shift+M', 'g m'], desc: '쪽지 열기', group: '어디서나', when: 'page', inInput: true },
  { id: 'friends', keys: ['Mod+Shift+F', 'g f'], desc: '친구 열기', group: '어디서나', when: 'page', inInput: true },
  // Ctrl+Shift+N은 크롬이 시크릿 창으로 먼저 가져간다 (웹에서는 g n, 데스크톱 앱에서는 둘 다)
  { id: 'notifications', keys: ['Mod+Shift+N', 'g n'], desc: '알림 열기', group: '어디서나', when: 'page', inInput: true },
  { id: 'close', keys: ['Escape'], desc: '맨 위의 창·메뉴 닫기 (찾기 칸에 글자가 있으면 먼저 지워요)', group: '어디서나', when: 'anywhere', native: true, admin: true },
  // ---- 이동 ----
  { id: 'go.home', keys: ['g h'], desc: '홈으로', group: '이동', when: 'page' },
  { id: 'go.projects', keys: ['g p'], desc: '프로젝트 목록으로', group: '이동', when: 'page' },
  { id: 'go.workspace', keys: ['g w'], desc: '작업실 현황으로', group: '이동', when: 'page' },
  { id: 'go.settings', keys: ['g s'], desc: '내 설정으로', group: '이동', when: 'page' },
  { id: 'project.prev', keys: ['Alt+ArrowUp'], desc: '사이드바의 위 프로젝트로', group: '이동', when: 'page' },
  { id: 'project.next', keys: ['Alt+ArrowDown'], desc: '사이드바의 아래 프로젝트로', group: '이동', when: 'page' },
  { id: 'project.prevUnread', keys: ['Alt+Shift+ArrowUp'], desc: '위쪽의 새 소식이 있는 프로젝트로', group: '이동', when: 'page' },
  { id: 'project.nextUnread', keys: ['Alt+Shift+ArrowDown'], desc: '아래쪽의 새 소식이 있는 프로젝트로', group: '이동', when: 'page' },
  { id: 'skip', keys: ['Tab'], desc: '첫 Tab은 "본문으로 건너뛰기", 이후 다음 칸 (Shift+Tab은 앞 칸)', group: '이동', when: 'anywhere', native: true },
  // ---- 프로젝트 (프로젝트 화면에서) ----
  ...[1, 2, 3, 4, 5].map(
    (n): Shortcut => ({
      id: `tab.${n}`,
      keys: [String(n), `Alt+${n}`],
      desc: `${['브리프', '자료', '시안', '납품', '설정'][n - 1]} 탭`,
      group: '프로젝트',
      when: 'page',
    }),
  ),
  { id: 'draft.new', keys: ['n'], desc: '새 시안 만들기 (시안 탭)', group: '프로젝트', when: 'page' },
  { id: 'comment', keys: ['c'], desc: '의견 칸으로 (시안·납품 탭)', group: '프로젝트', when: 'page' },
  { id: 'brief.edit', keys: ['e'], desc: '브리프 고치기', group: '프로젝트', when: 'page' },
  // ---- 목록 ----
  { id: 'list.next', keys: ['j'], desc: '목록의 다음 항목으로', group: '목록', when: 'page', admin: true },
  { id: 'list.prev', keys: ['k'], desc: '목록의 앞 항목으로', group: '목록', when: 'page', admin: true },
  { id: 'list.open', keys: ['Enter'], desc: '고른 항목 열기', group: '목록', when: 'anywhere', native: true, admin: true },
  { id: 'list.menu', keys: ['Shift+F10', 'ContextMenu'], desc: '고른 항목의 ⋯ 메뉴 열기', group: '목록', when: 'page' },
  { id: 'search', keys: ['/'], desc: '이 화면의 찾기 칸으로', group: '목록', when: 'page', admin: true },
  // ---- 창·입력 ----
  { id: 'submit', keys: ['Mod+Enter'], desc: '창의 보내기·저장 버튼 누르기', group: '창·입력', when: 'anywhere', inInput: true },
  // ---- 쪽지 ----
  { id: 'dm.prev', keys: ['Alt+ArrowUp'], desc: '위 대화로', group: '쪽지', when: 'dm', inInput: true },
  { id: 'dm.next', keys: ['Alt+ArrowDown'], desc: '아래 대화로', group: '쪽지', when: 'dm', inInput: true },
  { id: 'dm.send', keys: ['Enter'], desc: '보내기 (Shift+Enter는 줄바꿈)', group: '쪽지', when: 'dm', native: true },
];

/** 브라우저·데스크톱 앱이 쓰는 키. 이 키는 단축키로 쓰지 않는다 (shortcuts.test.ts가 SHORTCUTS와 겹치지 않는지 본다) */
export const RESERVED = ['Mod+R', 'Mod+W', 'Mod+Q', 'Mod+T', 'Mod+N', 'Mod+Tab', 'Mod+Shift+Tab', 'F5', 'F11', 'Alt+F4', 'Mod+L', 'Mod+P', 'Mod+S'];

/** 키 이벤트에서 판정에 쓰는 값만 (테스트에서 KeyboardEvent 없이 만들 수 있게) */
export interface KeyLike {
  key: string;
  code?: string;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
}

// 맥의 Alt(Option)+숫자·글자는 key가 특수 문자(¡™…)로 바뀌고, Shift+/는 '?'가 된다 → 글자·숫자는 자판 위치(code)로도 맞춰 본다
const codeOf = (k: string) => (/^[a-z]$/i.test(k) ? `Key${k.toUpperCase()}` : /^\d$/.test(k) ? `Digit${k}` : k === '/' ? 'Slash' : k === ',' ? 'Comma' : '');

/** 'Mod+Shift+M' 같은 한 마디가 이 키 이벤트와 맞는지. 수식 키는 정확히 같아야 한다 (Ctrl+Shift+M에 Ctrl+M이 걸리지 않게) */
export function matchCombo(combo: string, e: KeyLike, mac: boolean): boolean {
  const parts = combo.split('+');
  // '+' 자체는 쓰지 않는다. 마지막 조각이 키
  const key = parts.pop()!;
  const want = { mod: false, ctrl: false, alt: false, shift: false };
  for (const p of parts) {
    if (p === 'Mod') want.mod = true;
    else if (p === 'Ctrl') want.ctrl = true;
    else if (p === 'Alt') want.alt = true;
    else if (p === 'Shift') want.shift = true;
  }
  // Mod는 맥에서 ⌘, 그 밖에선 Ctrl. 맥의 Ctrl+K처럼 반대쪽을 눌러도 같은 뜻으로 받는다 (예전 Ctrl+K 처리와 같게)
  const ctrlish = mac ? e.metaKey || e.ctrlKey : e.ctrlKey || e.metaKey;
  if (want.mod !== ctrlish && !want.ctrl) return false;
  if (want.ctrl && !e.ctrlKey) return false;
  if (want.alt !== e.altKey) return false;
  // Shift는 글자·숫자일 때만 엄격히 본다: '/'·','처럼 자판에 따라 Shift가 필요한 기호도 있어서
  const strictShift = /^[a-z0-9]$/i.test(key) || key.startsWith('Arrow') || key === 'F10' || key === 'Enter' || key === 'Tab';
  if (strictShift && want.shift !== e.shiftKey) return false;
  if (key.toLowerCase() === e.key.toLowerCase()) return true;
  const code = codeOf(key);
  return !!code && e.code === code;
}

/** 이벤트 대상이 글을 쓰는 칸인지: 이때는 글자 하나짜리 단축키가 글자를 빼앗지 않는다 */
export function isTypingTarget(el: { tagName?: string; type?: string; isContentEditable?: boolean; readOnly?: boolean } | null): boolean {
  if (!el || !el.tagName) return false;
  if (el.isContentEditable) return true;
  const tag = el.tagName.toUpperCase();
  if (tag === 'TEXTAREA' || tag === 'SELECT') return !el.readOnly;
  if (tag !== 'INPUT') return false;
  // 체크박스·단추 같은 입력은 글자를 받지 않으니 단축키를 막지 않는다
  return !['checkbox', 'radio', 'button', 'submit', 'reset', 'range', 'color', 'file', 'image'].includes((el.type ?? 'text').toLowerCase()) && !el.readOnly;
}

/** 두 마디 키(g h)를 기다리는 시간. 디스코드·깃허브와 비슷하게 1.5초 */
export const SEQUENCE_MS = 1500;

/**
 * 키 판정기. 두 마디 키를 위해 앞 마디('g')를 기억한다.
 * 결과: 맞은 단축키 id, 앞 마디만 눌린 'pending'(그 키의 기본 동작을 막는다), 또는 null(관계없는 키)
 */
export function createMatcher(list: Shortcut[], mac: boolean) {
  let prefix: { key: string; at: number } | null = null;
  return (e: KeyLike, ctx: { typing: boolean; where: 'page' | 'dm' | 'layer'; now: number; admin?: boolean }): string | 'pending' | null => {
    // 수식 키만 눌린 순간(Shift 누름 등)은 앞 마디를 지우지 않는다
    if (['Shift', 'Control', 'Alt', 'Meta'].includes(e.key)) return null;
    const usable = list.filter(
      (s) =>
        !s.native &&
        (!ctx.admin || s.admin) &&
        (!ctx.typing || s.inInput) &&
        (s.when === 'anywhere' || s.when === ctx.where),
    );
    const plain = !e.ctrlKey && !e.metaKey && !e.altKey;
    // 글을 쓰는 중에는 수식 키(Ctrl·⌘·Alt)가 붙은 키와 Esc만 본다: 'g'·'n' 같은 글자는 inInput이어도 글자로 들어가야 한다
    const typingOk = (k: string) => !ctx.typing || (!k.includes(' ') && /^(Mod|Ctrl|Alt)\+|^Escape$/.test(k));
    const held = prefix && ctx.now - prefix.at <= SEQUENCE_MS ? prefix.key : null;
    prefix = null;
    if (held && plain && !ctx.typing) {
      const hit = usable.find((s) => s.keys.some((k) => k === `${held} ${e.key.toLowerCase()}`));
      if (hit) return hit.id;
    }
    for (const s of usable) {
      for (const k of s.keys) {
        if (k.includes(' ') || !typingOk(k)) continue;
        if (matchCombo(k, e, mac)) return s.id;
      }
    }
    // 두 마디 키의 앞 마디인지 (글자 하나, 수식 키 없이)
    if (plain && !e.shiftKey && !ctx.typing && usable.some((s) => s.keys.some((k) => k.startsWith(`${e.key.toLowerCase()} `)))) {
      prefix = { key: e.key.toLowerCase(), at: ctx.now };
      return 'pending';
    }
    return null;
  };
}

/** 표에 보일 키 이름 ('Mod+Shift+M' → ['Ctrl','Shift','M']) */
export function keyLabel(combo: string, mac: boolean): string[] {
  if (combo.includes(' ')) return combo.split(' ').map((x) => x.toUpperCase());
  const names: Record<string, string> = {
    Mod: mac ? '⌘' : 'Ctrl',
    Alt: mac ? '⌥' : 'Alt',
    Shift: 'Shift',
    ArrowUp: '↑',
    ArrowDown: '↓',
    Escape: 'Esc',
    ContextMenu: '메뉴 키',
  };
  return combo.split('+').map((p) => names[p] ?? (p.length === 1 ? p.toUpperCase() : p));
}

/** aria-keyshortcuts 값 ('Mod+K' → 'Control+K Meta+K'). 화면 읽기 프로그램에 같은 동작의 키를 알린다 */
export function ariaKeys(id: string): string | undefined {
  const s = SHORTCUTS.find((x) => x.id === id);
  if (!s) return undefined;
  const out: string[] = [];
  for (const k of s.keys) {
    if (k.includes(' ')) continue; // 두 마디 키는 aria-keyshortcuts 문법에 없다
    const one = k.replace(',', 'Comma').replace('/', 'Slash');
    if (one.startsWith('Mod+')) out.push(one.replace('Mod+', 'Control+'), one.replace('Mod+', 'Meta+'));
    else out.push(one);
  }
  return out.join(' ') || undefined;
}

/** 도움말 창의 찾기: 설명·키·묶음 이름에 찾는 말이 다 들어 있는 것 */
export function searchShortcuts(list: Shortcut[], q: string, mac: boolean): Shortcut[] {
  const words = q.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return list;
  return list.filter((s) => {
    const hay = `${s.desc} ${s.group} ${s.keys.join(' ')} ${s.keys.map((k) => keyLabel(k, mac).join('+')).join(' ')}`.toLowerCase();
    return words.every((w) => hay.includes(w));
  });
}

/** 화면 쪽(프로젝트 탭·시안·쪽지 창 …)이 자기 단축키를 받는 신호. shell/Shortcuts.tsx가 보낸다 */
export const SHORTCUT_EVENT = 'scenarie:shortcut';
