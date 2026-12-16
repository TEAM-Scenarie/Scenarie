// ID·토큰 생성과 해시 유틸.
import { createHash, randomBytes } from 'node:crypto';
import { ulid } from 'ulid';

/**
 * 외부 노출용 ID (ULID, 26자). 예: 01JB2Q7Z8X...
 *
 * [왜 PK(숫자)를 그대로 안 쓰나?]
 *   /projects/1, /projects/2 처럼 순번이 보이면 다른 ID를 쉽게 추측할 수 있고,
 *   가입자 수·프로젝트 수 같은 내부 정보도 짐작된다.
 *   ULID는 추측이 어렵고, 시간순으로 정렬되며, UUID보다 짧다.
 */
export const newPublicId = (): string => ulid();

/**
 * SHA-256 해시 (64자 hex).
 * 토큰(refresh, 이메일 인증 등)은 원문 대신 이 해시만 DB에 저장한다.
 * DB가 유출돼도 해시로는 원래 토큰을 만들 수 없으므로 바로 악용할 수 없다.
 */
export const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex');

/**
 * 추측 불가능한 랜덤 토큰. 32바이트 = 256비트.
 * base64url: URL·쿠키에 그대로 넣어도 깨지지 않는 문자(A-Z a-z 0-9 - _)만 사용한다.
 */
export const randomToken = (bytes = 32): string => randomBytes(bytes).toString('base64url');
