// 비밀번호 해시·검증의 유니코드 정규화 (password.ts normalize)
import * as argon2 from 'argon2';
import { hashPassword, verifyPassword } from './password';

describe('비밀번호 유니코드 정규화', () => {
  const nfc = '비밀번호한글1234'.normalize('NFC');
  const nfd = nfc.normalize('NFD');

  it('완성형(NFC)으로 만든 비밀번호를 조합형(NFD)으로 넣어도 맞는다', async () => {
    const hash = await hashPassword(nfc);
    expect(nfd).not.toBe(nfc);
    expect(await verifyPassword(hash, nfd)).toBe(true);
    expect(await verifyPassword(hash, '다른비밀번호1234')).toBe(false);
  });

  it('정규화 전에 원래 글자로 저장된 해시도 그대로 맞는다', async () => {
    const legacy = await argon2.hash(nfd, { type: argon2.argon2id });
    expect(await verifyPassword(legacy, nfd)).toBe(true);
  });
});
