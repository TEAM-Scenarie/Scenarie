import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hasUnseen } from './seen.ts';

test('hasUnseen: 목록을 아직 못 받았으면 점 없음', () => assert.equal(hasUnseen([], undefined), false));
test('hasUnseen: 본 적 없는 id가 있으면 점', () => assert.equal(hasUnseen(['a'], ['a', 'b']), true));
test('hasUnseen: 모두 본 것이면 점 없음', () => assert.equal(hasUnseen(['a', 'b'], ['b']), false));
test('hasUnseen: 빈 목록이면 점 없음', () => assert.equal(hasUnseen([], []), false));
