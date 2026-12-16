// node --test src/domains/home/noticeText.test.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { firstLine } from './noticeText.ts';

test('첫 글자 줄만, 마크다운 기호·링크 주소·그림은 걷어 낸다', () => {
  assert.equal(firstLine('\n![그림](/x.webp)\n## **새 기능** 안내\n둘째 줄'), '새 기능 안내');
  assert.equal(firstLine('- [도움말](https://a.b) 을 보세요'), '도움말 을 보세요');
  assert.equal(firstLine('| a | b |\n본문'), '본문');
  assert.equal(firstLine(''), '');
});
