// node --test src/domains/workspaces/planLimits.test.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { editionOf, limitHit } from './planLimitRules.ts';

test('한도가 없으면(null) 늘 만들 수 있다', () => assert.equal(limitHit(null, 99), false));
test('한도에 닿으면 막는다', () => assert.equal(limitHit(2, 2), true));
test('한도보다 적으면 만든다', () => assert.equal(limitHit(2, 1), false));
test('라이선스가 없거나 끝났으면 FREE', () => {
  assert.equal(editionOf(null), 'FREE');
  assert.equal(editionOf({ edition: 'PRO', startsAt: '', endsAt: '', active: false }), 'FREE');
  assert.equal(editionOf({ edition: 'MAX', startsAt: '', endsAt: '', active: true }), 'MAX');
});
