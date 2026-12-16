// node --test src/core/tipPlace.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { placeTip } from './tipPlace.ts';

const view = { width: 1280, height: 800 };
const tip = { width: 80, height: 24 };

test('자리가 있으면 위, 가운데 정렬', () => {
  const r = placeTip({ left: 600, top: 400, width: 40, height: 40 }, tip, view);
  assert.deepEqual(r, { x: 580, y: 370, side: 'top' });
});

test('위가 모자라면 아래로 뒤집는다', () => {
  const r = placeTip({ left: 600, top: 10, width: 40, height: 40 }, tip, view);
  assert.equal(r.side, 'bottom');
  assert.equal(r.y, 56);
});

test('오른쪽 끝 단추: 화면 안으로 밀어 넣는다', () => {
  const r = placeTip({ left: 1250, top: 400, width: 24, height: 24 }, tip, view);
  assert.equal(r.x, 1280 - 8 - 80);
});

test('왼쪽 끝 단추: 왼쪽 여백 안으로', () => {
  const r = placeTip({ left: 0, top: 400, width: 24, height: 24 }, tip, view);
  assert.equal(r.x, 8);
});

test('접힌 사이드바(오른쪽 원함): 오른쪽에 세로 가운데', () => {
  const r = placeTip({ left: 10, top: 100, width: 40, height: 40 }, tip, view, 'right');
  assert.deepEqual(r, { x: 56, y: 108, side: 'right' });
});

test('오른쪽이 모자라면 왼쪽으로', () => {
  const r = placeTip({ left: 1220, top: 100, width: 40, height: 40 }, tip, view, 'right');
  assert.equal(r.side, 'left');
});
