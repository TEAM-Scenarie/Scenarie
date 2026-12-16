import assert from 'node:assert/strict';
import { test } from 'node:test';
import { downloadName, externalAddress, internalDesktopPath, publicOrigin } from './desktopBridge.ts';

test('외부 열기는 웹/메일/전화만 허용하고 실행 가능한 주소와 자격 증명을 거절', () => {
  assert.equal(externalAddress('/terms', 'https://app.test'), 'https://app.test/terms');
  assert.equal(externalAddress('mailto:hello@example.test', 'https://app.test'), 'mailto:hello@example.test');
  for (const value of ['javascript:alert(1)', 'file:///C:/x.exe', 'data:text/html,x', 'powershell:test', 'https://user:password@example.test']) assert.throws(() => externalAddress(value, 'https://app.test'));
});

test('공유용 공개 주소에 app/file 주소를 쓰지 않는다', () => {
  assert.equal(publicOrigin('https://scenarie.xyz/path'), 'https://scenarie.xyz');
  assert.throws(() => publicOrigin('app://scenarie'));
  assert.throws(() => publicOrigin('file:///app/index.html'));
});

test('파일명은 경로나 Windows 예약 이름으로 사용되지 않는다', () => {
  assert.equal(downloadName('../결과:사진.zip'), '.._결과_사진.zip');
  assert.equal(downloadName('CON.csv'), '_CON.csv');
  assert.equal(downloadName('..'), 'scenarie-download');
  assert.equal(downloadName('file. '), 'file');
});

test('deep link는 내부 경로만 받으며 OAuth 토큰 복귀를 흉내 내지 않는다', () => {
  assert.equal(internalDesktopPath('/projects/P1?tab=files'), true);
  for (const raw of ['//evil.test', '/\\evil.test', 'https://evil.test', '/oauth/callback?token=x', '/foo\nbar']) assert.equal(internalDesktopPath(raw), false);
});
