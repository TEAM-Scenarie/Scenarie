// node --test src/core/shortcuts.test.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ariaKeys, createMatcher, isTypingTarget, keyLabel, matchCombo, RESERVED, SEQUENCE_MS, SHORTCUTS, searchShortcuts, type KeyLike } from './shortcuts.ts';

const ev = (key: string, m: Partial<KeyLike> = {}): KeyLike => ({ key, code: '', ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, ...m });

test('수식 키는 정확히 맞아야 한다', () => {
  assert.equal(matchCombo('Mod+K', ev('k', { ctrlKey: true }), false), true);
  assert.equal(matchCombo('Mod+K', ev('k', { metaKey: true }), true), true);
  assert.equal(matchCombo('Mod+K', ev('k'), false), false);
  assert.equal(matchCombo('Mod+Shift+M', ev('M', { ctrlKey: true, shiftKey: true }), false), true);
  assert.equal(matchCombo('Mod+Shift+M', ev('m', { ctrlKey: true }), false), false); // Ctrl+M ≠ Ctrl+Shift+M
  assert.equal(matchCombo('Alt+ArrowUp', ev('ArrowUp', { altKey: true, shiftKey: true }), false), false);
  assert.equal(matchCombo('Alt+Shift+ArrowUp', ev('ArrowUp', { altKey: true, shiftKey: true }), false), true);
  // 맥 Option+1은 key가 '¡'로 바뀐다 → 자판 위치(code)로 맞춘다
  assert.equal(matchCombo('Alt+1', ev('¡', { altKey: true, code: 'Digit1' }), true), true);
});

test('입력칸 판정', () => {
  assert.equal(isTypingTarget({ tagName: 'INPUT', type: 'text' }), true);
  assert.equal(isTypingTarget({ tagName: 'INPUT', type: 'checkbox' }), false);
  assert.equal(isTypingTarget({ tagName: 'TEXTAREA' }), true);
  assert.equal(isTypingTarget({ tagName: 'DIV', isContentEditable: true }), true);
  assert.equal(isTypingTarget({ tagName: 'BUTTON' }), false);
  assert.equal(isTypingTarget(null), false);
});

test('글자 단축키는 입력칸을 빼앗지 않고, Ctrl 조합은 입력칸에서도 된다', () => {
  const m = createMatcher(SHORTCUTS, false);
  const page = { typing: false, where: 'page' as const, now: 0 };
  const typing = { ...page, typing: true };
  assert.equal(m(ev('n'), page), 'draft.new');
  assert.equal(m(ev('n'), typing), null);
  assert.equal(m(ev('g'), typing), null); // 'g'가 앞 마디로 잡혀 글자가 막히면 안 된다
  assert.equal(m(ev('k', { ctrlKey: true }), typing), 'jump');
  assert.equal(m(ev('Enter', { ctrlKey: true }), typing), 'submit');
  assert.equal(m(ev('3'), page), 'tab.3');
});

test('두 마디 키 (g h), 시간이 지나면 잊는다', () => {
  const m = createMatcher(SHORTCUTS, false);
  const at = (now: number) => ({ typing: false, where: 'page' as const, now });
  assert.equal(m(ev('g'), at(0)), 'pending');
  assert.equal(m(ev('Shift'), at(10)), null); // 수식 키만 누른 순간은 앞 마디를 지우지 않는다
  assert.equal(m(ev('h'), at(100)), 'go.home');
  assert.equal(m(ev('g'), at(1000)), 'pending');
  assert.equal(m(ev('h'), at(1000 + SEQUENCE_MS + 1)), null);
});

test('쪽지 창이 떠 있으면 Alt+↑는 대화 이동, 다른 창이 떠 있으면 페이지 단축키가 꺼진다', () => {
  const m = createMatcher(SHORTCUTS, false);
  assert.equal(m(ev('ArrowUp', { altKey: true }), { typing: false, where: 'page', now: 0 }), 'project.prev');
  assert.equal(m(ev('ArrowUp', { altKey: true }), { typing: true, where: 'dm', now: 0 }), 'dm.prev');
  assert.equal(m(ev('n'), { typing: false, where: 'layer', now: 0 }), null);
  assert.equal(m(ev('/', { ctrlKey: true }), { typing: false, where: 'layer', now: 0 }), 'help');
});

test('관리자 화면에서는 admin 표시가 있는 키만', () => {
  const m = createMatcher(SHORTCUTS, false);
  const admin = { typing: false, where: 'page' as const, now: 0, admin: true };
  assert.equal(m(ev('j'), admin), 'list.next');
  assert.equal(m(ev('/'), admin), 'search');
  assert.equal(m(ev('n'), admin), null);
});

test('목록은 id·키가 겹치지 않고, 브라우저·데스크톱 예약 키를 쓰지 않는다', () => {
  const ids = SHORTCUTS.map((s) => s.id);
  assert.equal(new Set(ids).size, ids.length);
  const seen = new Map<string, string>();
  for (const s of SHORTCUTS) {
    for (const k of s.keys) {
      assert.ok(!RESERVED.includes(k), `${s.id}: ${k}는 예약 키`);
      // 같은 키가 두 곳에 있으면 동작하는 곳(when)이 달라야 한다 (Alt+↑: 페이지는 프로젝트, 쪽지 창은 대화)
      const slot = `${s.when}:${k}`;
      assert.ok(s.native || !seen.has(slot), `${k}가 ${seen.get(slot)}와 겹침`);
      seen.set(slot, s.id);
    }
  }
});

test('표기·aria-keyshortcuts·찾기', () => {
  assert.deepEqual(keyLabel('Mod+Shift+M', false), ['Ctrl', 'Shift', 'M']);
  assert.deepEqual(keyLabel('Mod+K', true), ['⌘', 'K']);
  assert.deepEqual(keyLabel('g h', false), ['G', 'H']);
  assert.equal(ariaKeys('jump'), 'Control+K Meta+K');
  assert.equal(ariaKeys('settings'), 'Control+Comma Meta+Comma');
  assert.ok(searchShortcuts(SHORTCUTS, '쪽지', false).some((s) => s.id === 'dm'));
  assert.ok(searchShortcuts(SHORTCUTS, 'ctrl k', false).some((s) => s.id === 'jump'));
  assert.equal(searchShortcuts(SHORTCUTS, '', false).length, SHORTCUTS.length);
});
