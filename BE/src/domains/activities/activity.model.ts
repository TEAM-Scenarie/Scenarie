// 활동 기록의 응답용 모양과 변환 함수.
// action 이름 규칙과 payload 설명은 domains/activities/activity-log.service.ts 상단 참고.
import { ActivityLog, Prisma, Project, User } from '../../generated/prisma/client';
import { PersonRef } from '../projects/project.model';
import { displayName } from '../users/profile';

/** 기록의 한 행. actor.workspaceMembers = 그 작업실에서의 별명 (activity-log.service.ts의 actorWithNickname, 없으면 계정 별명·이름) */
type LogWithActor = ActivityLog & {
  actor: Pick<User, 'publicId' | 'name' | 'nickname'> & {
    workspaceMembers?: { nickname: string | null }[];
  };
};

export interface ActivityView {
  id: string; // activity_logs.id (숫자 PK를 문자열로. JSON은 bigint를 담지 못한다)
  action: string; // 예: 'project.status_changed' → 프론트가 이 값으로 문구를 고른다
  actor: PersonRef; // 누가
  targetType: string;
  payload: Prisma.JsonValue | null; // 예: { before: { status: 'DRAFT' }, after: { status: 'BRIEFING' } }
  createdAt: string;
  /**
   * 프로젝트 기록에서만: 그 일의 짧은 내용 (activity-log.service.ts withDetails). 기록을 읽을 때 원본에서 가져온다.
   *   text: 의견 앞부분·AI에게 한 말·파일 이름 / images: 만든 시안 사진 (fileId, 썸네일 유무)
   */
  detail?: { text?: string; images?: { fileId: string; hasThumbnail: boolean }[] };
}

export const toActivityView = (a: LogWithActor): ActivityView => ({
  id: a.id.toString(),
  action: a.action,
  actor: {
    userId: a.actor.publicId,
    name: displayName(a.actor, a.actor.workspaceMembers?.[0]?.nickname),
  },
  targetType: a.targetType,
  payload: a.payload,
  createdAt: a.createdAt.toISOString(),
});

/**
 * 워크스페이스 활동 기록 한 건. 프로젝트 활동 기록(ActivityView)과 같은 모양에
 * "어느 프로젝트의 활동인지"만 더한다. (워크스페이스 피드에는 여러 프로젝트의 활동이 섞여 나오므로)
 */
export interface WorkspaceActivityView extends ActivityView {
  project: { id: string; title: string } | null; // 프로젝트 밖 활동(workspace.*, member.*, 워크스페이스 초대)이면 null
}

export const toWorkspaceActivityView = (
  a: LogWithActor & { project: Pick<Project, 'publicId' | 'title'> | null },
): WorkspaceActivityView => ({
  ...toActivityView(a),
  project: a.project ? { id: a.project.publicId, title: a.project.title } : null,
});
