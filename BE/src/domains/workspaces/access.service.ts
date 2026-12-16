// "이 사용자가 이 워크스페이스에서 이 작업을 해도 되는가?"를 판단하는 서비스.
// 워크스페이스·프로젝트·브리프·파일 서비스가 모두 이 서비스로 권한을 확인한다.
//
// [역할 서열]  OWNER(3) > MANAGER(2) > MEMBER(1)
//   "최소 권한 MANAGER" = MANAGER와 OWNER는 통과, MEMBER는 거부
//
// [404와 403을 나누는 기준] (기능 명세 "공통 요구사항")
//   워크스페이스 멤버가 아님 → 404 NOT_FOUND
//     워크스페이스가 존재하는지조차 알려주지 않는다. 403을 주면 "있긴 있다"는 사실이 새어 나간다.
//   멤버지만 역할이 부족함 → 403 FORBIDDEN
//     이미 멤버라서 워크스페이스가 있다는 걸 아는 사람이므로 숨길 이유가 없고,
//     프론트가 "권한이 없습니다" 안내를 띄울 수 있다.
//
// [왜 가드(@Roles 데코레이터)가 아니라 서비스로 하나?]
//   권한 판단에 DB 조회가 필요하고, 조회한 멤버십(역할)을 서비스 로직에서도 다시 써야 한다.
//   (예: 멤버 제거 시 "MANAGER는 MEMBER만 내보낼 수 있다")
//   서비스 안에서 한 번 조회해 결과를 그대로 쓰는 편이 흐름을 따라가기 쉽다.
//
// [보관·종료된 프로젝트의 쓰기 잠금]  (409 PROJECT_ARCHIVED · 409 PROJECT_CLOSED)
//   보관(archivedAt)은 "끝났거나 멈춘 건"이라는 표시라서, 보관 중에는 프로젝트 내용·진행을 바꾸는 쓰기를 막는다.
//   (AI 사용량이 끝난 건에서 계속 쓰이거나, 정리해 둔 건의 기록이 바뀌는 일을 막는 것이 목적)
//   종료(status CLOSED)도 같은 규칙으로 읽기 전용이다. 종료는 "작업이 모두 끝났다"는 결정이고 CLOSED에서 나가는 전이가 없어
//   (project-status.ts), 종료 뒤에 브리프 저장·AI 시안 생성(비용 발생)·검토 요청·승인·업로드·초대·공유 링크 같은 쓰기를 받으면
//   되돌릴 수 없는 건에서 비용이 쓰이거나 끝난 기록이 바뀐다. 보관과 달리 해제할 방법이 없으므로 막히는 동작·허용되는 동작은
//   보관 표와 같게 두고(API 문서 "보관된 프로젝트" 표), 코드만 PROJECT_CLOSED로 나눠 프론트가 "보관 해제" 안내를 띄우지 않게 한다.
//   보관되고 종료되기도 한 프로젝트는 PROJECT_ARCHIVED를 먼저 알린다 (보관 해제 뒤에도 종료라 쓰기는 여전히 막힌다).
//   쓰기 경로는 requireProject(..., { write: true })로 권한과 함께 확인한다. 순서는 404 → 403 → 409.
//   광고주 전용 동작처럼 역할 확인을 호출한 쪽에서 하는 경우는, 그 확인 뒤에 assertNotArchived()를 부른다
//   (보관 여부보다 "이 사람이 할 수 있는 동작인지"를 먼저 알려 주기 위해).
//
//   [안내 문구는 받는 사람에 맞춘다]  (writeBlockedError)
//     같은 409라도 할 수 있는 일이 사람마다 다르다. 광고주는 보관을 해제할 수 없으므로 "보관을 해제한 뒤 다시 시도"는 할 수 없는
//     안내다. 워크스페이스 MEMBER(담당자)도 보관 해제 권한(MANAGER)이 없다. 그래서 요청한 사람의 입장(ProjectWriter)을 받아
//     광고주에게는 "변경할 수 없습니다", MEMBER에게는 "MANAGER에게 요청", MANAGER 이상에게는 "보관 해제 뒤 다시 시도"를 준다.
//     입장을 넘기지 않은 호출(트랜잭션 안의 재확인 등)은 예전과 같은 팀 안내 문구를 쓴다. 오류 코드는 입장과 관계없이 같다.
//   읽기, 그리고 노출·접근을 줄이는 동작(공유 링크·광고주 초대 취소, 광고주 제외, 담당자 해제),
//   광고주의 납품 수령 확인, 결제 진행 중인 주문 처리, 진행 중이던 AI 생성의 완료 처리 같은 내부 처리는 막지 않는다.
//   동작별 판단 근거는 API 문서 "보관된 프로젝트" 표에 정리했다.
//
//   [보관과 쓰기가 동시에 들어오면?]
//     requireProject의 확인은 트랜잭션 밖에서 읽은 값이라, 확인 직후 보관이 커밋되면 그 쓰기는 보관 직후에 반영된다.
//     이 결과는 "쓰기가 보관보다 조금 먼저 도착한 경우"와 같다. 데이터가 어긋나는 것이 아니고 보관 직전에 시작된 요청
//     하나가 마저 끝나는 것이라 대부분의 경로는 이 확인으로 충분하다.
//     원래 프로젝트 행을 잠그거나 조건부로 바꾸는 경로(브리프 저장·복원·확인, 납품 회차 생성, 견적 요청,
//     프로젝트 수정·상태 변경)는 그 잠금 안에서 한 번 더 확인한다 (lockWritableProject, 조건부 updateMany).
//     보관(archive)도 프로젝트 행을 조건부로 바꾸므로 이 경로들과는 순서가 정확히 정해진다.
//     시안 생성 요청(생성·수정 시안·재시도)도 트랜잭션 첫머리에서 워크스페이스 행(사용량 예약) → 프로젝트 행 순서로
//     lockWritableProject를 부른다 (draft.service.ts lockForGeneration).
//       이 트랜잭션은 묶음·예약·활동 기록을 넣으면서 외래 키 확인으로 프로젝트·워크스페이스 행에 공유 잠금을 걸고,
//       첫 시안이면 프로젝트 상태를 바꾸며 프로젝트 행을 배타 잠금으로 올린다. 행을 넣은 뒤에 잠그면 다른 쓰기와 잠금 순서가
//       엇갈리거나, 같은 프로젝트의 생성 요청끼리 공유 잠금 → 배타 잠금으로 올리다 교착이 생긴다.
//       맨 앞에서 같은 순서로 배타 잠금을 잡으면 차례로 처리되고, 보관 여부도 그 잠금 안에서 다시 확인된다.
//     나머지 경로(검토 요청·승인, 파일, 공유 링크 등)는 트랜잭션 밖의 확인만 한다. 보관 직전에 시작된 요청 하나가
//     마저 끝나는 것뿐이라, 프로젝트 행 잠금을 더해 잠금 순서를 복잡하게 만들 만큼의 이득이 없다.
import { Injectable } from '@nestjs/common';
import {
  Prisma,
  Project,
  ProjectMemberRole,
  ProjectStatus,
  Workspace,
  WorkspaceMember,
  WorkspaceRole,
} from '../../generated/prisma/client';
import { AppException } from '../../core/errors';
import { PrismaService } from '../../core/infra/prisma/prisma.service';

