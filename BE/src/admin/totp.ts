// 관리자 2단계 인증(TOTP, RFC 6238)과 그 비밀값 암호화. 의존성 없이 node:crypto만 쓴다.
//
// [TOTP가 하는 일]
//   관리자와 서버가 같은 비밀값(20바이트)을 나눠 갖고, "지금 시각 ÷ 30초" 칸 번호를 HMAC-SHA1로 섞어 6자리 숫자를 만든다.
//   휴대폰 인증 앱(Google Authenticator·1Password 등)이 같은 계산을 하므로, 비밀번호가 새도 그 휴대폰이 없으면 로그인할 수 없다.
//   - SHA1·6자리·30초: 거의 모든 인증 앱의 기본값이라 이 값만 쓴다 (다른 값은 앱마다 지원이 들쭉날쭉하다)
//   - ±1칸(앞뒤 30초)까지 받는다: 휴대폰과 서버 시계가 조금 어긋나도, 코드를 치는 사이에 칸이 바뀌어도 통과하게
//   - 이미 받은 칸 번호(lastStep) 이하는 받지 않는다: 어깨너머로 본 코드를 같은 30초 안에 다시 쓰지 못하게 (RFC 6238 5.2)
//
// [비밀값을 DB에 암호화해 두는 이유]
//   비밀번호처럼 해시로 둘 수 없다(서버가 원문으로 코드를 계산해야 한다). DB 백업이 새도 비밀값을 바로 쓰지 못하게
//   .env의 ADMIN_SECRET_KEY로 AES-256-GCM 암호화해 둔다. GCM은 내용이 바뀌면 풀기 자체가 실패해(인증 태그) 바꿔치기도 막는다.
//   키는 ADMIN_SECRET_KEY 문자열(32자 이상)의 SHA-256으로 32바이트를 만든다: 운영자가 hex·base64 어느 모양으로 적어도 같은 규칙.
//   ADMIN_TOKEN에서 키를 끌어오지 않는 이유: ADMIN_TOKEN은 첫 관리자 만들기에만 쓰는 값이라 바꾸거나 비워도 되어야 하는데,
//   거기서 키를 얻으면 바꾸는 순간 모든 관리자의 2단계 인증이 풀리지 않게 된다.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export const TOTP_PERIOD_SEC = 30;
export const TOTP_DIGITS = 6;
const WINDOW = 1; // 앞뒤로 받는 칸 수

// RFC 4648 base32 (인증 앱이 비밀값을 이 글자로 받는다). 패딩 '='는 쓰지 않는다 (otpauth 주소 관례)
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Encode(buf: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(text: string): Buffer {
  const clean = text.replace(/[\s=]/g, '').toUpperCase();
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const i = B32.indexOf(ch);
    if (i < 0) throw new Error('base32가 아닌 글자');
    value = (value << 5) | i;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/** 새 비밀값 20바이트 (RFC 4226 권장 길이 = HMAC-SHA1 출력 길이) */
export const newTotpSecret = (): Buffer => randomBytes(20);

/** HOTP (RFC 4226): 칸 번호 counter의 코드. digits는 테스트(RFC 예시 8자리)를 위해 받는다 */
export function hotp(secret: Buffer, counter: number, digits = TOTP_DIGITS): string {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const mac = createHmac('sha1', secret).update(msg).digest();
  const offset = mac[mac.length - 1] & 0x0f;
  const bin = (mac.readUInt32BE(offset) & 0x7fffffff) % 10 ** digits;
  return String(bin).padStart(digits, '0');
}

/** 그 시각(ms)의 30초 칸 번호 */
export const totpStep = (nowMs: number): number => Math.floor(nowMs / 1000 / TOTP_PERIOD_SEC);

/** 그 시각의 코드 (테스트·QA 스크립트용. 서버 검증은 verifyTotp) */
export const totpAt = (secret: Buffer, nowMs: number, digits = TOTP_DIGITS): string =>
  hotp(secret, totpStep(nowMs), digits);

/**
 * 받은 코드가 맞으면 맞은 칸 번호, 아니면 null. 지금 칸 ±1칸 중 lastStep보다 큰 칸만 본다 (위 [TOTP가 하는 일]).
 * 비교는 timingSafeEqual: 몇 번째 글자까지 맞았는지가 응답 시간으로 새지 않게.
 */
export function verifyTotp(
  secret: Buffer,
  code: string,
  nowMs: number,
  lastStep: number | null = null,
): number | null {
  if (!/^\d{6}$/.test(code)) return null;
  const now = totpStep(nowMs);
  for (let step = now - WINDOW; step <= now + WINDOW; step++) {
    if (lastStep !== null && step <= lastStep) continue;
    if (timingSafeEqual(Buffer.from(hotp(secret, step)), Buffer.from(code))) return step;
  }
  return null;
}

/** 인증 앱에 넣는 주소 (QR 코드 내용). 앱 목록에 'Scenarie Admin (이메일)'로 보인다 */
export function otpauthUri(secret: Buffer, email: string): string {
  const issuer = 'Scenarie Admin';
  const label = encodeURIComponent(`${issuer}:${email}`);
  const q = new URLSearchParams({
    secret: base32Encode(secret),
    issuer,
    algorithm: 'SHA1',
    digits: String(TOTP_DIGITS),
    period: String(TOTP_PERIOD_SEC),
  });
  return `otpauth://totp/${label}?${q.toString()}`;
}

// ---------- 비밀값 암호화 (위 [비밀값을 DB에 암호화해 두는 이유]) ----------
// 계산은 core/common/utils/sealed-secret.ts로 옮겼다 (결제 빌링키 암호화와 같이 쓴다). 키는 ADMIN_SECRET_KEY 그대로
export { openSecret, sealSecret } from '../core/common/utils/sealed-secret';
