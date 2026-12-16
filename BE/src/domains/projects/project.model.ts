// 프로젝트의 응답용 모양과 변환 함수.
// DB 객체를 그대로 응답하지 않는 이유는 domains/users/user.model.ts 상단 주석 참고.
import { displayName } from '../users/profile';
import { iconDataUrl } from '../workspaces/workspace-icon';
import type { TeamRoleBadge } from '../workspaces/workspace.model';
import {
  Prisma,
  Project,
  ProjectMember,
  ProjectMemberRole,
  ProjectStatus,
  User,
  Workspace,
  WorkspaceRole,
} from '../../generated/prisma/client';
import { allowedNextStatuses } from './project-status';

/** DATE 컬럼(due_date) → "YYYY-MM-DD". DB에는 UTC 자정으로 저장되어 있다 */
export const toDateString = (d: Date | null): string | null =>
  d ? d.toISOString().slice(0, 10) : null;

/** "YYYY-MM-DD" → Date (UTC 자정). null이면 null, undefined면 undefined(변경 안 함) */
export const fromDateString = (s: string | null | undefined): Date | null | undefined =>
  s === undefined ? undefined : s === null ? null : new Date(`${s}T00:00:00.000Z`);

/** 사람을 가리킬 때 공통으로 쓰는 짧은 모양 */
export interface PersonRef {
  userId: string; // users.public_id
  name: string;
}

/**
 * 사용자 행 → PersonRef. 주문·납품·시안·공유 링크 응답이 같은 함수를 써서 "사람" 모양이 한 곳에서 정해지게 한다.
 * publicId·name만 받으므로 사용자 행 전체든 일부만 select한 값이든 넘길 수 있다.
 */
/** 사람 한 명 (보이는 이름: 계정 별명이 있으면 별명, users/profile.ts displayName) */
export const toPersonRef = (u: Pick<User, 'publicId' | 'name' | 'nickname'>): PersonRef => ({
  userId: u.publicId,
  name: displayName(u),
});

/**
 * toPersonRef에 넘길 사용자 열만 고르는 select. 응답에 "사람"만 담는 관계(만든 사람·요청한 사람 등)는 include에 `true` 대신 이것을 쓴다.
 * 사용자 행 전체를 읽으면 프로필 사진(avatar BLOB)·배너(banner MEDIUMBLOB)까지 함께 읽혀, 목록이면 행 수만큼 수십 KB씩 DB에서 옮기고
 * Prisma가 행마다 버퍼를 복사한다 (작업실 주문 3000건 목록에서 응답 1초 넘게 걸리던 원인). 응답 모양은 그대로다.
 */
export const PERSON_REF_SELECT = {
  publicId: true,
  name: true,
  nickname: true,
} satisfies Prisma.UserSelect;

/** PERSON_REF_SELECT로 읽은 사용자 (toPersonRef가 받는 모양) */
export type PersonRefUser = Pick<User, 'publicId' | 'name' | 'nickname'>;

export type ProjectWithAssignees = Project & {
  members: (ProjectMember & { user: Pick<User, 'publicId' | 'name'> })[];
};

