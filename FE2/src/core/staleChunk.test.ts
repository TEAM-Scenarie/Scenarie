import { test } from 'node:test';
import assert from 'node:assert/strict';
import { shouldReload } from './staleChunk.ts';

test('처음이면 새로 고친다', () => assert.equal(shouldReload(null, 1_000), true));
test('1분 안에 또 실패하면 새로 고치지 않는다', () => assert.equal(shouldReload(1_000, 30_000), false));
test('1분이 지나면 다시 새로 고친다', () => assert.equal(shouldReload(1_000, 62_000), true));
