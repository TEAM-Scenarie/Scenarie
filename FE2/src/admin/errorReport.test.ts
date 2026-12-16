// node --test src/admin/errorReport.test.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { browserOf, formatReport, hintOf } from './errorReport.ts';

test('브라우저 요약: Edge·Chrome·Safari·Firefox를 가른다', () => {
  assert.equal(browserOf('Mozilla/5.0 (Windows NT 10.0) AppleWebKit Chrome/131.0 Safari/537.36 Edg/131.0'), 'Edge 131 · Windows');
  assert.equal(browserOf('Mozilla/5.0 (Windows NT 10.0) AppleWebKit Chrome/131.0.0 Safari/537.36'), 'Chrome 131 · Windows');
  assert.equal(browserOf('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Version/17.0 Mobile Safari/604.1'), 'Safari 17 · iOS');
  assert.equal(browserOf('Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0'), 'Firefox 133 · Linux');
  assert.equal(browserOf(null), '');
});

test('예상 원인: 화면 파일·네트워크·ResizeObserver, 모르면 null', () => {
  assert.match(hintOf({ message: 'error loading dynamically imported module: https://x/assets/A-1.js' }) ?? '', /업데이트 전에 열어 둔 탭/);
  assert.match(hintOf({ message: 'x', context: { chunk: true } }) ?? '', /업데이트 전에 열어 둔 탭/);
  assert.match(hintOf({ message: 'TypeError: Failed to fetch' }) ?? '', /네트워크/);
  assert.match(hintOf({ message: 'ResizeObserver loop completed with undelivered notifications.' }) ?? '', /ResizeObserver/);
  assert.equal(hintOf({ message: 'something odd' }), null);
});

test('복사 보고서: 코드 블록 안에 빈 칸은 빼고, 스택은 맨 뒤', () => {
  const t = formatReport({
    id: '1',
    createdAt: '2026-11-18T14:23:00.000Z',
    message: 'boom',
    url: 'https://dev.scenarie.xyz/projects/1',
    userId: null,
    stack: 'at A (a.js:1:2)',
    context: { name: 'TypeError', kind: 'boundary', screen: '390x844', online: true, sinceLoadMs: 4200 },
  });
  assert.ok(t.startsWith('```\n메시지: boom'));
  assert.ok(t.endsWith('스택:\nat A (a.js:1:2)\n```'));
  assert.match(t, /종류: TypeError · 화면 표시 오류/);
  assert.match(t, /페이지를 연 뒤: 4초/);
  assert.doesNotMatch(t, /사용자:/);
});
