// node --test src/core/kstDate.test.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { daysBetween, todayKST } from './kstDate.ts';

test('todayKST: UTC 15시 이후는 한국 다음 날', () => {
  assert.equal(todayKST(new Date('2026-11-19T14:59:00Z')), '2026-11-19');
  assert.equal(todayKST(new Date('2026-11-19T15:00:00Z')), '2026-11-20');
});
test('daysBetween: 날짜끼리만, 달·해 넘김 포함', () => {
  assert.equal(daysBetween('2026-11-19', '2026-11-19'), 0);
  assert.equal(daysBetween('2026-11-20', '2026-11-19'), -1);
  assert.equal(daysBetween('2026-12-31', '2027-01-02'), 2);
});
