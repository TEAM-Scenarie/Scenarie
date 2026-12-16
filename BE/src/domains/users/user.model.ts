// 사용자(User) 모델의 "응답용 모양"과 변환 함수.
//
// [models 폴더의 역할]
//   테이블 정의 자체는 prisma/schema.prisma에 있고, Prisma가 거기서 User 타입을 자동 생성한다.
//   (Flask에서 models/user.py에 db.Model 클래스를 쓰던 것을 Prisma는 schema.prisma 한 파일로 대신함)
//   이 폴더에는 그 DB 모델을 "프론트에 내보낼 때의 모양"과 변환 함수를 둔다.
//
// [왜 DB 객체를 그대로 응답하지 않나?]
//   DB의 User에는 passwordHash, 내부 PK(id: bigint) 같은 절대 내보내면 안 되는 값이 있다.
//   그래서 응답은 항상 toPublicUser()를 거쳐 필요한 필드만 골라서 보낸다.
//   (bigint는 JSON으로 바꿀 수도 없어서 그대로 내보내면 500 오류가 난다)
import {
  AuthProvider,
  AuthProviderType,
  BusinessType,
  User,
  WorkspaceRole,
} from '../../generated/prisma/client';
import { displayName, readContacts, type Contact } from './profile';
import { iconDataUrl } from '../workspaces/workspace-icon';
import { openPii } from '../../core/common/utils/pii';

// Prisma가 만든 DB 모델 타입. 다른 파일에서는 '@prisma/client' 대신 여기서 가져다 쓴다
export type { User };

/** 프론트에 내려가는 사용자 정보 */
export interface PublicUser {
  id: string; // users.public_id (ULID)
  email: string;
  name: string;
  emailVerified: boolean; // email_verified_at이 있으면 true
}

export const toPublicUser = (u: User): PublicUser => ({
  id: u.publicId,
  email: u.email,
  name: u.name,
  emailVerified: u.emailVerifiedAt !== null,
});

// ---------- UID 찾기 (GET /users/by-uid/:uid), UID 초대의 받는 사람 ----------

/**
 * UID로 찾은 사람. UID만 아는 사람(아직 같은 팀이 아님)에게 보여 주는 것이라 이메일·실명 필드는 없다.
 * 보이는 이름은 계정 별명 → 이름 (계정 별명이 없으면 이름이 보이는 것은 화면 어디서나 같다, profile.ts displayName)
 */
export interface UserCard {
  /** users.public_id. 화면이 이름·사진에 사람 카드(GET /users/:id/card)를 붙이는 데 쓴다 (다른 목록의 userId와 같은 값) */
  userId: string;
  uid: string;
  displayName: string;
  avatar: string | null; // 프로필 사진 data URL. 없으면 null
}

export const toUserCard = (
  u: Pick<User, 'publicId' | 'uid' | 'name' | 'nickname' | 'avatar'>,
): UserCard => ({
  userId: u.publicId,
  uid: u.uid,
  displayName: displayName(u),
  avatar: iconDataUrl(u.avatar),
});

// ---------- GET /me ----------

/** 내가 속한 워크스페이스와 내 역할. 프론트가 워크스페이스 전환 메뉴를 그리는 데 쓴다 */
export interface MyWorkspace {
  id: string; // workspaces.public_id
  name: string;
  businessType: BusinessType;
  role: WorkspaceRole; // 이 워크스페이스에서 내 역할 (OWNER / MANAGER / MEMBER)
  nickname: string | null; // 이 작업실에서 쓰는 내 별명 (PATCH /workspaces/:wid/me)
  icon: string | null; // 작업실 아이콘 data URL. 없으면 null (이름 첫 글자로 그린다)
}

/** 내 정보. PublicUser보다 본인에게만 보여줄 값이 더 들어 있다 */
export interface MyProfile extends PublicUser {
  uid: string; // 9자리 숫자 UID. 남에게 알려 주면 이메일 대신 이 값으로 초대받는다 (uid.ts)
  phone: string | null;
  nickname: string | null; // 계정 별명 (profile.ts)
  title: string | null; // 직함
  bio: string | null; // 소개
  contacts: Contact[]; // 연락처 더 두기 (로그인·알림 메일에는 쓰지 않는다)
  avatar: string | null; // 프로필 사진 data URL. 없으면 null (이름 첫 글자로 그린다)
  bannerColor: string | null; // 프로필 카드 배경색 '#rrggbb'. null이면 기본색
  banner: string | null; // 프로필 카드 배경 사진 data URL (960×320 WebP). 있으면 색보다 먼저 보인다
  // 비밀번호 없이 소셜로만 가입한 계정이면 false.
  // 프론트는 false일 때 "비밀번호 변경" 대신 "비밀번호 설정(비밀번호 찾기)"을 보여준다
  hasPassword: boolean;
  lastLoginAt: string | null;
  // 약관·개인정보 수집·이용 동의 시각과 동의한 약관 판 (auth/terms.ts). 약관을 바꾸면 termsVersion이 지금 판과 다른 사람에게 다시 동의를 받는다
  termsAgreedAt: string;
  privacyAgreedAt: string;
  termsVersion: string;
  createdAt: string;
  workspaces: MyWorkspace[];
}

export const toMyProfile = (u: User, workspaces: MyWorkspace[]): MyProfile => ({
  ...toPublicUser(u),
  uid: u.uid,
  phone: openPii(u.phone),
  nickname: u.nickname,
  title: u.title,
  bio: u.bio,
  contacts: readContacts(u.contacts),
  avatar: iconDataUrl(u.avatar),
  bannerColor: u.bannerColor,
  banner: iconDataUrl(u.banner),
  hasPassword: u.passwordHash !== null,
  lastLoginAt: u.lastLoginAt?.toISOString() ?? null,
  termsAgreedAt: u.termsAgreedAt.toISOString(),
  privacyAgreedAt: u.privacyAgreedAt.toISOString(),
  termsVersion: u.termsVersion,
  createdAt: u.createdAt.toISOString(),
  workspaces,
});

// ---------- GET /me/providers ----------

/** 연결된 소셜 계정. provider는 URL과 맞춰 소문자로 내려준다 (google) */
export interface LinkedProvider {
  provider: Lowercase<AuthProviderType>;
  email: string | null; // 소셜 제공자가 알려준 이메일 (없을 수 있음)
  connectedAt: string;
}

export const toLinkedProvider = (p: AuthProvider): LinkedProvider => ({
  provider: p.provider.toLowerCase() as Lowercase<AuthProviderType>,
  email: p.email,
  connectedAt: p.createdAt.toISOString(),
});
