// node --test src/core/refreshSignal.test.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { skipSignal } from './refreshSignal.ts';

test('이 탭이 보낸 신호만 버리고, 다른 탭·다른 사람의 신호는 읽는다', () => {
  assert.equal(skipSignal({ projectId: 'p', self: true }, { projectId: 'p' }), true);
  assert.equal(skipSignal({ projectId: 'p', self: false }, { projectId: 'p' }), false);
  assert.equal(skipSignal({ projectId: 'p' }, {}), false);
});

test('범위를 정한 화면은 다른 프로젝트·작업실 신호를 버리고, 범위 모르는 신호는 읽는다', () => {
  assert.equal(skipSignal({ projectId: 'q' }, { projectId: 'p' }), true);
  assert.equal(skipSignal({ workspaceId: 'w2' }, { workspaceId: 'w1' }), true);
  assert.equal(skipSignal({ workspaceId: 'w1', projectId: null }, { projectId: 'p', workspaceId: 'w1' }), false);
  assert.equal(skipSignal(undefined, { projectId: 'p' }), false);
});
