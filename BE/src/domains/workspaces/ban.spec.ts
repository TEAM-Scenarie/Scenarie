// 작업실 차단·초대 링크 규칙(ban.ts) 단위 테스트
import { AppException } from '../../core/errors';
import { Db } from '../../core/infra/prisma/prisma.service';
import { assertNotBanned, inviteLinkGoneReason } from './ban';

const now = new Date('2026-11-21T00:00:00Z');
const link = (extra: object = {}) => ({
  revokedAt: null,
  expiresAt: null,
  maxUses: null,
  uses: 0,
  ...extra,
});

describe('초대 링크를 쓸 수 있는지 (inviteLinkGoneReason)', () => {
  it('기한·횟수 없음이면 늘 쓸 수 있다', () => {
    expect(inviteLinkGoneReason(link({ uses: 999 }), now)).toBeNull();
  });
  it('기한: 지난 시각·같은 시각이면 expired, 뒤면 쓸 수 있다', () => {
    expect(inviteLinkGoneReason(link({ expiresAt: new Date('2026-11-20T00:00:00Z') }), now)).toBe(
      'expired',
    );
    expect(inviteLinkGoneReason(link({ expiresAt: now }), now)).toBe('expired');
    expect(
      inviteLinkGoneReason(link({ expiresAt: new Date('2026-11-22T00:00:00Z') }), now),
    ).toBeNull();
  });
  it('횟수: 다 쓰면 used_up', () => {
    expect(inviteLinkGoneReason(link({ maxUses: 3, uses: 2 }), now)).toBeNull();
    expect(inviteLinkGoneReason(link({ maxUses: 3, uses: 3 }), now)).toBe('used_up');
  });
  it('취소가 가장 먼저 보인다', () => {
    expect(
      inviteLinkGoneReason(link({ revokedAt: now, maxUses: 1, uses: 1, expiresAt: now }), now),
    ).toBe('revoked');
  });
});

describe('차단된 사람은 들어올 수 없다 (assertNotBanned)', () => {
  const tx = (ban: object | null) =>
    ({ workspaceBan: { findUnique: jest.fn().mockResolvedValue(ban) } }) as unknown as Db;
  it('차단 행이 있으면 403 BANNED_FROM_WORKSPACE', async () => {
    const err = await assertNotBanned(tx({ id: 1n }), 1n, 2n).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AppException);
    expect((err as AppException).getStatus()).toBe(403);
    expect((err as AppException).getResponse()).toMatchObject({ code: 'BANNED_FROM_WORKSPACE' });
  });
  it('차단 행이 없으면 통과', async () => {
    await expect(assertNotBanned(tx(null), 1n, 2n)).resolves.toBeUndefined();
  });
});
