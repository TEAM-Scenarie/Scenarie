// node --test src/admin/auditText.test.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { detailText, fmt, sentence, type AuditRowLike } from './auditText.ts';

const base: AuditRowLike = {
  createdAt: '2026-11-19T10:00:00.000Z',
  admin: { name: '어드민', email: 'ad***@example.com' },
  action: 'account.credit',
  targetType: 'user',
  targetId: 'U1',
  targetLabel: '권현진 (po***@gmail.com)',
  summary: { amountKrw: 5000, reason: '보상', changes: { creditKrw: { from: 0, to: 5000 } } },
  ip: '10.0.0.1',
  requestId: 'req-12345678',
  userAgent: 'Chrome 131 · Windows',
};

test('크레딧: 이름·금액·사유 한 문장', () => {
  assert.equal(sentence(base, '크레딧 조정'), '권현진 (po***@gmail.com)의 크레딧 +5,000원 (사유: 보상)');
});

test('바뀐 칸: 전 → 후 (돈은 원, 참거짓은 켬·끔)', () => {
  const row = { ...base, action: 'system.switch', targetType: 'setting', targetId: 'ai_paused', targetLabel: null, summary: { changes: { on: { from: false, to: true } } } };
  assert.equal(sentence(row, '긴급 설정 변경'), 'AI 시안 일시 중지: 긴급 설정 변경 · 켜짐 끔 → 켬');
  const price = { ...base, action: 'plan.price', targetType: 'plan', targetId: 'PRO', targetLabel: null, summary: { changes: { monthlyPriceKrw: { from: 50000, to: 60000 } } } };
  assert.equal(sentence(price, '요금제 가격 변경'), 'PRO: 요금제 가격 변경 · 월 구독 가격 50,000원 → 60,000원');
});

test('로그인 실패: 사유를 한국어로', () => {
  const row = { ...base, action: 'auth.login.fail', admin: null, targetLabel: 'no***@example.com', summary: { email: 'no***@example.com', step: 'password', reason: 'no_account' } };
  assert.equal(sentence(row, '로그인 실패'), '로그인 실패 · no***@example.com · 없는 계정');
});

test('복사용 글에 바뀐 칸·IP·브라우저·요청 id', () => {
  const t = detailText(base, '크레딧 조정');
  assert.match(t, /크레딧: 0원 → 5,000원/);
  assert.match(t, /요청 id: req-12345678/);
  assert.match(t, /브라우저: Chrome 131 · Windows/);
  assert.match(t, /사유: 보상/);
});

test('한도 칸의 빈 값은 제한 없음, 숫자는 그대로', () => {
  assert.equal(fmt('maxWorkspaces', null), '제한 없음');
  assert.equal(fmt('maxProjectsPerWorkspace', 2), '2');
});

test('예전 {before, after} 모양도 전→후로 읽는다 (내 계정 정보 변경)', () => {
  const row = { ...base, action: 'admin.profile.update', summary: { changes: { username: { before: 'shot-owner', after: 'shot-owner2' } } } };
  assert.match(detailText(row, '내 계정 정보 변경'), /아이디: shot-owner → shot-owner2/);
});
