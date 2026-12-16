// 초대(invitations)의 응답용 모양과 변환 함수.
//
// [초대 종류]
//   WORKSPACE      : 팀원 초대. 수락하면 workspace_members에 MANAGER/MEMBER로 추가
//   PROJECT_CLIENT : 광고주 초대. 수락하면 project_members에 CLIENT로 추가 (워크스페이스 멤버는 아님)
//
// 토큰 원문은 DB에 없고(해시만 저장) 응답에도 절대 넣지 않는다. 토큰은 초대 메일로만 전달된다.
import {
  Invitation,
  InvitationRole,
  InvitationStatus,
  InvitationType,
  Project,
  User,
  Workspace,
} from '../../generated/prisma/client';
import { ProjectWorkspaceRef } from '../projects/project.model';
import { displayName } from '../users/profile';
import { toUserCard, UserCard } from '../users/user.model';

/** 초대 + 화면에 보여줄 관계 정보(워크스페이스명, 프로젝트명, 초대한 사람) */
export type InvitationWithRelations = Invitation & {
  workspace: Workspace;
  project: Project | null;
  invitedBy: User;
  invitee: User | null; // UID로 보낸 초대의 받는 사람 (이메일 초대는 null)
};

export interface InvitationView {
  id: string; // invitations.public_id. 취소·수락·거절 API의 :iid에 이 값을 넣는다
  type: InvitationType;
  role: InvitationRole;
  // 초대받은 이메일. 이 이메일로 로그인해야 수락할 수 있다.
  // UID로 보낸 초대는 초대한 쪽 응답(초대 목록·초대 생성)에서 null이다 (아래 invitee, toInvitationView [UID 초대])
  email: string | null;
  // UID로 보낸 초대의 받는 사람 { uid, displayName, avatar }. 이메일 초대는 null
  invitee: UserCard | null;
  // DB에는 PENDING으로 남아 있어도 만료 시각이 지났으면 EXPIRED로 보여준다
  // (만료를 처리하는 배치 작업 없이, 조회할 때 계산한다)
  status: InvitationStatus;
  // 워크스페이스 초대는 { id, name }, 광고주 초대(PROJECT_CLIENT)는 { name }만 (아래 toInvitationView 설명)
  workspace: ProjectWorkspaceRef;
  project: { id: string; title: string } | null; // PROJECT_CLIENT일 때만
  invitedBy: { name: string };
  expiresAt: string;
  createdAt: string;
}

const effectiveStatus = (inv: Invitation, now = new Date()): InvitationStatus =>
  inv.status === 'PENDING' && inv.expiresAt <= now ? 'EXPIRED' : inv.status;

/**
 * 초대를 응답 모양으로 바꾼다.
 *
 * [광고주 초대에는 워크스페이스 id를 넣지 않는 이유]
 *   광고주(CLIENT)는 워크스페이스 멤버가 아니라 워크스페이스 API(/workspaces/:wid/...)를 쓸 수 없고, 프로젝트 화면도 광고주에게는
 *   워크스페이스를 이름만 보여 준다 (projects/project.model.ts ProjectWorkspaceRef). 그런데 초대 응답(로그인 없이 보는 메일 링크 조회,
 *   /me/invitations 목록)에만 id가 들어 있으면, 광고주가 될 사람에게 쓸 수 없는 내부 식별자를 따로 알려 주는 셈이 된다.
 *   그래서 광고주 초대는 어디서 내보내든(받는 사람·보낸 팀 모두) { name }만 넣는다. 보낸 팀(MANAGER·담당자)은 이 id를 이미 알고 있어
 *   초대 목록에서 빠져도 잃는 것이 없고, 응답을 보는 사람에 따라 모양이 달라지지 않게 초대 종류 하나로만 정한다.
 *   프로젝트 id·제목은 그대로 둔다 (수락한 뒤 이동할 화면이 그 프로젝트이므로).
 *
 * [UID 초대: 초대한 쪽에는 이메일을 보이지 않는다]  (audience)
 *   UID는 이메일 대신 알려 주는 값이다. UID 초대도 안에서는 그 사람의 계정 이메일로 만들어지는데(수락·중복 규칙을 같게 하려고),
 *   그 이메일을 초대 목록·생성 응답에 내보내면 UID만 알던 사람이 초대 한 번으로 상대 이메일을 알게 된다.
 *   그래서 초대한 쪽(inviter)에는 email을 null로, 누구인지는 invitee(UID·보이는 이름·사진)로 보여 준다.
 *   받는 사람 쪽(recipient: 메일 링크 조회, /me/invitations)은 자기 이메일이므로 그대로 둔다
 *   (메일 링크 화면이 로그인 칸에 미리 채우는 데 쓴다).
 */
