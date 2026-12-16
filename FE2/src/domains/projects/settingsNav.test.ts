// node --test src/domains/projects/settingsNav.test.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { movedTab, pickSection, settingsKeys } from './settingsNav.ts';

test('팀은 권한에 따라 공유 링크·위험 구역, 광고주는 보낸 견적서가 있을 때만 견적서', () => {
  assert.deepEqual(settingsKeys({ isClient: false, canManage: true, canWrite: true }), ['activity', 'quote', 'people', 'info', 'notify', 'trash', 'links', 'danger']);
  assert.deepEqual(settingsKeys({ isClient: false, canManage: false, canWrite: false }), ['activity', 'quote', 'people', 'info', 'notify', 'trash']);
  assert.deepEqual(settingsKeys({ isClient: true, canManage: false, canWrite: true }), ['people', 'notify', 'trash', 'danger']);
  assert.deepEqual(settingsKeys({ isClient: true, canManage: false, canWrite: false, quoteSent: true }), ['quote', 'people', 'notify', 'trash', 'danger']);
});

test('없는 칸·빈 주소는 첫 칸, 옛 탭 주소는 설정 칸으로', () => {
  const keys = settingsKeys({ isClient: true, canManage: false, canWrite: false });
  assert.equal(pickSection('links', keys), 'people');
  assert.equal(pickSection(null, keys), 'people');
  assert.equal(pickSection('notify', keys), 'notify');
  assert.equal(pickSection(null, []), null);
  assert.deepEqual(movedTab('quote'), { tab: 'settings', section: 'quote' });
  assert.deepEqual(movedTab('activity'), { tab: 'settings', section: 'activity' });
  assert.equal(movedTab('drafts'), null);
  assert.equal(movedTab(null), null);
});