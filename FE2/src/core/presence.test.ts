// node --test src/core/presence.test.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { dndOn, IDLE_MS, isIdle, nextExpiry, presenceLabel, statusLine } from './presenceRules.ts';

test('isIdle: 가려진 탭이거나 10분 넘게 안 움직이면 idle', () => {
  assert.equal(isIdle(true, 0, 1), true);
  assert.equal(isIdle(false, 0, IDLE_MS), false);
  assert.equal(isIdle(false, 0, IDLE_MS + 1), true);
});

test('presenceLabel: 상태와 알림 일시 중지를 함께 읽는다', () => {
  assert.equal(presenceLabel({ state: 'active', dnd: false }), '활동 중');
  assert.equal(presenceLabel({ state: 'away', dnd: true }), '자리 비움 · 알림 일시 중지');
  assert.equal(presenceLabel(undefined), '');
});

test('statusLine·dndOn', () => {
  assert.equal(statusLine({ emoji: '🎬', text: '촬영 중', clearAt: null }), '🎬 촬영 중');
  assert.equal(statusLine({ emoji: null, text: '회의', clearAt: null }), '회의');
  assert.equal(statusLine(null), '');
  assert.equal(dndOn('2026-11-20T00:00:00Z', Date.parse('2026-11-19T00:00:00Z')), true);
  assert.equal(dndOn('2026-11-18T00:00:00Z', Date.parse('2026-11-19T00:00:00Z')), false);
  assert.equal(dndOn(null), false);
});

test('nextExpiry: 가장 먼저 끝나는 상태 글·알림 일시 중지까지 남은 ms, 지난 것·없는 것은 빼고', () => {
  const now = Date.parse('2026-11-21T00:00:00Z');
  const at = (s: number) => new Date(now + s * 1000).toISOString();
  assert.equal(nextExpiry({}, now), null);
  assert.equal(nextExpiry({ a: { status: { emoji: null, text: 'x', clearAt: null }, dndUntil: null } }, now), null);
  assert.equal(
    nextExpiry({ a: { status: { emoji: null, text: 'x', clearAt: at(90) }, dndUntil: at(30) }, b: { status: null, dndUntil: at(-5) } }, now),
    30_000,
  );
  assert.equal(nextExpiry({ a: { status: { emoji: null, text: 'x', clearAt: at(45) } } }, now), 45_000);
});