export const toInvitationView = (
  inv: InvitationWithRelations,
  audience: 'inviter' | 'recipient',
): InvitationView => ({
  id: inv.publicId,
  type: inv.type,
  role: inv.role,
  email: inv.invitee && audience === 'inviter' ? null : inv.email,
  invitee: inv.invitee ? toUserCard(inv.invitee) : null,
  status: effectiveStatus(inv),
  workspace:
    inv.type === 'PROJECT_CLIENT'
      ? { name: inv.workspace.name }
      : { id: inv.workspace.publicId, name: inv.workspace.name },
  project: inv.project ? { id: inv.project.publicId, title: inv.project.title } : null,
  invitedBy: { name: displayName(inv.invitedBy) },
  expiresAt: inv.expiresAt.toISOString(),
  createdAt: inv.createdAt.toISOString(),
});

/**
 * 활동 기록 payload의 받는 사람 칸: 이메일 초대는 { email }, UID 초대는 { uid }.
 * UID 초대에 이메일을 남기지 않는 이유는 toInvitationView [UID 초대]와 같다 (활동 기록은 초대한 팀이 본다).
 * 이름은 넣지 않는다: 기록 당시 이름이 굳어 남아, 탈퇴하면 이메일처럼 따로 지워야 하기 때문이다
 * (user.service.ts anonymizeInvitationEmails). UID는 탈퇴해도 남고 그것만으로는 누구인지 드러나지 않는다.
 */
export const inviteePayload = (inv: {
  email: string;
  invitee: { uid: string } | null;
}): { email: string } | { uid: string } =>
  inv.invitee ? { uid: inv.invitee.uid } : { email: inv.email };

/**
 * 일괄 초대에서 이메일 한 건의 결과
 *   INVITED        : 초대를 만들고 메일 작업을 큐에 넣음 (메일은 워커가 보내므로 몇 초 늦게 도착할 수 있다)
 *   MAIL_FAILED    : 메일 작업을 큐에 넣지 못함. 방금 만든 초대는 지워져 남지 않으므로(invitation: null)
 *                    바로 다시 보내면 된다 (단일 초대의 503 QUEUE_UNAVAILABLE과 같은 경우)
 *   ALREADY_MEMBER : 이미 이 워크스페이스의 멤버
 *   INVALID_EMAIL  : 가입할 수 있는 이메일이 아님 (형식 오류, 예약된 .invalid 도메인, 문자열이 아닌 값, 320자 초과)
 *   DUPLICATE      : 같은 요청 안에 이미 나온 이메일 (처음 것만 처리)
 *   RATE_LIMITED   : 이 이메일로 방금 초대를 보내 재발송 간격이 지나지 않음 (retryAfterSeconds 뒤에 가능)
 *   EMPTY          : 빈 항목 (빈 문자열·공백·줄바꿈만 있는 문자열). 오류가 아니라 건너뛴 칸이다
 *                    (엑셀·시트에서 열을 통째로 붙여 넣으면 빈 칸과 줄 끝의 캐리지 리턴(CR)이 섞여 들어온다. invitation-rules.ts normalizeBulkEmails)
 */
export type BulkInviteOutcome =
  | 'INVITED'
  | 'MAIL_FAILED'
  | 'ALREADY_MEMBER'
  | 'INVALID_EMAIL'
  | 'DUPLICATE'
  | 'RATE_LIMITED'
  | 'EMPTY';

export interface BulkInviteItem {
  // 요청에 넣은 값 그대로. 문자열이 아닌 항목(null·숫자·객체 등)은 null (invitation-rules.ts normalizeBulkEmails)
  input: string | null;
  // 정규화한 이메일 (NFKC·앞뒤 공백 제거·소문자). 문자열이 아니거나 320자를 넘어 정규화하지 않은 항목은 null
  email: string | null;
  result: BulkInviteOutcome;
  invitation: InvitationView | null; // INVITED일 때만
  retryAfterSeconds?: number; // RATE_LIMITED일 때만
}

/**
 * 일괄 초대 응답. 결과는 요청한 순서 그대로다.
 * ※ 키 이름을 items가 아니라 results로 둔 이유: { items, page, total } 모양은 공통 응답 인터셉터가
 *   페이지 목록으로 보고 { data, meta }로 바꾸기 때문에 (core/common/response.interceptor.ts) 헷갈리지 않게 피한다.
 */
export interface BulkInviteResult {
  results: BulkInviteItem[];
  counts: Record<BulkInviteOutcome, number>; // 결과별 개수 (화면 요약용)
}
