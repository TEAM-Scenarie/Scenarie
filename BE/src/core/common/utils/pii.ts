// 개인정보 칸 암호화 (전화번호·탈퇴자 결제 기록의 이메일·이름). sealed-secret.ts(AES-256-GCM)를 .env PII_SECRET_KEY로 쓴다.
//
// [왜 칸 단위로 암호화하나]  DB 백업이나 표 하나가 새도 연락처가 바로 읽히지 않게 한다. 서버는 화면에 다시 보여 줘야 해서 해시가 아니라 암호화다.
// [이메일 칸은 왜 안 하나]  로그인·초대·메일 대기열·감사 기록이 모두 이메일로 찾고 같은 값이 여러 표에 복사돼 있다.
//   users 한 칸만 암호화하면 다른 표에 원문이 그대로 남아 막는 효과는 작고, 모든 조회를 바꿔야 해서 깨질 곳이 많다.
//   이메일·전화는 법정 암호화 대상(고유식별정보·비밀번호·계좌 등)도 아니다. 그래서 전화번호처럼 한 곳에만 있는 값부터 한다.
// [키 바꾸기]  새 키를 PII_SECRET_KEY에, 옛 키를 PII_SECRET_KEY_OLD에 둔다. 읽을 때 새 키로 안 풀리면 옛 키로 푼다.
//   다음에 그 행을 저장할 때 새 키로 다시 암호화된다 (전부 옮긴 뒤 OLD를 지운다).
// [키를 서버 시작 때 넘기지 않고 process.env에서 읽는 이유]  user.model.ts 같은 순수 변환 함수에서도 풀어야 한다.
//   값의 검사는 env.validation.ts가 시작할 때 이미 했다.
import { createHmac } from 'node:crypto';
import { openSecret, sealSecret } from './sealed-secret';

const SEALED = /^v1\.[\w-]+\.[\w-]+\.[\w-]*$/;

// 비워 두면(개발·테스트) JWT 비밀키에서 파생한다. 운영은 env.validation.ts가 PII_SECRET_KEY를 꼭 요구한다
const keyNow = () => process.env.PII_SECRET_KEY || `pii:${process.env.JWT_ACCESS_SECRET ?? ''}`;
const keyOld = () => process.env.PII_SECRET_KEY_OLD || '';
const indexKey = () =>
  process.env.PII_INDEX_KEY || `pii-index:${process.env.JWT_ACCESS_SECRET ?? ''}`;

export const isSealed = (v: string) => SEALED.test(v);

/** 원문 → 저장 값. null은 그대로 */
export function sealPii(v: string): string;
export function sealPii(v: string | null): string | null;
export function sealPii(v: string | null): string | null {
  return v === null ? null : sealSecret(Buffer.from(v, 'utf8'), keyNow());
}

/**
 * 저장 값 → 원문. 암호화되지 않은 값은 그대로 돌려준다:
 * 배포 직후 기존 행을 암호화하는 짧은 사이(pii-backfill.ts)에도 화면이 깨지지 않게
 */
export function openPii(v: string): string;
export function openPii(v: string | null): string | null;
export function openPii(v: string | null): string | null {
  if (v === null || !isSealed(v)) return v;
  try {
    return openSecret(v, keyNow()).toString('utf8');
  } catch (e) {
    if (!keyOld()) throw e;
    return openSecret(v, keyOld()).toString('utf8');
  }
}

/**
 * 암호화한 칸을 정확히 같은 값으로 찾기 위한 색인 (블라인드 인덱스, HMAC-SHA256 hex 64자).
 * 앞뒤 공백을 지우고 소문자로 맞춘 값으로 만든다. 일부만 같은 값(부분 검색)은 찾을 수 없다.
 * 키(PII_INDEX_KEY)는 암호화 키와 따로 둔다: 색인 키가 새도 원문을 풀 수는 없게
 */
export const piiIndex = (v: string) =>
  createHmac('sha256', indexKey()).update(v.trim().toLowerCase()).digest('hex');
