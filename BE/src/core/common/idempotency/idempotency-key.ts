// 중복 요청 방지(Idempotency-Key)의 순수 함수: 헤더 값 확인, 요청 지문 만들기. (DB를 쓰지 않는다, idempotency-key.spec.ts)
// 실제 처리(키 잡기·응답 저장·다시 돌려주기)는 idempotency.interceptor.ts.
import { createHash } from 'node:crypto';
import { AppException } from '../../errors';

/** 요청 헤더 이름 (Express는 헤더 이름을 소문자로 바꿔 둔다) */
export const IDEMPOTENCY_HEADER = 'idempotency-key';
/** 저장한 응답을 다시 돌려줄 때 붙이는 응답 헤더 (값: "true") */
export const IDEMPOTENT_REPLAYED_HEADER = 'Idempotent-Replayed';
/** 키의 최대 길이. UUID(36자)·ULID(26자)가 넉넉히 들어가고, 그 밖의 표기도 받을 수 있게 */
export const IDEMPOTENCY_KEY_MAX = 128;
/** 같은 키를 기억하는 시간: 만든 지 24시간. 그 뒤에 같은 키로 오면 새 요청으로 처리한다 */
export const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;

// 공백을 뺀 보이는 ASCII(0x21~0x7E) 1~128자.
// [공백·한글을 받지 않는 이유]
//   Node는 같은 이름의 헤더가 두 번 오면 ", "로 이어 붙인다. 공백을 받지 않으면 이렇게 합쳐진 값이 하나의 키로 쓰이지 않고 400이 된다.
//   HTTP 헤더 값의 비 ASCII 글자는 프록시·브라우저마다 다르게 다뤄져(Latin-1로 읽음 등) 같은 키가 다른 값으로 도착할 수 있다.
const KEY_PATTERN = /^[\x21-\x7e]+$/;

/**
 * Idempotency-Key 헤더 값 확인. 헤더가 없으면 null (지금처럼 매번 처리), 형식이 틀리면 400 VALIDATION_FAILED.
 * 키는 글자 그대로(대소문자 구별) 비교한다.
 */
export function parseIdempotencyKey(raw: string | string[] | undefined): string | null {
  if (raw === undefined) return null;
  const value = Array.isArray(raw) ? raw.join(', ') : raw;
  if (value.length === 0 || value.length > IDEMPOTENCY_KEY_MAX || !KEY_PATTERN.test(value)) {
    throw new AppException(
      'VALIDATION_FAILED',
      `Idempotency-Key 헤더는 공백 없는 영문·숫자·기호(ASCII) 1~${IDEMPOTENCY_KEY_MAX}자여야 해요. 누를 때마다 새 UUID를 보내 주세요.`,
    );
  }
  return value;
}

/** 키 원문 → 저장할 해시 (SHA-256 16진수 64자). 대소문자를 가리지 않는 DB 비교 규칙에서도 글자 그대로 구별되게 */
export const hashIdempotencyKey = (key: string): string =>
  createHash('sha256').update(key, 'utf8').digest('hex');

/**
 * 키 순서와 관계없이 같은 값이면 같은 문자열이 되는 JSON 표기.
 * 프론트가 같은 본문을 다시 보낼 때 객체 키 순서가 달라질 수 있어(직렬화 방식·라이브러리), 순서를 정렬해 지문을 만든다.
 * 배열 순서는 의미가 있으므로 그대로 둔다. undefined인 필드는 JSON.stringify와 같이 빠진다.
 */
export function stableJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map((v) => stableJson(v ?? null)).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(',')}}`;
}

/**
 * 요청 지문 = SHA-256(메서드 + 경로(쿼리 포함) + 본문). 같은 키가 다른 요청에 쓰였는지 판단한다.
 * 본문이 없는 요청(undefined·null)은 빈 객체와 같게 본다: 본문 없이 보낸 요청과 {}를 보낸 요청은 같은 요청이다.
 * 본문은 검증(ValidationPipe) 전의 값이다. 검증 뒤의 값(공백을 자른 제목 등)으로 비교하지 않는 이유는, 인터셉터가 검증보다
 * 먼저 돌기 때문이고, 같은 클릭의 재전송이면 보낸 본문이 글자까지 같기 때문이다.
 */
export function requestFingerprint(method: string, url: string, body: unknown): string {
  return createHash('sha256')
    .update(`${method.toUpperCase()} ${url}\n${stableJson(body ?? {})}`, 'utf8')
    .digest('hex');
}
