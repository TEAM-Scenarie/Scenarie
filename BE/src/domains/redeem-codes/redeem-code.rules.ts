// 코드 등록(프로모션 코드·제품 키)의 모양 규칙과 제품 키 만들기. DB·Nest와 관계없는 순수 함수만 둔다 (단위 테스트하기 쉽게).
//
// [두 가지 코드]
//   프로모션 코드(PROMO): 'WELCOME2026'처럼 운영자가 이름을 정한다. 영문 대문자·숫자 4~32자.
//   제품 키(KEY)       : 서버가 뽑는 25자. 사람이 읽고 옮겨 적기 쉽게 XXXXX-XXXXX-XXXXX-XXXXX-XXXXX로 보여 준다.
//   둘 다 대문자, '-' 없이 저장하고 비교한다. 화면(FE2 settings/Redeem.tsx)도 같은 모양으로 보낸다.
//
// [제품 키 글자 모음에서 O·0·I·1을 뺀 이유]
//   손으로 옮겨 적거나 종이·이미지로 받은 키를 칠 때 O와 0, I와 1(그리고 소문자 l)을 헷갈리면 맞는 키가 "없는 코드"가 된다.
//   애초에 그 글자를 쓰지 않으면 헷갈릴 일이 없다. 남은 글자는 32개(A-Z 24 + 2-9 8)라 25자 키의 경우의 수는 32^25 = 2^125:
//   한 사람이 15분에 10번만 틀릴 수 있으므로(redeem-code.service.ts) 맞혀서 찾는 것은 불가능하다.
import { randomInt } from 'node:crypto';

export const KEY_LENGTH = 25;
/** 제품 키에 쓰는 글자 (O·0·I·1 제외, 32자) */
export const KEY_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
/** 프로모션 코드 모양: 영문 대문자·숫자 4~32자 (화면 Redeem.tsx promoOk와 같다) */
export const PROMO_PATTERN = /^[A-Z0-9]{4,32}$/;
/** 제품 키 모양: 영문 대문자·숫자 25자. 받을 때는 O·0·I·1도 받는다 (없는 키가 되어 400 INVALID_CODE, 모양 오류로 따로 알리지 않는다) */
export const KEY_PATTERN = /^[A-Z0-9]{25}$/;

export type CodeKind = 'promo' | 'key';

/**
 * 받은 코드를 저장·비교하는 모양으로 맞춘다: 앞뒤 공백 제거, 대문자, 제품 키의 '-'와 공백 제거.
 * 화면은 이미 이 모양으로 보내지만, API를 직접 부르는 쪽(붙여 넣은 'abcde-fghij-...')도 같은 결과가 되게 한다.
 */
export function normalizeCode(raw: string): string {
  return raw.trim().toUpperCase().replace(/[-\s]/g, '');
}

/** 정규화한 코드가 그 종류의 모양에 맞는지 */
export function codeShapeOk(kind: CodeKind, code: string): boolean {
  return (kind === 'promo' ? PROMO_PATTERN : KEY_PATTERN).test(code);
}

/**
 * 제품 키 하나를 뽑는다. crypto.randomInt를 쓰는 이유: Math.random은 예측할 수 있는 난수라
 * 앞에서 뽑은 키 몇 개로 다음 키를 짐작할 수 있다. randomInt는 글자 모음 크기(32)로 나눌 때 치우침도 없다.
 */
export function generateKey(): string {
  let s = '';
  for (let i = 0; i < KEY_LENGTH; i++) s += KEY_ALPHABET[randomInt(KEY_ALPHABET.length)];
  return s;
}

/** 제품 키 'ABCDE...'(25자) → 'ABCDE-FGHJK-...' 보여 주기용. 다른 길이는 그대로 (25자 프로모션 코드는 부르는 쪽이 종류를 보고 거른다) */
export function formatCode(code: string): string {
  return code.length === KEY_LENGTH ? code.replace(/(.{5})(?=.)/g, '$1-') : code;
}