const ROLE_RANK: Record<WorkspaceRole, number> = { MEMBER: 1, MANAGER: 2, OWNER: 3 };

/** role이 min 이상인지. 예: hasRole('OWNER', 'MANAGER') → true */
export const hasRole = (role: WorkspaceRole, min: WorkspaceRole): boolean =>
  ROLE_RANK[role] >= ROLE_RANK[min];

/** 권한 확인을 통과한 멤버십. 워크스페이스 정보가 같이 들어 있어서 다시 조회할 필요가 없다 */
export type Membership = WorkspaceMember & { workspace: Workspace };

/**
 * 프로젝트에 필요한 접근 수준. (Scenarie_Plan/04_api_spec.md "최소 권한" 열)
 *   VIEW   = "참여자"        : 워크스페이스 MANAGER 이상, 또는 이 프로젝트의 담당자(ASSIGNEE)·광고주(CLIENT)
 *   EDIT   = "MANAGER·담당자": 워크스페이스 MANAGER 이상, 또는 담당자(ASSIGNEE)
 *   MANAGE = "MANAGER"       : 워크스페이스 MANAGER 이상
 *
 *   ※ 워크스페이스 MEMBER라도 담당자로 배정되지 않은 프로젝트는 볼 수 없다. (기능 명세: "배정된 프로젝트 조회·작업")
 */
export type ProjectAccessLevel = 'VIEW' | 'EDIT' | 'MANAGE';

/** 프로젝트 권한 확인 결과. 이 사용자가 프로젝트에서 어떤 입장인지도 같이 알려준다 */
export interface ProjectAccess {
  project: Project & { workspace: Workspace };
  workspaceRole: WorkspaceRole | null; // 워크스페이스 멤버가 아니면 null (광고주)
  projectRole: ProjectMemberRole | null; // 담당자·광고주로 등록되지 않았으면 null
  canEdit: boolean;
  canManage: boolean;
}

