// 중복 요청 방지의 순수 함수 단위 테스트 (헤더 확인, 키 해시, 요청 지문). 실제 흐름은 test/idempotency.e2e-spec.ts
import { AppException } from '../../errors';
import {
  hashIdempotencyKey,
  parseIdempotencyKey,
  requestFingerprint,
  stableJson,
} from './idempotency-key';

const codeOf = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    return ((e as AppException).getResponse() as { code: string }).code;
  }
  return null;
};

describe('parseIdempotencyKey', () => {
  it('헤더가 없으면 null (지금처럼 매번 처리)', () => {
    expect(parseIdempotencyKey(undefined)).toBeNull();
  });

  it('공백 없는 ASCII 1~128자는 그대로 받는다 (UUID·ULID 포함)', () => {
    expect(parseIdempotencyKey('6f1c3a52-6a0e-4c3b-9b1f-0d6c2f7f1a11')).toBe(
      '6f1c3a52-6a0e-4c3b-9b1f-0d6c2f7f1a11',
    );
    expect(parseIdempotencyKey('a')).toBe('a');
    expect(parseIdempotencyKey('x'.repeat(128))).toHaveLength(128);
  });

  it.each(['', 'x'.repeat(129), 'has space', '한글', 'tab\tkey'])(
    '형식이 틀리면 400 VALIDATION_FAILED (%j)',
    (bad) => {
      expect(codeOf(() => parseIdempotencyKey(bad))).toBe('VALIDATION_FAILED');
    },
  );

  it('같은 이름의 헤더가 두 번 오면(배열) 하나의 키로 쓰지 않는다', () => {
    expect(codeOf(() => parseIdempotencyKey(['a', 'b']))).toBe('VALIDATION_FAILED');
  });
});

describe('hashIdempotencyKey', () => {
  it('대소문자를 구별하는 64자 16진수', () => {
    const a = hashIdempotencyKey('abc');
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(hashIdempotencyKey('ABC')).not.toBe(a);
  });
});

describe('stableJson·requestFingerprint', () => {
  it('객체 키 순서와 관계없이 같은 문자열 (배열 순서는 유지, undefined 필드는 빠짐)', () => {
    expect(stableJson({ b: 1, a: { d: [2, 1], c: null } })).toBe(
      stableJson({ a: { c: null, d: [2, 1] }, b: 1, e: undefined }),
    );
    expect(stableJson([1, 2])).not.toBe(stableJson([2, 1]));
  });

  it('메서드·경로·본문 중 하나라도 다르면 다른 지문, 본문 없음과 {}는 같은 지문', () => {
    const base = requestFingerprint('POST', '/api/v1/projects/P/drafts', { title: 'a' });
    expect(requestFingerprint('post', '/api/v1/projects/P/drafts', { title: 'a' })).toBe(base);
    expect(requestFingerprint('POST', '/api/v1/projects/Q/drafts', { title: 'a' })).not.toBe(base);
    expect(requestFingerprint('POST', '/api/v1/projects/P/drafts', { title: 'b' })).not.toBe(base);
    expect(requestFingerprint('POST', '/x', undefined)).toBe(requestFingerprint('POST', '/x', {}));
  });
});
