import { test } from 'node:test';
import assert from 'node:assert/strict';
import { doneLoad, failLoad, sameData, startLoad, type LoadState } from './loadState.ts';

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const run = (s: LoadState<string>, key: string, r: { ok: string } | { err: string }) => {
  const started = startLoad(s, key);
  return 'ok' in r ? doneLoad(started, key, r.ok, same) : failLoad(started, key, r.err);
};

test('A 성공 → B 실패: A 값이 B로 넘어가지 않는다', () => {
  const a = run({ loading: true }, 'A', { ok: 'A-data' });
  const b = run(a, 'B', { err: 'B unavailable' });
  assert.equal(b.owner, 'B');
  assert.equal(b.data, undefined);
  assert.equal(b.error, 'B unavailable');
});

test('A 성공 → B 성공', () => {
  const b = run(run({ loading: true }, 'A', { ok: 'A-data' }), 'B', { ok: 'B-data' });
  assert.deepEqual(b, { data: 'B-data', loading: false, owner: 'B' });
});

test('같은 A 다시 읽기 실패: A 값은 남고 오류만 붙는다', () => {
  const a = run(run({ loading: true }, 'A', { ok: 'A-data' }), 'A', { err: 'busy' });
  assert.equal(a.data, 'A-data');
  assert.equal(a.error, 'busy');
});

test('A → B → C 빠른 전환: 시작마다 앞 대상 값을 버린다', () => {
  const a = run({ loading: true }, 'A', { ok: 'A-data' });
  const c = startLoad(startLoad(a, 'B'), 'C');
  assert.deepEqual(c, { loading: true, owner: 'C' });
});

test('같은 대상의 같은 응답은 예전 객체 그대로', () => {
  const a = run({ loading: true }, 'A', { ok: 'A-data' });
  assert.equal(run(a, 'A', { ok: 'A-data' }), a);
});

test('sameData: 구조를 따라 비교하고 사진처럼 긴 문자열이 바뀐 것도 잡는다', () => {
  const photo = 'data:image/webp;base64,' + 'A'.repeat(50_000);
  const list = () => [{ id: 'u1', name: '가', avatar: photo, tags: [1, null, true] }];
  assert.equal(sameData(list(), list()), true);
  assert.equal(sameData(list(), [{ ...list()[0], avatar: photo.slice(0, -1) + 'B' }]), false);
  assert.equal(sameData({ a: 1 }, { a: 1, b: undefined }), false);
  assert.equal(sameData([1], { 0: 1 }), false);
  assert.equal(sameData({ a: null }, { a: {} }), false);
  assert.equal(sameData({ a: 1, b: 2 }, { b: 2, a: 1 }), false); // 순서가 다르면 다르다고 본다 (한 번 더 그릴 뿐)
});
