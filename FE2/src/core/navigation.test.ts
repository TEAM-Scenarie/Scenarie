import assert from 'node:assert/strict';
import { test } from 'node:test';
import { NavigationController, leavesProject, type NavigationHost } from './navigation.ts';

function setup() {
  const entries = [{ url: 'https://app.test/projects/A', state: {} as Record<string, unknown> }];
  let at = 0;
  const traversals: number[] = [];
  const host: NavigationHost = {
    url: () => entries[at].url, state: () => entries[at].state,
    replace(state, to) { entries[at] = { state, url: to }; },
    push(state, to) { entries.splice(at + 1); entries.push({ state, url: to }); at++; },
    traverse(delta) { traversals.push(delta); },
  };
  const nav = new NavigationController(host, 'test');
  let decision: ((leave: boolean) => void) | undefined;
  let prompts = 0;
  nav.setPrompt(choose => { prompts++; decision = choose; });
  const flush = () => {
    while (traversals.length) {
      at += traversals.shift()!;
      assert.ok(at >= 0 && at < entries.length);
      nav.pop();
    }
  };
  return { nav, entries, host, flush, prompts: () => prompts, decide: (leave: boolean) => decision!(leave), back: () => { at--; const blocked = nav.pop(); flush(); return blocked; } };
}

test('이동을 취소하면 주소/방문 기록/후속 작업을 바꾸지 않는다', () => {
  const s = setup(); let committed = 0;
  s.nav.register({ blocks: () => true });
  s.nav.navigate('/projects/B', false, () => committed++);
  assert.equal(s.entries.length, 1); assert.equal(committed, 0);
  s.decide(false);
  assert.match(s.host.url(), /projects\/A$/);
  s.nav.navigate('/projects/B', false, () => committed++); s.decide(true);
  assert.equal(s.entries.length, 2); assert.equal(committed, 1);
});

test('뒤로 취소/재시도/승인 후 앞으로 이동해도 스택을 덮거나 복제하지 않는다', () => {
  const s = setup();
  s.nav.navigate('/projects/B', false, () => {});
  s.nav.register({ blocks: to => to.pathname === '/projects/A' });
  assert.equal(s.back(), true); s.decide(false);
  assert.match(s.host.url(), /projects\/B$/); assert.equal(s.entries.length, 2);
  assert.equal(s.back(), true); s.decide(true); s.flush();
  assert.match(s.host.url(), /projects\/A$/); assert.equal(s.entries.length, 2);
  s.host.traverse(1); s.flush(); assert.match(s.host.url(), /projects\/B$/);
  assert.equal(s.prompts(), 2);
});

test('설정 저장 줄은 일반 버리기 창 없이 이동을 거절한다', () => {
  const s = setup(); let nudge = 0;
  s.nav.register({ blocks: () => true, onBlocked: () => nudge++ });
  s.nav.navigate('/projects/B', false, () => assert.fail('이동하면 안 됨'));
  assert.equal(nudge, 1); assert.equal(s.prompts(), 0);
});

test('승인된 작업실 변경의 중첩 이동은 한 번만 묻고, 다음 이동은 다시 보호한다', () => {
  const s = setup(); s.nav.register({ blocks: () => true }); let changed = 0;
  s.nav.action(() => { changed++; s.nav.navigate('/workspace', false, () => {}); });
  assert.equal(changed, 0); s.decide(true); assert.equal(changed, 1);
  assert.equal(s.prompts(), 1); assert.match(s.host.url(), /workspace$/);
  s.nav.navigate('/projects', false, () => {}); assert.equal(s.prompts(), 2);
});

test('replace와 처리 완료 후 이동, 외부 주소 경계', () => {
  const s = setup(); s.nav.register({ blocks: () => true });
  s.nav.navigate('/login', true, () => {}, undefined, true);
  assert.equal(s.prompts(), 0); assert.equal(s.entries.length, 1);
  assert.throws(() => s.nav.navigate('https://evil.test/', false, () => {}));
  assert.throws(() => s.nav.navigate('javascript:alert(1)', false, () => {}));
});

test('브리프는 프로젝트 내부 탭을 허용하고 견적/정보는 항목 이탈을 보호한다', () => {
  const to = (path: string) => new URL(path, 'https://app.test');
  assert.equal(leavesProject(to('/projects/A?tab=files'), 'A'), false);
  assert.equal(leavesProject(to('/projects/B'), 'A'), true);
  assert.equal(leavesProject(to('/projects/A?tab=settings&section=quote&settings=profile'), 'A', 'quote'), false);
  assert.equal(leavesProject(to('/projects/A?tab=settings&section=info'), 'A', 'quote'), true);
  assert.equal(leavesProject(to('/projects/A?tab=brief'), 'A', 'info'), true);
});
