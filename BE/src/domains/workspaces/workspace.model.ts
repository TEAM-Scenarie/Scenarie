// 워크스페이스·멤버의 응답용 모양과 변환 함수.
// DB 객체를 그대로 응답하지 않는 이유는 domains/users/user.model.ts 상단 주석 참고.
import { iconDataUrl } from './workspace-icon';
import { displayName, readContacts, type Contact } from '../users/profile';
import {
  BusinessType,
  Prisma,
  TeamRole,
  Workspace,
  WorkspaceRole,
} from '../../generated/prisma/client';

/** 워크스페이스 정보 + 그 안에서 내 역할 */
export interface WorkspaceView {
  id: string; // workspaces.public_id
  name: string;
  businessType: BusinessType;
  myRole: WorkspaceRole; // 프론트가 역할에 따라 버튼(설정, 초대 등)을 보이거나 숨기는 데 쓴다
  memberCount: number;
  icon: string | null; // 작업실 아이콘 data URL (<img src>에 그대로). 없으면 null
  createdAt: string;
}

export const toWorkspaceView = (
  w: Workspace,
  myRole: WorkspaceRole,
  memberCount: number,
): WorkspaceView => ({
  id: w.publicId,
  name: w.name,
  businessType: w.businessType,
  myRole,
  memberCount,
  icon: iconDataUrl(w.icon),
  createdAt: w.createdAt.toISOString(),
});

/** 워크스페이스 멤버 한 명 */
export interface MemberView {
  userId: string; // users.public_id. 역할 변경·제거 API의 :uid에 이 값을 넣는다
  uid: string; // 9자리 숫자 UID (users/uid.ts). 경로의 :uid(userId)와는 다른 값이다
  name: string; // 이름 (가입할 때 적은 실명)
  displayName: string; // 이 작업실에서 보이는 이름: 작업실 별명 → 계정 별명 → 이름 (users/profile.ts)
  nickname: string | null; // 이 작업실에서 쓰는 별명
  title: string | null; // 직함
  bio: string | null; // 소개
  contacts: Contact[]; // 연락처 더 두기 (같은 작업실 팀원에게만 보인다)
  email: string; // 같은 팀끼리는 연락을 위해 이메일을 보여준다
  avatar: string | null; // 프로필 사진 data URL. 없으면 null
  // 프로필 카드 배경 (이름을 눌러 뜨는 카드에 쓴다). shortcut: 사진은 data URL이라 팀원이 많으면 목록 응답이 커진다 — 커지면 별도 주소(서명 URL)로 뺀다
  bannerColor: string | null;
  banner: string | null;
  role: WorkspaceRole;
  teamRoles: TeamRoleBadge[]; // 붙은 팀 역할 (꾸밈용, 권한과 관계없음). 역할 순서(position)대로
  joinedAt: string;
}

/** OWNER 넘기기 결과 */
export interface TransferOwnershipResult {
  owner: MemberView; // 새 OWNER
  me: MemberView | null; // 넘긴 뒤 내 멤버 정보. 나가기(LEAVE)를 골랐으면 null
}

/**
 * MemberView를 만들 때 멤버 행과 함께 읽어 올 것. 멤버를 읽어 toMemberView에 넘기는 곳은 모두 이 include를 쓴다
 * (팀 역할은 역할 순서대로 정렬해 가져와, 화면이 다시 정렬하지 않아도 되게 한다)
 */
export const MEMBER_INCLUDE = {
  // 사용자 행은 화면에 보이는 칸만 읽는다. user: true로 통째로 읽으면 비밀번호 해시·2단계 인증 비밀 같은 칸까지
  // 메모리에 올라와, 실수로 응답·로그에 섞일 길이 생긴다. 새 칸이 필요하면 toMemberView와 함께 여기에 더한다
  user: {
    select: {
      publicId: true,
      uid: true,
      name: true,
      nickname: true,
      title: true,
      bio: true,
      contacts: true,
      email: true,
      avatar: true,
      bannerColor: true,
      banner: true,
    },
  },
  teamRoles: { include: { teamRole: true }, orderBy: { teamRole: { position: 'asc' } } },
} satisfies Prisma.WorkspaceMemberInclude;

export type MemberWithProfile = Prisma.WorkspaceMemberGetPayload<{
  include: typeof MEMBER_INCLUDE;
}>;

export const toMemberView = (m: MemberWithProfile): MemberView => ({
  userId: m.user.publicId,
  uid: m.user.uid,
  name: m.user.name,
  displayName: displayName(m.user, m.nickname),
  nickname: m.nickname,
  title: m.user.title,
  bio: m.user.bio,
  contacts: readContacts(m.user.contacts),
  email: m.user.email,
  avatar: iconDataUrl(m.user.avatar),
  bannerColor: m.user.bannerColor,
  banner: iconDataUrl(m.user.banner),
  role: m.role,
  teamRoles: m.teamRoles.map(({ teamRole: r }) => ({
    id: r.publicId,
    name: r.name,
    color: r.color,
  })),
  joinedAt: m.createdAt.toISOString(),
});

/** 팀원 이름 옆에 붙는 팀 역할 표시 (MemberView.teamRoles 한 칸) */
export interface TeamRoleBadge {
  id: string; // team_roles.public_id
  name: string;
  color: string; // '#rrggbb' (workspace.schema.ts TEAM_ROLE_COLORS 중 하나)
}

/** 팀 역할 목록 한 칸 (GET /workspaces/:wid/team-roles) */
export interface TeamRoleView extends TeamRoleBadge {
  position: number; // 보이는 순서 (0부터, 작은 것이 앞)
  memberCount: number; // 이 역할을 받은 팀원 수
}

export const toTeamRoleView = (r: TeamRole, memberCount: number): TeamRoleView => ({
  id: r.publicId,
  name: r.name,
  color: r.color,
  position: r.position,
  memberCount,
});

type PersonLite = { publicId: string; name: string; nickname: string | null };

/** 차단 목록 한 줄 (GET /workspaces/:wid/bans) */
export interface BanView {
  user: { id: string; name: string };
  reason: string | null;
  bannedBy: { id: string; name: string };
  createdAt: Date;
}

const personLite = (u: PersonLite) => ({ id: u.publicId, name: u.nickname ?? u.name });

export const toBanView = (b: {
  reason: string | null;
  createdAt: Date;
  user: PersonLite;
  bannedBy: PersonLite;
}): BanView => ({
  user: personLite(b.user),
  reason: b.reason,
  bannedBy: personLite(b.bannedBy),
  createdAt: b.createdAt,
});

/** 작업실 초대 링크 (GET /workspaces/:wid/invite-links). url은 웹 주소 (/invite/:code) */
export interface InviteLinkView {
  id: string;
  code: string;
  url: string;
  expiresAt: Date | null;
  maxUses: number | null;
  uses: number;
  /** 지금 쓸 수 있는가. 아니면 reason: revoked | expired | used_up */
  valid: boolean;
  reason: string | null;
  createdBy: { id: string; name: string };
  createdAt: Date;
}

/** 초대 링크 미리보기 (GET /invite-links/:code, 로그인 없이). 쓸 수 없는 링크도 이유와 함께 200 */
export interface InviteLinkPreview {
  valid: boolean;
  reason: 'not_found' | 'revoked' | 'expired' | 'used_up' | null;
  workspace: { id: string; name: string; icon: string | null; memberCount: number } | null;
}
