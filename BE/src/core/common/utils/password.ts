// 비밀번호 해시·검증 유틸. 가입·로그인(auth.service)과 비밀번호 변경(user.service)이 같이 쓴다.
import * as argon2 from 'argon2';
import { randomToken } from './crypto';

/**
 * 비밀번호 해시. argon2id = 현재 권장되는 비밀번호 해시 알고리즘. (명세: argon2id)
 * 해시 결과 문자열에 salt와 설정값이 같이 들어 있어서 따로 저장할 필요가 없다.
 *   예) $argon2id$v=19$m=65536,t=3,p=4$<salt>$<hash>
 */
export const hashPassword = (password: string): Promise<string> =>
  argon2.hash(normalize(password), { type: argon2.argon2id });

/**
 * 해시 전에 유니코드 정규화(NFKC)한다 (NIST SP 800-63B). 한글·악센트 문자는 기기·입력기에 따라 같은 글자가
 * 조합형(NFD)이나 완성형(NFC)으로 들어와, 정규화하지 않으면 맞는 비밀번호인데도 다른 기기에서 틀렸다고 나온다.
 * 영문·숫자·기호만 쓴 비밀번호는 정규화해도 그대로다
 */
const normalize = (password: string) => password.normalize('NFKC');

// 가입되지 않은 계정과 비교할 때 쓰는 가짜 해시. 처음 필요할 때 한 번만 만든다
let dummyHash: Promise<string> | undefined;

/**
 * 비밀번호 검증. hash가 없으면(가입 안 됨, 소셜 전용 계정) 가짜 해시로 똑같이 검증한 뒤 false를 반환한다.
 *
 * [hash가 없는데도 검증 연산을 하는 이유: 타이밍 공격 방지]
 *   argon2 검증은 일부러 느리게(수십 ms) 만든 연산이다.
 *   계정이 없을 때만 바로 false를 돌려주면 응답이 눈에 띄게 빨라져서
 *   "응답 시간"만으로 가입 여부를 알아낼 수 있다.
 */
export async function verifyPassword(hash: string | null | undefined, password: string) {
  if (hash) {
    if (await argon2.verify(hash, normalize(password))) return true;
    // 정규화를 넣기 전에 정규화하지 않은 글자로 저장된 해시: 바뀌는 글자가 있을 때만 원래 글자로 한 번 더 본다
    // (영문·숫자 비밀번호는 같은 문자열이라 다시 보지 않는다). 다음 비밀번호 변경부터는 정규화한 값으로 저장된다
    return normalize(password) !== password && argon2.verify(hash, password);
  }
  dummyHash ??= hashPassword(randomToken());
  await argon2.verify(await dummyHash, password);
  return false;
}

/**
 * 저장된 해시가 지금 설정(argon2id, 라이브러리 기본 m=64MiB·t=3)보다 약한지. 로그인에 성공했을 때 true면 새 설정으로 다시 해시한다.
 * 해시 설정을 올려도 이미 가입한 사람의 해시가 옛 설정에 머물지 않게 (원문 비밀번호는 로그인 순간에만 손에 있다)
 */
export const needsRehash = (hash: string): boolean => {
  try {
    return argon2.needsRehash(hash);
  } catch {
    return true; // argon2 해시 모양이 아니면(다른 방식) 다시 해시한다
  }
};
