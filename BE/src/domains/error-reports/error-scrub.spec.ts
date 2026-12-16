import { cleanContext, clip, fingerprintOf, scrub, stripQuery } from './error-scrub';

describe('오류 기록 다듬기 (error-scrub)', () => {
  it('이메일·Bearer·JWT·쿼리의 비밀 값·긴 토큰을 가리고, ULID 같은 공개 ID는 남긴다', () => {
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abcDEF_123-xyz';
    const out = scrub(
      `user hong.gd@example.com failed; Authorization: Bearer abc.def; t=${jwt} ` +
        `/files/x?sig=s3cr3t&v=1 key ${'a'.repeat(40)} project 01JD5Z8Q9ZK2M3N4P5Q6R7S8T9`,
    );
    expect(out).not.toContain('hong.gd@example.com');
    expect(out).toContain('[이메일]');
    expect(out).toContain('Bearer [토큰]');
    expect(out).not.toContain(jwt);
    expect(out).toContain('sig=[가림]');
    expect(out).not.toContain('a'.repeat(40));
    expect(out).toContain('01JD5Z8Q9ZK2M3N4P5Q6R7S8T9');
  });

  it('@ 없는 긴 글자 덩어리도 오래 걸리지 않고, 덩어리 안 이메일은 그대로 가린다', () => {
    const started = Date.now();
    scrub('a'.repeat(50_000));
    expect(Date.now() - started).toBeLessThan(500);
    expect(scrub('id:x.y_z+tag@mail.example.com')).toBe('id:[이메일]');
    // 이메일이 끝난 바로 뒤에 붙은 이메일도 가린다 (예전 g 정규식 하나와 같은 결과)
    expect(scrub('a@b.com%x@c.com a@b.com.x@c.com')).toBe('[이메일][이메일] [이메일][이메일]');
  });

  it('점 없는 eyJ 덩어리도 오래 걸리지 않고, JWT는 예전 정규식과 같은 자리를 가린다', () => {
    const started = Date.now();
    scrub('eyJ-'.repeat(20_000));
    expect(Date.now() - started).toBeLessThan(500);
    const old = /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g;
    for (const s of [
      'x-eyJa.b.c d',
      'x_eyJa.b.c',
      'eyJa.eyJb.c.d',
      'eyJ.a.b eyJa..b eyJa.b',
      'a eyJa.b. q-eyJ_x-eyJy.z.w',
    ]) {
      // 다른 규칙(긴 토큰 등)이 끼지 않는 짧은 값이라 결과가 예전 정규식 하나로 바꾼 것과 같아야 한다
      expect(scrub(s)).toBe(s.replace(old, '[토큰]'));
    }
  });

  it('자르기·쿼리 빼기', () => {
    expect(clip('abcdef', 4)).toBe('abc…');
    expect(clip('abc', 4)).toBe('abc');
    expect(stripQuery('https://scenarie.xyz/p/1?token=x#y')).toBe('https://scenarie.xyz/p/1');
  });

  it('fingerprint는 출처·메시지·첫 스택 줄로 정하고, 그 아래 줄·줄 번호 바뀜과 무관하게 묶는다', () => {
    const a = fingerprintOf('web', 'x', 'TypeError: x\n    at A (a.js:1:2)\n    at B (b.js:3:4)');
    const b = fingerprintOf('web', 'x', 'TypeError: x\n    at A (a.js:1:2)\n    at C (c.js:9:9)');
    expect(a).toBe(b);
    expect(a).toHaveLength(64);
    expect(fingerprintOf('server', 'x', 'TypeError: x\n    at A (a.js:1:2)')).not.toBe(a);
    expect(fingerprintOf('web', 'y', 'TypeError: x\n    at A (a.js:1:2)')).not.toBe(a);
  });

  it('상황 정보는 아는 칸만 남기고, 경로의 쿼리를 떼고, 이메일을 가리고, 길이·개수를 자른다', () => {
    const c = cleanContext({
      name: 'TypeError',
      kind: 'chunk',
      chunk: true,
      queryKeys: ['tab', 'draft', 42],
      routes: ['/projects/1?token=abc', '/me/a@b.com', '/x', '/y'],
      screen: '1280x720',
      online: false,
      sinceLoadMs: 1234.6,
      secret: 'drop me',
    });
    expect(c).toEqual({
      name: 'TypeError',
      kind: 'chunk',
      chunk: true,
      queryKeys: ['tab', 'draft'],
      routes: ['/projects/1', '/me/[이메일]', '/x'],
      screen: '1280x720',
      online: false,
      sinceLoadMs: 1235,
    });
    expect(cleanContext({ kind: 'evil', sinceLoadMs: -5, name: 3 })).toBeNull();
    expect(cleanContext('x')).toBeNull();
    expect(cleanContext([1])).toBeNull();
  });
});
