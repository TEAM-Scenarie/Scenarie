import { maskEmail } from '../../core/common/utils/mask-email';
import { buildSecurityNotice } from './security-notice';

describe('maskEmail', () => {
  it('아이디의 앞 2글자(짧으면 1글자)만 남기고 도메인은 그대로 둔다', () => {
    expect(maskEmail('hong.gildong@example.com')).toBe('ho**********@example.com');
    expect(maskEmail('ab@example.com')).toBe('a*@example.com');
    expect(maskEmail('a@example.com')).toBe('a*@example.com'); // 1글자도 가린 표시가 남게
  });

  it('@가 없으면 전부 가린다', () => {
    expect(maskEmail('not-an-email')).toBe('***');
  });
});

describe('buildSecurityNotice', () => {
  const occurredAt = new Date('2026-10-30T12:15:00.000Z');

  it('제목·시각(한국 시간)·기기·IP를 적는다', () => {
    const { subject, text } = buildSecurityNotice('NEW_DEVICE_LOGIN', {
      occurredAt,
      device: 'Chrome · Windows',
      ip: '203.0.113.7',
    });
    expect(subject).toBe('[Scenarié] 새 기기에서 로그인했어요');
    expect(text).toContain('2026-10-30 21:15 (한국 시간)');
    expect(text).toContain('- 기기: Chrome · Windows');
    expect(text).toContain('- IP: 203.0.113.7');
  });

  it('이메일 변경 알림은 새 주소를 가려서 적는다', () => {
    const { text } = buildSecurityNotice('EMAIL_CHANGED', {
      occurredAt,
      newEmail: 'newaddr@company.com',
    });
    expect(text).toContain('ne*****@company.com');
    expect(text).not.toContain('newaddr@company.com');
  });

  it('본문에 링크를 넣지 않는다', () => {
    for (const kind of [
      'PASSWORD_CHANGED',
      'PASSWORD_RESET',
      'PASSWORD_SET',
      'PROVIDER_LINKED',
      'PROVIDER_UNLINKED',
      'NEW_DEVICE_LOGIN',
      'EMAIL_CHANGED',
    ] as const) {
      expect(buildSecurityNotice(kind, { occurredAt }).text).not.toMatch(/https?:\/\//);
    }
  });
});
