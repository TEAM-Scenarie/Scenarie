// node --test src/core/notifyTabs.test.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { groupUnreadByTab, placeOf, splitPlace, tabMarked, tabOfNotification } from './notifyTabs.ts';

test('알림 종류로 탭을 고른다', () => {
  assert.equal(tabOfNotification('draft_version.review_requested'), 'drafts');
  assert.equal(tabOfNotification('draft_comment.created'), 'drafts');
  assert.equal(tabOfNotification('brief.saved'), 'brief');
  assert.equal(tabOfNotification('delivery.sent'), 'deliveries');
  assert.equal(tabOfNotification('delivery_comment.created'), 'deliveries');
  assert.equal(tabOfNotification('quote.sent'), 'settings/quote');
  assert.equal(tabOfNotification('file.uploaded'), 'files');
  assert.equal(tabOfNotification('project.assignee_added'), 'settings/people');
  assert.equal(tabOfNotification('project.status_changed'), null);
});

test('프로젝트·탭별로 모으고, 프로젝트 없는 알림은 뺀다', () => {
  const g = groupUnreadByTab([
    { id: 'a', type: 'draft_version.review_requested', project: { id: 'P1' } },
    { id: 'b', type: 'draft_comment.created', project: { id: 'P1' } },
    { id: 'c', type: 'project.status_changed', project: { id: 'P1' } },
    { id: 'd', type: 'billing.paid', project: null },
  ]);
  assert.deepEqual(g.get('P1')?.get('drafts'), ['a', 'b']);
  assert.deepEqual(g.get('P1')?.get(''), ['c']);
  assert.equal(g.size, 1);
});

test('설정 탭 안의 칸: 자리 나누기·지금 자리·탭 칠하기', () => {
  assert.deepEqual(splitPlace('settings/quote'), { tab: 'settings', section: 'quote' });
  assert.deepEqual(splitPlace('drafts'), { tab: 'drafts', section: null });
  assert.equal(placeOf('settings', 'people'), 'settings/people');
  assert.equal(placeOf('settings', null), 'settings');
  assert.equal(placeOf('drafts', 'people'), 'drafts');
  const marked = new Map([['settings/quote', ['x']]]);
  assert.equal(tabMarked(marked, 'settings'), true);
  assert.equal(tabMarked(marked, 'quote'), false);
  assert.equal(tabMarked(undefined, 'settings'), false);
});