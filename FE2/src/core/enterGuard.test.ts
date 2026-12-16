// node --test src/core/enterGuard.test.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isImplicitSubmitEnter } from './enterGuard.ts';

test('한 줄 입력칸의 Enter만 막는다', () => {
  assert.equal(isImplicitSubmitEnter('Enter', 'INPUT', 'text', false), true);
  assert.equal(isImplicitSubmitEnter('Enter', 'INPUT', null, false), true); // type 없는 input = text
  assert.equal(isImplicitSubmitEnter('Enter', 'INPUT', 'number', false), true);
});
test('여러 줄 칸·단추·체크박스·조합 중·다른 키는 그대로', () => {
  assert.equal(isImplicitSubmitEnter('Enter', 'TEXTAREA', null, false), false);
  assert.equal(isImplicitSubmitEnter('Enter', 'BUTTON', 'submit', false), false);
  assert.equal(isImplicitSubmitEnter('Enter', 'INPUT', 'checkbox', false), false);
  assert.equal(isImplicitSubmitEnter('Enter', 'INPUT', 'text', true), false);
  assert.equal(isImplicitSubmitEnter('a', 'INPUT', 'text', false), false);
});
