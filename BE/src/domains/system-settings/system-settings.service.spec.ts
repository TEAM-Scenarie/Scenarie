// 운영 스위치: 행이 없을 때의 기본값(.env SIGNUP_OPEN)과 켜진 스위치가 막는 오류 코드
import { SystemSettingsService } from './system-settings.service';

const make = (rows: { key: string; value: boolean }[], signupOpen: 'true' | 'false') => {
  const prisma = {
    systemSetting: { findMany: jest.fn().mockResolvedValue(rows), upsert: jest.fn() },
  };
  const config = { get: () => signupOpen };
  return new SystemSettingsService(prisma as never, config as never);
};
const code = (p: Promise<unknown>) =>
  p.then(
    () => 'ok',
    (e: { getResponse?: () => { code?: string } }) => e.getResponse?.().code ?? 'not AppException',
  );

describe('SystemSettingsService', () => {
  it('행이 없으면 새 가입 막기는 .env SIGNUP_OPEN을 따르고 나머지는 꺼짐', async () => {
    expect(await make([], 'false').switches()).toEqual({
      signup_blocked: true,
      ai_paused: false,
      share_links_paused: false,
    });
    expect((await make([], 'true').switches()).signup_blocked).toBe(false);
  });

  it('DB 값이 .env보다 먼저다 (한 번 화면에서 바꾸면 그 값)', async () => {
    const s = make([{ key: 'signup_blocked', value: false }], 'false');
    expect((await s.switches()).signup_blocked).toBe(false);
  });

  it('켜진 스위치는 각 기능을 막는다', async () => {
    const s = make(
      [
        { key: 'signup_blocked', value: true },
        { key: 'ai_paused', value: true },
        { key: 'share_links_paused', value: true },
      ],
      'true',
    );
    expect(await code(s.assertSignupOpen())).toBe('FORBIDDEN');
    expect(await code(s.assertAiOpen())).toBe('SERVICE_PAUSED');
    expect(await code(s.assertShareLinksOpen())).toBe('SERVICE_PAUSED');
    const open = make([], 'true');
    expect(await code(open.assertAiOpen())).toBe('ok');
  });
});