/**
 * 쓰기를 막는 이유: 보관(PROJECT_ARCHIVED) 또는 종료(PROJECT_CLOSED). 막히지 않으면 null.
 * 오류를 던지는 확인(assertNotArchived)과, 오류 대신 "지금 할 수 있는지"를 알려 주는 응답
 * (예: 예상 사용량의 allowed·reason, draft.service.ts estimate)이 같은 판단을 쓰도록 한 곳에 둔다.
 * status를 넘기지 않으면(보관 시각만 읽은 재확인) 보관 여부만 본다.
 */
export function projectWriteBlock(project: {
  archivedAt: Date | null;
  status?: ProjectStatus;
}): 'PROJECT_ARCHIVED' | 'PROJECT_CLOSED' | null {
  if (project.archivedAt) return 'PROJECT_ARCHIVED';
  if (project.status === 'CLOSED') return 'PROJECT_CLOSED';
  return null;
}

/**
 * 쓰기 요청을 보낸 사람의 입장. 409 안내 문구를 고르는 데만 쓴다 (파일 상단 [안내 문구는 받는 사람에 맞춘다]).
 * ProjectAccess를 그대로 넘기면 된다.
 */
export type ProjectWriter = Pick<ProjectAccess, 'workspaceRole' | 'canManage'>;

/** requireProject 옵션 */
export interface ProjectAccessOptions {
  /**
   * 프로젝트 내용·진행을 바꾸는 쓰기 요청이면 true. 보관된 프로젝트면 409 PROJECT_ARCHIVED, 종료된 프로젝트면 409 PROJECT_CLOSED.
   * 권한(404·403) 확인을 먼저 하고 그다음에 본다. 읽기와 보관 중에도 허용하는 동작은 생략한다 (파일 상단 주석)
   */
  write?: boolean;
}

/**
 * 409 PROJECT_ARCHIVED 예외 (조건부 update가 "보관 중이라" 아무것도 바꾸지 못했을 때 던진다).
 * writer를 주면 그 사람에게 맞는 문구를 고른다 (writeBlockedError)
 */
export const projectArchived = (writer?: ProjectWriter) =>
  writeBlockedError('PROJECT_ARCHIVED', writer);

/** 409 PROJECT_CLOSED 예외 (종료된 프로젝트에 쓰기). writer는 projectArchived와 같다 */
export const projectClosed = (writer?: ProjectWriter) =>
  writeBlockedError('PROJECT_CLOSED', writer);

/**
 * 보관·종료로 막힌 쓰기의 409 예외. 문구는 요청한 사람의 입장에 맞춘다 (파일 상단 [안내 문구는 받는 사람에 맞춘다]).
 *   광고주(워크스페이스 멤버가 아님) : 보관·종료된 프로젝트라 변경할 수 없다 (광고주가 할 수 있는 일이 없으므로 그것만 알린다)
 *   종료                             : 종료는 되돌릴 수 없으므로 누구에게나 "변경할 수 없다"
 *   보관 + MANAGER 이상              : 보관을 해제한 뒤 다시 시도 (직접 해제할 수 있다)
 *   보관 + MEMBER(담당자)            : 보관 해제는 MANAGER가 하므로 MANAGER에게 요청
 *   보관 + 입장 모름(writer 없음)    : 예전과 같은 팀 안내 (트랜잭션 안의 재확인처럼 입장을 넘기지 않는 호출)
 */
export function writeBlockedError(
  code: 'PROJECT_ARCHIVED' | 'PROJECT_CLOSED',
  writer?: ProjectWriter,
): AppException {
  if (writer && writer.workspaceRole === null) {
    return new AppException(
      code,
      code === 'PROJECT_ARCHIVED'
        ? '보관된 프로젝트라 변경할 수 없어요.'
        : '종료된 프로젝트라 변경할 수 없어요.',
    );
  }
  if (code === 'PROJECT_CLOSED') {
    return new AppException(
      code,
      '종료된 프로젝트예요. 종료된 프로젝트는 내용과 진행을 바꿀 수 없어요.',
    );
  }
  if (writer && !writer.canManage) {
    return new AppException(
      code,
      '보관된 프로젝트예요. 작업실 관리자 이상만 보관을 해제할 수 있어요. 관리자에게 요청해 주세요.',
    );
  }
  return new AppException(code, '보관한 프로젝트예요. 보관을 푼 뒤 다시 해 주세요.');
}

/** 404 NOT_FOUND (워크스페이스). requireWorkspaceRole과 같은 안내 문구 */
const workspaceNotFound = () => new AppException('NOT_FOUND', '작업실을 찾을 수 없어요.');
/** 404 NOT_FOUND (프로젝트). requireProject와 같은 안내 문구 */
export const projectNotFound = () => new AppException('NOT_FOUND', '프로젝트를 찾을 수 없어요.');

