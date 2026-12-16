// node --test src/core/dm.test.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { afterSendDraft, mergeMessages, dmLength, isSendEnter, layoutMessages, mergeThreadPages, uidOf } from './dm.ts';

test('Enter는 보내기, Shift+Enter·한글 조합 중은 아님', () => {
  assert.equal(isSendEnter('Enter', false, false), true);
  assert.equal(isSendEnter('Enter', true, false), false);
  assert.equal(isSendEnter('Enter', false, true), false);
  assert.equal(isSendEnter('a', false, false), false);
});

test('글자 수는 코드포인트 기준 (이모지 한 글자)', () => {
  assert.equal(dmLength('가나'), 2);
  assert.equal(dmLength('👍'), 1);
});

test('UID는 숫자 9자리만 (띄어쓰기·하이픈은 뗀다)', () => {
  assert.equal(uidOf('123 456 789'), '123456789');
  assert.equal(uidOf('12345678'), null);
  assert.equal(uidOf('abc456789'), null);
});

test('쪽지 묶기: 같은 사람 5분 안은 한 묶음, 날짜·새 쪽지 구분선 뒤는 새 묶음', () => {
  const m = (id: string, mine: boolean, at: string) => ({ id, mine, at });
  const rows = layoutMessages(
    [
      m('1', false, '2026-11-19T01:00:00Z'),
      m('2', false, '2026-11-19T01:03:00Z'), // 같은 사람 3분 뒤 → 이어짐
      m('3', true, '2026-11-19T01:04:00Z'), // 사람 바뀜 → 새 묶음
      m('4', true, '2026-11-19T01:20:00Z'), // 16분 뒤 → 새 묶음
      m('5', false, '2026-11-20T01:00:00Z'), // 날짜 바뀜
    ],
    '3',
  );
  assert.deepEqual(
    rows.map((r) => (r.kind === 'msg' ? `${r.msg.id}${r.head ? 'H' : ''}` : r.kind)),
    ['day', '1H', '2', 'new', '3H', '4H', 'day', '5H'],
  );
});

test('mergeThreadPages: 첫 페이지가 이기고 같은 묶음은 한 번만', () => {
  const first = [{ id: 'a', n: 2 }, { id: 'b', n: 2 }];
  const more = [{ id: 'b', n: 1 }, { id: 'c', n: 1 }, { id: 'c', n: 0 }];
  assert.deepEqual(mergeThreadPages(first, more), [{ id: 'a', n: 2 }, { id: 'b', n: 2 }, { id: 'c', n: 1 }]);
  assert.deepEqual(mergeThreadPages([], more).map((t) => t.id), ['b', 'c']);
});


test('전송 완료는 보낸 원문만 지우고 전송 중 입력·수정한 글은 보존', () => {
  assert.equal(afterSendDraft('안녕', '안녕'), '');
  assert.equal(afterSendDraft('안녕 다음 이야기', '안녕'), '다음 이야기');
  assert.equal(afterSendDraft('고친 글', '안녕'), '고친 글');
  assert.equal(afterSendDraft('  안녕  다음', '  안녕  '), '다음');
  assert.equal(afterSendDraft('', '안녕'), '');
});

test('쪽지 갱신: 이전 페이지 보존, 실시간/전송 응답 중복 제거, 삭제 상태 반영', () => {
  const msg = (id: string, n: number, text: string | null = id) => ({ id, at: new Date(n * 1000).toISOString(), text });
  const old = [msg('a', 1), msg('b', 2)];
  assert.deepEqual(mergeMessages(old, [msg('b', 2, null), msg('c', 3)]), [msg('a', 1), msg('b', 2, null), msg('c', 3)]);
  assert.deepEqual(mergeMessages([msg('b', 2)], [msg('a', 1), msg('b', 2)]).map(m => m.id), ['a', 'b']);
  assert.equal(mergeMessages([msg('c', 3)], [msg('c', 3)]).length, 1);
});
