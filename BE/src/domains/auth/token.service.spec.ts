import { withinReuseGrace } from './token.service';

describe('withinReuseGrace (refresh 회전 유예)', () => {
  const revokedAt = new Date('2026-10-30T00:00:00.000Z');
  const after = (ms: number) => new Date(revokedAt.getTime() + ms);

  it('폐기된 지 유예 시간 안이면 true, 지나면 false', () => {
    expect(withinReuseGrace(revokedAt, after(0), 10_000)).toBe(true);
    expect(withinReuseGrace(revokedAt, after(10_000), 10_000)).toBe(true);
    expect(withinReuseGrace(revokedAt, after(10_001), 10_000)).toBe(false);
  });

  it('유예 시간이 0이면 항상 false (유예 끔)', () => {
    expect(withinReuseGrace(revokedAt, after(0), 0)).toBe(false);
  });

  it('폐기 시각이 지금보다 뒤(시계 차이)여도 유예 안으로 본다', () => {
    expect(withinReuseGrace(revokedAt, after(-500), 10_000)).toBe(true);
  });
});
