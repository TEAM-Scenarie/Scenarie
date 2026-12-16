// 요청 입력 공통 확인 (request-input.ts) 단위 테스트. 실제 HTTP 요청으로 보는 검사는 app.setup.spec.ts에 있다
import { inputProblem, MAX_DEPTH, normalizeToNfc } from './request-input';

/** 깊이 n단계로 중첩된 JSON 문자열 ({"a":{"a":…}}) */
const nestedJson = (n: number) => '{"a":'.repeat(n) + '1' + '}'.repeat(n);
const nestedArrayJson = (n: number) => '['.repeat(n) + '1' + ']'.repeat(n);

describe('inputProblem', () => {
  it('보통 본문·쿼리 값은 문제없음(null)', () => {
    expect(
      inputProblem({ title: '캔들', tags: ['a', 'b'], n: 1, ok: true, none: null }),
    ).toBeNull();
    expect(inputProblem({ deliverables: [{ type: 'PHOTO', count: 3 }] })).toBeNull();
    expect(inputProblem(undefined)).toBeNull();
    expect(inputProblem('plain')).toBeNull();
  });

  it('값이나 키에 짝이 맞지 않는 서로게이트가 있으면 malformed (깊은 곳·배열 안 포함)', () => {
    const lone = String.fromCharCode(0xd800);
    expect(inputProblem({ email: `a${lone}b@example.com` })).toBe('malformed');
    expect(inputProblem({ a: { b: [{ c: lone }] } })).toBe('malformed');
    expect(inputProblem({ [`k${lone}`]: 'v' })).toBe('malformed');
    // JSON 이스케이프로 보낸 값도 파싱하면 같은 문자열이 된다
    expect(inputProblem(JSON.parse('{"name":"a\\ud800b"}'))).toBe('malformed');
    // 짝이 맞는 이모지는 괜찮다
    expect(inputProblem(JSON.parse('{"name":"\\ud83d\\ude00"}'))).toBeNull();
  });

  it(`중첩이 ${MAX_DEPTH}단계를 넘으면 depth (객체·배열 모두)`, () => {
    expect(inputProblem(JSON.parse(nestedJson(MAX_DEPTH)))).toBeNull();
    expect(inputProblem(JSON.parse(nestedJson(MAX_DEPTH + 2)))).toBe('depth');
    expect(inputProblem(JSON.parse(nestedArrayJson(MAX_DEPTH + 2)))).toBe('depth');
  });

  it('아주 깊은 값(10만 단계)도 이 검사 자체는 호출 스택을 넘기지 않는다', () => {
    const deep = JSON.parse(nestedArrayJson(100_000)) as unknown;
    expect(() => inputProblem(deep)).not.toThrow();
    expect(inputProblem(deep)).toBe('depth');
  });

  it('__proto__·constructor·prototype 키는 깊이와 관계없이 key', () => {
    // JSON.parse는 "__proto__"를 프로토타입이 아니라 자기 속성으로 만든다
    expect(inputProblem(JSON.parse('{"__proto__":{"x":1}}'))).toBe('key');
    expect(inputProblem(JSON.parse('{"a":[{"constructor":{"prototype":1}}]}'))).toBe('key');
    expect(inputProblem({ prototype: 1 })).toBe('key');
    // 값으로 쓰인 같은 글자는 문제없다
    expect(inputProblem({ note: '__proto__', tags: ['constructor'] })).toBeNull();
  });
});

describe('normalizeToNfc', () => {
  const nfd = (s: string) => s.normalize('NFD');

  it('본문·쿼리의 문자열을 깊은 곳·배열 안까지 NFC로 바꾼다', () => {
    const body = {
      title: nfd('캔들 촬영'),
      brief: { keywords: [nfd('따뜻한'), nfd('밝은')], items: [{ note: nfd('메모') }] },
      count: 3,
      none: null,
    };
    expect(body.title).not.toBe('캔들 촬영');
    normalizeToNfc(body);
    expect(body).toEqual({
      title: '캔들 촬영',
      brief: { keywords: ['따뜻한', '밝은'], items: [{ note: '메모' }] },
      count: 3,
      none: null,
    });
  });

  it('비밀번호·토큰 필드는 받은 그대로 둔다 (어느 깊이든)', () => {
    const body = {
      password: nfd('비밀번호한글'),
      currentPassword: nfd('현재'),
      newPassword: nfd('새것'),
      token: nfd('토큰'),
      nested: { password: nfd('공유비번') },
      name: nfd('홍길동'),
    };
    normalizeToNfc(body);
    expect(body.password).toBe(nfd('비밀번호한글'));
    expect(body.currentPassword).toBe(nfd('현재'));
    expect(body.newPassword).toBe(nfd('새것'));
    expect(body.token).toBe(nfd('토큰'));
    expect(body.nested.password).toBe(nfd('공유비번'));
    expect(body.name).toBe('홍길동');
  });

  it('키 이름은 바꾸지 않는다', () => {
    const body: Record<string, unknown> = { [nfd('키')]: 'v' };
    normalizeToNfc(body);
    expect(Object.keys(body)).toEqual([nfd('키')]);
  });
});