/** 목록에 보여줄 프로젝트 요약 */
export interface ProjectSummary {
  id: string; // projects.public_id
  title: string;
  clientName: string;
  status: ProjectStatus;
  dueDate: string | null; // YYYY-MM-DD
  assignees: PersonRef[];
  archivedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export const toProjectSummary = (p: ProjectWithAssignees): ProjectSummary => ({
  id: p.publicId,
  title: p.title,
  clientName: p.clientName,
  status: p.status,
  dueDate: toDateString(p.dueDate),
  assignees: p.members
    .filter((m) => m.role === 'ASSIGNEE')
    .map((m) => ({ userId: m.user.publicId, name: m.user.name })),
  archivedAt: p.archivedAt?.toISOString() ?? null,
  createdAt: p.createdAt.toISOString(),
  updatedAt: p.updatedAt.toISOString(),
});

/**
 * 프로젝트를 진행하는 워크스페이스(제작자 팀). 광고주에게는 id 없이 이름만 준다.
 *
 * [광고주에게 워크스페이스 id를 주지 않는 이유]
 *   광고주는 워크스페이스 멤버가 아니라 워크스페이스 API(/workspaces/:wid/...)를 쓸 일이 없다 (API 문서 프로젝트:
 *   "광고주는 워크스페이스를 모르므로 /projects/:pid와 /me/client-projects만 사용"). 쓸 수 없는 내부 식별자를 내보내면
 *   제작자 팀의 다른 자원을 가리키는 값만 늘어난다. 화면에 "어느 제작사와 진행하는지"를 보여 줄 이름만 남긴다.
 */
export type ProjectWorkspaceRef = { id: string; name: string } | { name: string };

/** 프로젝트 상세. 요약 + 소속 워크스페이스 + 내 권한 + 다음 상태 */
export interface ProjectDetail extends ProjectSummary {
  workspace: ProjectWorkspaceRef; // 광고주에게는 { name }만
  createdBy: PersonRef;
  // 내가 바꿀 수 있는 다음 상태 목록 (프론트의 "다음 단계" 버튼용). 상태를 바꿀 수 없는 사람(canEdit: false, 광고주 등)에게는 빈 배열.
  // APPROVED는 MANAGER 이상에게만, 납품 수정 요청이 남아 있으면 DELIVERED·CLOSED는 빠진다 (project-status.ts allowedNextStatuses)
  nextStatuses: ProjectStatus[];
  // 이 프로젝트에서 내 입장. 프론트가 버튼을 보이거나 숨기는 데 쓴다
  myAccess: {
    workspaceRole: WorkspaceRole | null; // 광고주면 null
    projectRole: ProjectMemberRole | null;
    canEdit: boolean; // 수정·상태 변경·브리프 저장·광고주 초대
    canManage: boolean; // 보관·담당자 배정
  };
}

/**
 * @param revisionPending 마지막 납품 회차가 광고주의 수정 요청(REVISION_REQUESTED) 상태인지.
 *   그 동안은 DELIVERED·CLOSED를 다음 상태로 내주지 않는다 (project-status.ts [표 위에 얹는 두 가지 제한])
 */
export const toProjectDetail = (
  p: ProjectWithAssignees & {
    workspace: Pick<Workspace, 'publicId' | 'name'>;
    createdBy: Pick<User, 'publicId' | 'name'>;
  },
  myAccess: ProjectDetail['myAccess'],
  revisionPending = false,
): ProjectDetail => ({
  ...toProjectSummary(p),
  // 워크스페이스 역할이 없는 사람 = 광고주 (워크스페이스 멤버는 광고주가 될 수 없다, access.service.ts requireProject)
  workspace:
    myAccess.workspaceRole === null
      ? { name: p.workspace.name }
      : { id: p.workspace.publicId, name: p.workspace.name },
  createdBy: { userId: p.createdBy.publicId, name: p.createdBy.name },
  // "다음 단계" 버튼은 상태를 바꿀 수 있는 사람(POST /projects/:pid/status, MANAGER·담당자)에게만 의미가 있다.
  // 바꿀 수 없는 사람에게 전이 목록을 주면 누를 수 없는 버튼(눌러도 403)을 그리게 되므로 빈 배열로 준다.
  // 보관 중이어도 canEdit이면 목록은 그대로 준다: 프론트는 archivedAt으로 쓰기 버튼을 숨긴다 (API 문서 보관된 프로젝트)
  // 누를 수 있는 버튼만 주는 것과 같은 이유로, MEMBER에게는 MANAGER만 할 수 있는 APPROVED를 빼고 준다
  nextStatuses: myAccess.canEdit
    ? allowedNextStatuses(p.status, { canManage: myAccess.canManage, revisionPending })
    : [],
  myAccess,
});

/** 프로젝트 참여자 (담당자·광고주) */
export interface ProjectMemberView extends PersonRef {
  uid: string; // 9자리 숫자 UID (users/uid.ts). 같은 프로젝트 사람끼리는 보여도 된다 (이메일·실명을 대신해 알려 주는 값)
  email: string | null; // 광고주가 볼 때 담당자(제작자 팀)의 이메일은 null (toProjectMemberView)
  avatar: string | null; // 프로필 사진 data URL. 없으면 null (광고주에게도 보인다: 이름처럼 화면에 드러내려고 올린 것)
  // 보이는 이름: 담당자는 작업실 별명 → 계정 별명 → 이름, 광고주는 계정 별명 → 이름 (users/profile.ts displayName).
  // name(실명)과 다를 때 화면은 '별명 (이름)'으로 보인다
  displayName: string;
  // 담당자의 팀 역할 (작업실에서 붙인 꾸밈용 역할, 권한과 관계없음). 광고주는 작업실 멤버가 아니라 늘 []
  teamRoles: TeamRoleBadge[];
  role: ProjectMemberRole;
  joinedAt: string;
}

/** 담당자의 작업실 멤버 행에서 쓰는 것: 작업실 별명과 팀 역할 (PROJECT_MEMBER_WS_INCLUDE로 읽는다) */
export type AssigneeWorkspaceInfo = {
  nickname: string | null;
  teamRoles: { teamRole: { publicId: string; name: string; color: string } }[];
};

/**
 * 참여자 행 → 응답. viewerIsClient면 담당자(ASSIGNEE)의 이메일을 null로 가린다 (이름·역할은 그대로).
 *
 * [왜 광고주에게 담당자 이메일을 가리나?]
 *   제작자 팀 사람들의 연락 창구는 이 서비스(시안 의견·수정 요청·알림 메일)다. 광고주에게 팀원 개인 메일 주소까지 주면
 *   팀이 정하지 않은 경로로 연락이 오가고, 팀에서 나간 사람의 주소도 남은 화면에 계속 드러난다. 화면에는 이름·역할이면 충분하다.
 *   광고주끼리의 이메일은 그대로 보여 준다: 같은 광고주 쪽 사람들이고, 팀이 광고주를 초대·제외할 때도 이메일로 구분한다.
 */
export const toProjectMemberView = (
  m: ProjectMember & { user: User },
  viewerIsClient = false,
  ws?: AssigneeWorkspaceInfo | null,
): ProjectMemberView => ({
  userId: m.user.publicId,
  uid: m.user.uid,
  name: m.user.name,
  email: viewerIsClient && m.role === 'ASSIGNEE' ? null : m.user.email,
  avatar: iconDataUrl(m.user.avatar),
  displayName: displayName(m.user, ws?.nickname),
  teamRoles: (ws?.teamRoles ?? []).map(({ teamRole: r }) => ({
    id: r.publicId,
    name: r.name,
    color: r.color,
  })),
  role: m.role,
  joinedAt: m.createdAt.toISOString(),
});

/** GET /me/client-projects: 내가 광고주로 참여한 프로젝트 */
export interface ClientProjectView {
  id: string;
  title: string;
  clientName: string;
  status: ProjectStatus;
  dueDate: string | null;
  // 이 프로젝트를 진행하는 제작자 팀. 이름만 준다 (광고주에게 워크스페이스 id를 주지 않는 이유는 ProjectWorkspaceRef)
  workspace: { name: string };
  // 보관 시각 (보관 안 됐으면 null). 이 목록은 보관된 프로젝트도 보여 주는데, 보관 중에는 브리프 확인·시안 승인 등
  // 광고주의 쓰기도 409 PROJECT_ARCHIVED라서, 목록만 보고도 보관 표시를 하고 그 버튼을 숨길 수 있게 함께 준다
  archivedAt: string | null;
  joinedAt: string;
}
