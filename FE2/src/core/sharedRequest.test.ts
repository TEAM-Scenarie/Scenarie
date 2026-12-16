// node --test src/core/sharedRequest.test.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { shared } from './sharedRequest.ts';

// 끝나지 않는 가짜 요청: 받은 signal이 끊기면 AbortError로 끝난다 (fetch와 같은 모양)
const pending = () => {
  let seen: AbortSignal | undefined;
  const s = shared<string>((signal) => {
    seen = signal;
    return new Promise((_, reject) => signal.addEventListener('abort', () => reject(new DOMException('x', 'AbortError'))));
  });
  s.p.catch(() => undefined);
  return { s, signal: () => seen! };
};

test('기다리는 쪽이 모두 떠나야 실제 요청을 끊는다', async () => {
  const { s, signal } = pending();
  const a = new AbortController();
  const b = new AbortController();
  const pa = s.join(a.signal);
  const pb = s.join(b.signal);
  a.abort();
  await assert.rejects(pa, { name: 'AbortError' });
  assert.equal(signal().aborted, false); // b가 아직 기다린다
  b.abort();
  await assert.rejects(pb, { name: 'AbortError' });
  assert.equal(signal().aborted, true);
  assert.equal(s.aborted, true);
});

test('signal 없이 기다리는 쪽이 있으면 끊지 않는다', async () => {
  const { s, signal } = pending();
  const a = new AbortController();
  void s.join();
  const pa = s.join(a.signal);
  a.abort();
  await assert.rejects(pa, { name: 'AbortError' });
  assert.equal(signal().aborted, false);
});

test('이미 끝난 요청은 떠나도 결과가 그대로, 이미 끊긴 signal은 바로 거절', async () => {
  const s = shared(() => Promise.resolve('ok'));
  const a = new AbortController();
  assert.equal(await s.join(a.signal), 'ok');
  a.abort();
  assert.equal(s.aborted, false);
  await assert.rejects(s.join(a.signal), { name: 'AbortError' });
});
