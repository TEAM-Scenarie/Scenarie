// 비밀값(관리자 2단계 인증 비밀값·결제 빌링키)을 DB에 넣기 전에 AES-256-GCM으로 암호화하고 푸는 함수. 의존성 없이 node:crypto만 쓴다.
//
// [왜 해시가 아니라 암호화인가]  서버가 원문을 다시 써야 하는 값이다 (TOTP 코드 계산, 빌링키로 결제). DB 백업이 새도 바로 쓰지 못하게
//   .env의 키(ADMIN_SECRET_KEY·BILLING_SECRET_KEY)로 암호화해 둔다. GCM은 내용이 바뀌면 풀기 자체가 실패해(인증 태그) 바꿔치기도 막는다.
//   키는 그 문자열(32자 이상)의 SHA-256으로 32바이트를 만든다: 운영자가 hex·base64 어느 모양으로 적어도 같은 규칙.
//   처음에는 src/admin/totp.ts에 있었고, 결제(domains/billing)도 쓰게 되어 여기로 옮겼다 (totp.ts는 다시 내보낸다).
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

const keyOf = (secretKey: string) => createHash('sha256').update(secretKey).digest();

/** 'v1.<iv>.<tag>.<암호문>' (모두 base64url). 앞의 v1은 나중에 방식을 바꿀 때 옛 값을 알아보려고 */
export function sealSecret(plain: Buffer, secretKey: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', keyOf(secretKey), iv);
  const ct = Buffer.concat([c.update(plain), c.final()]);
  return ['v1', iv, c.getAuthTag(), ct]
    .map((p) => (typeof p === 'string' ? p : p.toString('base64url')))
    .join('.');
}

/** sealSecret의 반대. 키가 다르거나 값이 바뀌었으면 예외 (GCM 인증 태그) */
export function openSecret(sealed: string, secretKey: string): Buffer {
  const [v, iv, tag, ct] = sealed.split('.');
  if (v !== 'v1' || !iv || !tag || ct === undefined) throw new Error('알 수 없는 비밀값 형식');
  // authTagLength: 태그 길이를 16바이트로 못 박는다. 정하지 않으면 Node가 4바이트처럼 짧은 태그도 받아,
  // DB 값을 바꿀 수 있는 쪽이 짧은 태그를 맞혀 보는 방식으로 위조할 여지가 생긴다
  const d = createDecipheriv('aes-256-gcm', keyOf(secretKey), Buffer.from(iv, 'base64url'), {
    authTagLength: 16,
  });
  d.setAuthTag(Buffer.from(tag, 'base64url'));
  return Buffer.concat([d.update(Buffer.from(ct, 'base64url')), d.final()]);
}
