// node --test src/core/membership.test.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isMembershipAction } from './membership.ts';

test('초대 수락·내보내짐·프로젝트 지움은 소속 변경', () => {
  for (const a of ['invitation.accepted', 'member.removed', 'project.client_removed', 'project.deleted', 'workspace.deleted'])
    assert.equal(isMembershipAction(a), true, a);
});

test('일상 활동은 소속 변경이 아니다', () => {
  for (const a of ['project.status_changed', 'draft.created', 'invitation.created', 'comment.created'])
    assert.equal(isMembershipAction(a), false, a);
});
