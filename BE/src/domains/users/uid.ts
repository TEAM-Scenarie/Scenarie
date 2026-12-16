// UID: 게임처럼 남에게 알려 주고 초대받는 9자리 숫자 (users.uid, 첫 자리 0 아님).
//
// [어디서 보이나]
//   내 정보(GET /me), 같은 작업실 팀원 목록, 같은 프로젝트 참여자 목록, UID 찾기(GET /users/by-uid/:uid).
//   UID는 이메일·실명 대신 알려 주는 값이라, UID만으로는 이메일·실명이 드러나지 않게 한다 (user.service.ts findByUid).
// [왜 public_id(ULID)를 쓰지 않나]
//   26자 영문·숫자라 말로 불러 주거나 메신저로 옮겨 적기 어렵다. 9자리 숫자면 게임 친구 코드처럼 쉽게 주고받는다.
//   경로의 :uid(예: /workspaces/:wid/members/:uid)는 지금처럼 users.public_id이고, 이 UID와는 다른 값이다.
import { uniqueIndexOf } from '../../core/common/utils/retryable-tx';
import { randomInt } from 'node:crypto';
import { Prisma } from '../../generated/prisma/client';

/** UID 형식: 9자리 숫자, 첫 자리 0 아님 (100000000 ~ 999999999) */
export const UID_PATTERN = /^[1-9][0-9]{8}$/;

// 새로 뽑아도 계속 겹치면 몇 번까지 다시 뽑는지. 9억 칸 중 겹칠 확률은 가입자 수 / 9억이라 사실상 한 번에 끝난다
const UID_MAX_ATTEMPTS = 5;

/**
 * 새 UID. crypto 난수로 뽑는다 (Math.random은 다음 값을 추측할 수 있어, 갓 가입한 사람의 UID를 짐작하는 데 쓰일 수 있다).
 * 겹치는지는 DB UNIQUE가 판단한다 (createWithUid)
 */
export const newUid = (): string => String(randomInt(100_000_000, 1_000_000_000));

/**
 * 사용자를 만들 때 UID를 붙여 만든다. UID가 이미 있는 값이면(UNIQUE 위반) 다시 뽑아 몇 번 더 시도한다.
 * 다른 UNIQUE 위반(이메일 등)은 그대로 올려 부르는 쪽이 지금처럼 처리하게 한다.
 */
export async function createWithUid<T>(create: (uid: string) => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await create(newUid());
    } catch (e) {
      if (attempt >= UID_MAX_ATTEMPTS || !isUidConflict(e)) throw e;
    }
  }
}

/** users.uid UNIQUE 위반인지 (위반한 인덱스 이름 users_uid_key, uniqueIndexOf) */
const isUidConflict = (e: unknown): boolean =>
  e instanceof Prisma.PrismaClientKnownRequestError &&
  e.code === 'P2002' &&
  uniqueIndexOf(e).includes('uid');

/**
 * UID로 찾거나 초대할 수 있는 계정 조건: 활성 계정 + 이메일 인증을 마친 계정.
 * 탈퇴·정지 계정은 찾을 수 없다 (UID는 탈퇴해도 남는다). 미인증 계정은 초대를 받아도 수락할 수 없고
 * (invitation.service.ts assertRecipient), 그 이메일의 주인이 가입했는지도 확인되지 않았으므로 찾기에서도 뺀다.
 */
export const findableUserWhere = (uid: string): Prisma.UserWhereInput => ({
  uid,
  status: 'ACTIVE',
  deletedAt: null,
  emailVerifiedAt: { not: null },
});