/**
 * 보관된 프로젝트면 409 PROJECT_ARCHIVED, 종료된 프로젝트면 409 PROJECT_CLOSED. 권한 확인을 따로 한 뒤 쓰기 가능 여부만 볼 때 쓴다.
 * (이름은 보관만 보던 때의 것이지만, 종료도 같은 읽기 전용이라 같은 함수에서 함께 본다. projectWriteBlock)
 * project에 status가 없으면(보관 시각만 읽은 재확인) 보관 여부만 본다.
 * @param writer 요청한 사람의 입장 (ProjectAccess). 주면 안내 문구를 그 사람에게 맞춘다 (writeBlockedError)
 */
export function assertNotArchived(
  project: { archivedAt: Date | null; status?: ProjectStatus },
  writer?: ProjectWriter,
): void {
  const blocked = projectWriteBlock(project);
  if (blocked) throw writeBlockedError(blocked, writer);
}

@Injectable()
export class AccessService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * 워크스페이스 멤버이고 역할이 min 이상이면 멤버십을 반환한다.
   * 실패: 404 NOT_FOUND (멤버 아님·삭제된 워크스페이스), 403 FORBIDDEN (역할 부족)
   *
   * @param workspacePublicId URL의 :wid (workspaces.public_id)
   */
  async requireWorkspaceRole(
    userId: bigint,
    workspacePublicId: string,
    min: WorkspaceRole,
  ): Promise<Membership> {
    const member = await this.prisma.workspaceMember.findFirst({
      where: { userId, workspace: { publicId: workspacePublicId, deletedAt: null } },
      include: { workspace: true },
    });
    if (!member) throw workspaceNotFound();
    if (!hasRole(member.role, min)) {
      throw new AppException('FORBIDDEN', '이 일을 할 권한이 없어요.');
    }
    return member;
  }

  /**
   * 프로젝트에 level 이상의 접근 권한이 있으면 ProjectAccess를 반환한다.
   * 실패: 404 NOT_FOUND (참여자가 아님·삭제됨), 403 FORBIDDEN (볼 수는 있지만 level이 부족함),
   *       409 PROJECT_ARCHIVED · PROJECT_CLOSED (opts.write인데 보관·종료된 프로젝트. 문구는 요청한 사람의 입장에 맞춘다)
   *
   * @param projectPublicId URL의 :pid (projects.public_id)
   */
  async requireProject(
    userId: bigint,
    projectPublicId: string,
    level: ProjectAccessLevel,
    opts: ProjectAccessOptions = {},
  ): Promise<ProjectAccess> {
    // 쿼리 한 번에 프로젝트 + 작업실 + 내 멤버십 두 가지(작업실, 프로젝트)를 함께 읽는다 (#13).
    // 예전에는 작업실 멤버십을 따로 한 번 더 읽었다 — 인증된 프로젝트 요청마다 도는 경로라 왕복 하나가 화면 전체에 곱해졌다
    const project = await this.prisma.project.findFirst({
      where: { publicId: projectPublicId, deletedAt: null, workspace: { deletedAt: null } },
      include: {
        workspace: { include: { members: { where: { userId } } } },
        members: { where: { userId } },
      },
    });
    const wsMember = project?.workspace.members[0] ?? null;

    const workspaceRole = wsMember?.role ?? null;
    const projectRole = project?.members[0]?.role ?? null;
    const isManager = workspaceRole !== null && hasRole(workspaceRole, 'MANAGER');
    // 담당자는 워크스페이스 멤버여야 한다 (워크스페이스에서 나가면 담당자 배정도 해제되지만 한 번 더 확인)
    const isAssignee = projectRole === 'ASSIGNEE' && workspaceRole !== null;
    const canView = isManager || isAssignee || projectRole === 'CLIENT';

    if (!project || !canView) throw projectNotFound();

    const access: ProjectAccess = {
      project,
      workspaceRole,
      projectRole,
      canEdit: isManager || isAssignee,
      canManage: isManager,
    };
    if ((level === 'EDIT' && !access.canEdit) || (level === 'MANAGE' && !access.canManage)) {
      throw new AppException('FORBIDDEN', '이 일을 할 권한이 없어요.');
    }
    if (opts.write) assertNotArchived(project, access);
    return access;
  }

  /**
   * 트랜잭션 안에서 프로젝트 행을 잠그고(FOR UPDATE) 보관·종료되지 않았는지 다시 확인한다.
   * 보관 중이면 409 PROJECT_ARCHIVED, 종료(CLOSED)됐으면 409 PROJECT_CLOSED (writer를 주면 문구를 그 사람에게 맞춘다).
   * 원래 프로젝트 행을 잠그던 경로(브리프 저장, 납품 회차 생성, 견적 요청)가 그 잠금 대신 이 함수를 쓴다.
   * → 잠금 대상·순서는 그대로이고, 잠금 읽기는 가장 최근에 커밋된 값을 보므로 보관과의 순서가 정확히 정해진다.
   *   보관이 먼저 커밋됐으면 여기서 거절되고, 이 트랜잭션이 먼저면 보관은 이 트랜잭션이 끝날 때까지 기다린다.
   * 잠근 시점의 프로젝트 상태(status)도 돌려준다. 트랜잭션 밖에서 읽은 상태는 그 사이 바뀌었을 수 있어서,
   * 상태에 따라 허용 여부가 갈리는 쓰기(예: 납품 회차 생성은 종료(CLOSED) 전까지만)는 이 값으로 다시 판단한다.
   *
   * 프로젝트 행보다 워크스페이스 행을 먼저 공유 잠금으로 잡는다 (lockWorkspaceShared의 [잠금 순서] 참고).
   * 그래서 project만이 아니라 workspaceId도 받는다.
   * 시안 생성 요청은 이 함수 안에서 워크스페이스 행을 공유 잠금으로 잡은 뒤 프로젝트 행을 잠근다 (사용량 예약).
   * 같은 트랜잭션이 이미 더 강한 잠금을 쥐고 있으므로 여기서의 공유 잠금은 기다리지 않는다.
   *
   * [워크스페이스·프로젝트가 삭제됐는지도 잠근 뒤 다시 보는 이유]  (404 NOT_FOUND)
   *   호출한 쪽의 권한 확인(requireProject)은 트랜잭션 밖에서 읽은 값이라, 그 직후 워크스페이스 삭제가 커밋될 수 있다.
   *   삭제는 워크스페이스 행을 FOR UPDATE로 잡고 "그 시점에 있던" 결제 전 주문을 취소한다(workspace.service.ts remove).
   *   이 트랜잭션은 그 잠금이 풀린 뒤에 공유 잠금을 얻는데, deleted_at을 보지 않고 진행하면 삭제가 끝난 워크스페이스에
   *   새 견적 요청·브리프·납품 회차 같은 행이 생긴다. 삭제된 워크스페이스는 어떤 목록에도 나오지 않으므로
   *   그 행은 아무도 정리하지 못한 채 남는다 (예: 영원히 "견적 요청" 상태로 남는 주문).
   *   잠금 읽기는 가장 최근에 커밋된 값을 보므로 여기서 확인하면 삭제와 순서가 정확히 정해진다.
   *   행이 없는 경우도 같은 404로 응답한다 (500 대신).
   */
  async lockWritableProject(
    tx: Prisma.TransactionClient,
    project: { id: bigint; workspaceId: bigint },
    writer?: ProjectWriter,
  ): Promise<{ status: ProjectStatus }> {
    await this.lockLiveWorkspaceShared(tx, project.workspaceId, projectNotFound);
    const [row] = await tx.$queryRaw<
      { archived_at: Date | null; deleted_at: Date | null; status: ProjectStatus }[]
    >`SELECT archived_at, deleted_at, status FROM projects WHERE id = ${project.id} FOR UPDATE`;
    if (!row || row.deleted_at) throw projectNotFound();
    // 상태도 잠근 행의 값으로 본다: 트랜잭션 밖의 확인 뒤 종료가 먼저 커밋됐으면 여기서 409 PROJECT_CLOSED
    assertNotArchived({ archivedAt: row.archived_at, status: row.status }, writer);
    return { status: row.status };
  }

  /**
   * 트랜잭션 안에서 userId가 아직 이 프로젝트를 볼 수 있는지 다시 확인한다 (requireProject의 canView와 같은 기준). 아니면 404.
   * [왜 필요한가] requireProject는 트랜잭션 밖에서 읽은 값이라, 그 뒤 멤버 내보내기·담당자 해제·광고주 제외가 먼저 커밋될 수 있다.
   *   파일 업로드처럼 확인과 쓰기 사이에 오래 걸리는 일(이미지 처리·저장소 쓰기)이 끼면 그 틈이 커져,
   *   이미 빠진 사람의 진행 중 요청이 새 행을 남긴다.
   * 반드시 lockWritableProject(또는 lockLiveWorkspaceShared) 뒤에 부른다. 멤버를 바꾸는 쪽은 워크스페이스 행을 FOR UPDATE로 잡으므로,
   * 그 공유 잠금을 얻은 뒤의 첫 일반 조회는 이미 커밋된 최신 멤버십을 본다 (잠금 읽기는 스냅샷 시점을 앞당기지 않는다).
   */
  async assertStillCanView(
    tx: Prisma.TransactionClient,
    project: { id: bigint; workspaceId: bigint },
    userId: bigint,
  ): Promise<void> {
    const [wsMember, projectMember] = await Promise.all([
      tx.workspaceMember.findFirst({
        where: { workspaceId: project.workspaceId, userId },
        select: { role: true },
      }),
      tx.projectMember.findFirst({
        where: { projectId: project.id, userId },
        select: { role: true },
      }),
    ]);
    const isManager = !!wsMember && hasRole(wsMember.role, 'MANAGER');
    const isAssignee = projectMember?.role === 'ASSIGNEE' && !!wsMember;
    if (!(isManager || isAssignee || projectMember?.role === 'CLIENT')) throw projectNotFound();
  }

  /**
   * lockWorkspaceShared와 같은 공유 잠금을 잡고, 그 워크스페이스가 삭제되지 않았는지 확인한다. 삭제됐으면 404 NOT_FOUND.
   * 새 행(프로젝트·주문·브리프 등)을 워크스페이스 안에 만드는 쓰기 트랜잭션이 맨 앞에서 부른다.
   * 잠금 순서·스냅샷에 주는 영향은 lockWorkspaceShared와 같다 (잠금 읽기라 스냅샷 시점을 앞당기지 않는다).
   *
   * [lockWorkspaceShared에 확인을 넣지 않고 따로 두는 이유]
   *   lockWorkspaceShared는 초대 수락·거절·취소, 시스템 처리(상태 자동 전환 등)처럼 "삭제된 워크스페이스라도
   *   원래 하던 처리를 마치거나, 다른 단계에서 이미 걸러지는" 경로에서도 잠금 순서를 맞추려고 부른다.
   *   그 경로들까지 404로 바꾸면 응답 코드·내부 처리 결과가 달라지므로, 새 데이터를 만드는 경로만 이 함수를 쓴다.
   *
   * @param notFound 삭제됐을 때 던질 예외 (경로에 따라 "워크스페이스"·"프로젝트"를 찾을 수 없음으로 안내)
   */
  async lockLiveWorkspaceShared(
    tx: Prisma.TransactionClient,
    workspaceId: bigint,
    notFound: () => AppException = workspaceNotFound,
  ): Promise<void> {
    const [ws] = await tx.$queryRaw<{ deleted_at: Date | null }[]>`
      SELECT deleted_at FROM workspaces WHERE id = ${workspaceId} FOR SHARE`;
    if (!ws || ws.deleted_at) throw notFound();
  }

  /**
   * 트랜잭션 안에서 워크스페이스 행을 공유 잠금(FOR SHARE)으로 잡는다.
   * 프로젝트 행을 잠그거나(FOR UPDATE) 조건부로 바꾸는 트랜잭션은 그보다 먼저 이 함수를 부른다.
   *
   * [잠금 순서: 워크스페이스 행 → 프로젝트 행]
   *   초대 발송·멤버 내보내기·역할 변경·OWNER 넘기기·워크스페이스 삭제는 워크스페이스 행을 FOR UPDATE로 먼저 잡고,
   *   이어서 광고주 초대·활동 기록을 프로젝트 ID와 함께 넣는다. 그 INSERT의 외래 키 확인이 프로젝트 행에 공유 잠금을 건다.
   *   반대로 프로젝트 행을 먼저 잡는 쓰기(브리프 저장, 프로젝트 수정·상태 변경 등)는 활동 기록 INSERT의 외래 키 확인으로
   *   워크스페이스 행의 공유 잠금을 나중에 기다린다. 두 순서가 섞이면 같은 프로젝트에서 동시에 들어온 두 요청이
   *   서로를 기다려 DB가 한쪽을 교착으로 취소한다. 그래서 프로젝트 행을 바꾸는 쪽도 워크스페이스 행부터 잡는다.
   *   프로젝트 행을 직접 잠그지 않아도, 프로젝트를 가리키는 행(files·share_links)을 넣은 뒤 활동 기록을 넣는 트랜잭션은
   *   외래 키 확인만으로 "프로젝트 → 워크스페이스" 순서가 되므로 첫머리에서 이 함수를 부른다
   *   (파일 업로드 file.service.ts upload, 납품 파일 추가 delivery.service.ts addFile, 공유 링크 만들기 share-link.service.ts create.
   *   셋 다 새 행을 만들므로 삭제 여부까지 보는 lockLiveWorkspaceShared로 같은 잠금을 잡는다).
   *   공유 잠금이라 같은 워크스페이스의 다른 프로젝트 쓰기끼리는 서로 기다리지 않고, FOR UPDATE를 잡는 쪽과만 순서가 정해진다.
   *   잠금 읽기라 트랜잭션의 스냅샷 시점을 앞당기지 않는다 (이어지는 첫 일반 조회는 그대로 최신 값을 본다).
   */
  async lockWorkspaceShared(tx: Prisma.TransactionClient, workspaceId: bigint): Promise<void> {
    await tx.$queryRaw`SELECT id FROM workspaces WHERE id = ${workspaceId} FOR SHARE`;
  }

  /**
   * 트랜잭션 안에서 사용자 행을 공유 잠금(FOR SHARE)으로 읽어, 탈퇴하지 않은 계정인지 확인한다. 탈퇴했으면 401 UNAUTHORIZED.
   * 이 사용자의 멤버십을 새로 만드는 트랜잭션(워크스페이스 생성, 초대 수락)이 INSERT보다 먼저 부른다.
   *
   * [왜 필요한가]
   *   로그인 확인(JwtAuthGuard)은 트랜잭션 전에 끝나므로, 같은 계정의 탈퇴가 그 직후 커밋될 수 있다.
   *   탈퇴는 사용자 행을 FOR UPDATE로 잡고 멤버십을 모두 지우는데(user.service.ts withdrawInTx), 그 뒤에 확인 없이
   *   INSERT하면 탈퇴한 사용자의 멤버십이 남는다. 공유 잠금으로 읽으면 탈퇴와 순서가 정해진다:
   *     탈퇴가 먼저 → 끝날 때까지 기다린 뒤 deleted_at을 보고 401 (아무것도 만들지 않는다)
   *     이쪽이 먼저 → 탈퇴가 이 트랜잭션이 끝날 때까지 기다린 뒤, 방금 만든 멤버십까지 지운다
   *   401은 탈퇴한 계정의 다른 요청이 JwtAuthGuard에서 받는 응답과 같다.
   *   잠금 순서: 워크스페이스 행을 잡는 트랜잭션이면 그 뒤에 부른다 ("워크스페이스 행 → 사용자 행", token.service.ts lockUser 주석)
   *
   * opts.forUpdate: 같은 사용자의 멤버십을 만드는 요청끼리도 한 번에 하나씩 처리해야 할 때 배타 잠금(FOR UPDATE)으로 읽는다.
   *   (초대 수락: 같은 사람이 워크스페이스 초대와 광고주 초대를 동시에 수락하면, 공유 잠금끼리는 서로 막지 않아
   *    둘 다 "상대 역할 없음"을 보고 두 역할이 함께 생길 수 있다. invitation.service.ts acceptInTx 참고)
   *   같은 행을 공유 잠금으로 먼저 읽은 뒤 배타 잠금으로 올리면 같은 요청 둘이 서로를 기다리므로, 처음부터 배타 잠금으로 읽는다.
   */
  async assertActiveUser(
    tx: Prisma.TransactionClient,
    userId: bigint,
    opts: { forUpdate?: boolean } = {},
  ): Promise<void> {
    const [user] = opts.forUpdate
      ? await tx.$queryRaw<{ deleted_at: Date | null }[]>`
          SELECT deleted_at FROM users WHERE id = ${userId} FOR UPDATE`
      : await tx.$queryRaw<{ deleted_at: Date | null }[]>`
          SELECT deleted_at FROM users WHERE id = ${userId} FOR SHARE`;
    if (!user || user.deleted_at) {
      throw new AppException(
        'UNAUTHORIZED',
        '로그인 정보가 올바르지 않아요. 다시 로그인해 주세요.',
      );
    }
  }

  /**
   * 트랜잭션 안에서 여러 사용자 행을 공유 잠금(FOR SHARE)으로 읽어, 그중 탈퇴하지 않은 사용자의 id만 돌려준다.
   * 요청한 사람이 아닌 "다른 사람"을 프로젝트 담당자로 넣는 트랜잭션(담당자 배정, 프로젝트 생성의 담당자 지정)이
   * INSERT보다 먼저 부른다. 예외는 던지지 않는다. 빠진 사람을 어떤 응답으로 알릴지는 부르는 쪽이 정한다
   * (담당자 배정 404, 프로젝트 생성 400 VALIDATION_FAILED. assertActiveUser의 401은 "내 계정"이 탈퇴했을 때의 응답이라 맞지 않는다).
   *
   * [왜 필요한가] (assertActiveUser와 같은 문제를 "대상 사용자" 쪽에서 막는다)
   *   담당자 배정은 워크스페이스 행을 공유 잠금으로 잡아 내보내기·나가기와 순서를 정한다. 그런데 회원 탈퇴는
   *   그 사람이 OWNER가 아니거나 초대를 보낸 적이 없는 워크스페이스의 행은 잠그지 않는다(user.service.ts withdrawInTx).
   *   그래서 워크스페이스 행 잠금만으로는 대상 사용자의 탈퇴와 순서가 정해지지 않는다. 이어지는 멤버 행 확인도 일반 조회라
   *   아직 커밋되지 않은 탈퇴의 멤버 행 삭제를 보지 못한다. 그대로 INSERT하면 외래 키 확인이 탈퇴 커밋을 기다렸다가 성공해서,
   *   탈퇴가 프로젝트 멤버십을 지운 뒤에 탈퇴한 사용자의 담당자 배정이 새로 남는다.
   *   탈퇴는 사용자 행을 FOR UPDATE로 잡으므로, 여기서 공유 잠금으로 읽으면 둘의 순서가 정해진다:
   *     탈퇴가 먼저 → 끝날 때까지 기다린 뒤 deleted_at을 보고 그 사용자를 결과에서 뺀다 (아무것도 만들지 않는다)
   *     이쪽이 먼저 → 탈퇴가 이 트랜잭션이 끝날 때까지 기다린 뒤, 방금 만든 담당자 배정까지 지운다
   *
   * [멤버 행이 아니라 사용자 행을 잠그는 이유]
   *   탈퇴는 "사용자 행 → 그 사용자의 멤버 행" 순서로 잡는다. 이쪽이 멤버 행을 먼저 잡으면, 이어지는 project_members INSERT의
   *   외래 키 확인이 사용자 행을 기다리게 되어 두 순서가 엇갈린다(서로를 기다려 한쪽이 교착으로 취소됨).
   *
   * 잠금 순서: 워크스페이스 행 → 사용자 행 (token.service.ts lockUser 주석). 워크스페이스 행을 잡은 뒤에 부른다.
   * 여러 명이면 id 순서로 잠근다 (같은 사용자들을 잠그는 다른 요청과 순서가 엇갈리지 않게).
   * 잠금 읽기라 트랜잭션의 스냅샷 시점을 앞당기지 않는다.
   */
  async lockActiveUserIds(tx: Prisma.TransactionClient, userIds: bigint[]): Promise<Set<bigint>> {
    if (userIds.length === 0) return new Set();
    // Prisma.join: 배열을 "?, ?, ?" 자리 표시자로 펼친다 (값은 SQL에 직접 들어가지 않는다)
    const rows = await tx.$queryRaw<{ id: bigint; deleted_at: Date | null }[]>`
      SELECT id, deleted_at FROM users WHERE id IN (${Prisma.join(userIds)}) ORDER BY id FOR SHARE`;
    // 원시 쿼리의 BIGINT는 bigint로 온다. bigint는 값으로 비교되므로 Set.has로 바로 찾을 수 있다
    return new Set(rows.filter((r) => !r.deleted_at).map((r) => BigInt(r.id)));
  }

  /**
   * 이 사용자가 "지금" 이 프로젝트에 EDIT(MANAGER·담당자) 이상 접근할 수 있는지. 기준은 requireProject와 같다:
   * 워크스페이스 MANAGER 이상이거나, 워크스페이스 멤버이면서 이 프로젝트의 담당자(ASSIGNEE).
   * 요청한 사람이 아닌 다른 사람(예: 회차를 만든 제작자)에게 프로젝트 내용이 담긴 알림을 보낼지 판단할 때 쓴다.
   * 그 사람이 그 사이 워크스페이스에서 나갔거나 담당자에서 해제됐으면 false → 볼 수 없는 프로젝트의 내용을 메일로 받지 않는다.
   * 예외를 던지지 않고 true/false만 돌려준다 (알림을 보낼지 말지만 정하면 되므로).
   */
  async canEditProject(
    userId: bigint,
    project: { id: bigint; workspaceId: bigint },
  ): Promise<boolean> {
    const [wsMember, assignee] = await Promise.all([
      this.prisma.workspaceMember.findUnique({
        where: { workspaceId_userId: { workspaceId: project.workspaceId, userId } },
      }),
      this.prisma.projectMember.findFirst({
        where: { projectId: project.id, userId, role: 'ASSIGNEE' },
      }),
    ]);
    if (!wsMember) return false; // 담당자 배정이 남아 있어도 워크스페이스 멤버가 아니면 접근할 수 없다
    return hasRole(wsMember.role, 'MANAGER') || assignee !== null;
  }
}
