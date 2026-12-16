// AI 시안(묶음·버전·의견·승인)의 응답용 모양과 변환 함수. (2차)
//
// [광고주에게 숨기는 것]
//   - 검토 요청 전(INTERNAL) 버전 자체 → 서비스에서 걸러낸다 (domains/drafts/draft.service.ts)
//   - 프롬프트, 생성 작업 정보(공급사·모델·오류), 팀이 AI에 준 지시(instructions) → 제작자 팀 내부 정보라 null로 내려준다
//     (지시는 "원가를 줄이게 소품 빼기"처럼 팀이 AI에게 적은 작업 메모라, 광고주에게 보여 줄 문장으로 쓰인 것이 아니다.
//      광고주가 원하는 방향은 브리프·수정 요청·의견으로 주고받는다)
//   - 의견에는 공개 범위가 없다: 버전을 볼 수 있는 참여자 모두가 본다 (draft-review.service.ts [의견 공개])
import {
  Approval,
  Draft,
  DraftComment,
  DraftStatus,
  DraftVersion,
  DraftVersionStatus,
  File,
  GenerationJob,
  GenerationJobStatus,
  ReviewStatus,
} from '../../generated/prisma/client';
import { hasThumbnail } from '../files/file.model';
import { PersonRef, PersonRefUser, toPersonRef } from '../projects/project.model';
import { UsageEstimate } from '../usage/usage.model';

/** 버전 목록의 한 줄 */
export interface VersionSummary {
  id: string; // draft_versions.public_id
  version: number;
  status: DraftVersionStatus; // 이미지 생성 상태
  // 광고주 검토 상태. SUPERSEDED = 같은 묶음의 다른 버전이 승인됐거나 묶음이 보관돼 검토가 끝난 버전
  // (승인·수정 요청을 받지 않는다. 프론트는 "검토 중" 대신 "검토 종료"로 보여 준다)
  reviewStatus: ReviewStatus;
  imageCount: number;
  requestedBy: PersonRef;
  reviewRequestedAt: string | null;
  createdAt: string;
}

const toVersionSummary = (v: DraftVersion & { requestedBy: PersonRefUser }): VersionSummary => ({
  id: v.publicId,
  version: v.version,
  status: v.status,
  reviewStatus: v.reviewStatus,
  imageCount: v.imageCount,
  requestedBy: toPersonRef(v.requestedBy),
  reviewRequestedAt: v.reviewRequestedAt?.toISOString() ?? null,
  createdAt: v.createdAt.toISOString(),
});

export type VersionWithRequester = DraftVersion & { requestedBy: PersonRefUser };

/** 시안 묶음 */
export interface DraftView {
  id: string; // drafts.public_id
  title: string;
  status: DraftStatus;
  createdBy: PersonRef;
  createdAt: string;
  updatedAt: string;
  versions: VersionSummary[]; // 최신 버전부터 (광고주에게는 공개된 버전만)
}

export const toDraftView = (
  d: Draft & { createdBy: PersonRefUser },
  versions: VersionWithRequester[],
): DraftView => ({
  id: d.publicId,
  title: d.title,
  status: d.status,
  createdBy: toPersonRef(d.createdBy),
  createdAt: d.createdAt.toISOString(),
  updatedAt: d.updatedAt.toISOString(),
  versions: versions.map(toVersionSummary),
});

/** 시안 이미지 한 장. 내용은 GET /files/:fileId/download 로 받는다 (서명 URL) */
export interface DraftImageView {
  fileId: string;
  index: number;
  width: number | null;
  height: number | null;
  hasThumbnail: boolean;
}

/** 생성 작업 상태 (제작자 팀에게만) */
export interface JobView {
  id: string;
  status: GenerationJobStatus;
  provider: string;
  model: string | null;
  attempts: number;
  errorCode: string | null;
  errorMessage: string | null;
  startedAt: string | null;
  finishedAt: string | null;
}

/** 버전 상세 */
export interface VersionDetail extends VersionSummary {
  draft: { id: string; title: string; status: DraftStatus };
  project: { id: string; title: string };
  instructions: string | null; // 이 버전의 요청·수정 지시 (팀이 AI에 준 지시라 광고주에게는 null)
  prompt: string | null; // AI에 보낸 프롬프트 (광고주에게는 null)
  // 만들 때 고른 AI 모델의 이름 (광고주에게는 null, 모델 목록이 비어 서버 기본으로 만든 버전도 null)
  model: { label: string } | null;
  briefVersion: number | null;
  sourceVersionId: string | null; // 이 버전이 고친 원본 (광고주에게는 원본이 공개된 버전일 때만, 아니면 null)
  images: DraftImageView[];
  job: JobView | null; // 가장 최근 생성 작업 (광고주에게는 null)
  approval: ApprovalView | null;
  commentCount: number; // 지우지 않은 의견 수 (보는 사람과 관계없이 같다)
}

/**
 * 승인 기록. imageIndex·image는 광고주가 촬영 기준으로 고른 이미지 (고르지 않았으면 둘 다 null)
 * 납품·공유 화면은 image를 대표 이미지로 쓴다.
 */
export interface ApprovalView {
  approvedBy: PersonRef;
  note: string | null;
  imageIndex: number | null;
  image: DraftImageView | null;
  createdAt: string;
}

export type VersionForDetail = VersionWithRequester & {
  draft: Draft & { project: { publicId: string; title: string } };
  sourceVersion: { publicId: string; reviewStatus: ReviewStatus } | null;
  images: File[];
  jobs: GenerationJob[];
  approval: (Approval & { approvedBy: PersonRefUser }) | null;
  _count: { comments: number };
};

const toImageView = (f: File): DraftImageView => ({
  fileId: f.publicId,
  index: f.sortOrder ?? 0,
  width: f.width,
  height: f.height,
  hasThumbnail: hasThumbnail(f), // 아주 큰 이미지는 썸네일이 없다 (file.model.ts hasThumbnail)
});

export const toVersionDetail = (v: VersionForDetail, forTeam: boolean): VersionDetail => {
  const job = v.jobs[0];
  // 이미지는 생성 결과가 반영된(READY) 버전에서만 보여준다.
  // 워커는 이미지를 한 장씩 저장한 뒤에 결과를 반영하므로, 생성 중(GENERATING) 버전에는 저장 도중의 이미지가 잠깐 있을 수 있고
  // 취소·실패한 버전의 이미지는 청구되지 않은(예약 반환) 결과다. 둘 다 고객에게 넘긴 결과가 아니라서 내려주지 않는다.
  // (다운로드도 같은 규칙: file.service.ts findWithAccess)
  const images = v.status === 'READY' ? v.images : [];
  const approvedIndex = v.approval?.imageIndex ?? null;
  const approvedImage =
    approvedIndex === null ? undefined : images.find((f) => f.sortOrder === approvedIndex);
  return {
    ...toVersionSummary(v),
    draft: { id: v.draft.publicId, title: v.draft.title, status: v.draft.status },
    project: { id: v.draft.project.publicId, title: v.draft.project.title },
    instructions: forTeam ? v.instructions : null,
    prompt: forTeam ? v.prompt : null,
    model: forTeam && v.modelLabel ? { label: v.modelLabel } : null,
    briefVersion: v.briefVersion,
    // 원본이 광고주에게 공개되지 않은(INTERNAL) 버전이면 광고주에게는 null로 준다.
    // 그 ID로 조회하면 광고주에게는 404(없는 버전처럼)라서, ID만 내려주면 열 수 없는 버전을 가리키는 값이 된다
    // (draft.service.ts requireVersion: 내부 버전은 있다는 사실도 광고주에게 드러내지 않는다)
    sourceVersionId:
      v.sourceVersion && (forTeam || v.sourceVersion.reviewStatus !== 'INTERNAL')
        ? v.sourceVersion.publicId
        : null,
    images: images.map(toImageView),
    job:
      forTeam && job
        ? {
            id: job.publicId,
            status: job.status,
            provider: job.provider,
            model: job.model,
            attempts: job.attempts,
            errorCode: job.errorCode,
            errorMessage: job.errorMessage,
            startedAt: job.startedAt?.toISOString() ?? null,
            finishedAt: job.finishedAt?.toISOString() ?? null,
          }
        : null,
    approval: v.approval
      ? {
          approvedBy: toPersonRef(v.approval.approvedBy),
          note: v.approval.note,
          imageIndex: approvedIndex,
          image: approvedImage ? toImageView(approvedImage) : null,
          createdAt: v.approval.createdAt.toISOString(),
        }
      : null,
    commentCount: v._count.comments,
  };
};

/** 의견 */
export interface CommentView {
  id: string;
  author: PersonRef;
  body: string;
  imageIndex: number | null;
  createdAt: string;
}

export const toCommentView = (c: DraftComment & { author: PersonRefUser }): CommentView => ({
  id: c.publicId,
  author: toPersonRef(c.author),
  body: c.body,
  imageIndex: c.imageIndex,
  createdAt: c.createdAt.toISOString(),
});

/**
 * 생성 전 예상 사용량 (GET /projects/:pid/drafts/estimate). 사용량 계산(usage.model.ts UsageEstimate)에
 * "지금 생성을 요청하면 받아 주는지"(allowed)를 막는 이유를 더한다 (draft.service.ts estimate)
 *   reason: allowed가 true면 null. false면 생성 요청이 돌려줄 오류 코드와 같은 이름
 *     PROJECT_ARCHIVED     : 보관된 프로젝트 (보관 해제 뒤 생성할 수 있음)
 *     PROJECT_CLOSED       : 종료된 프로젝트 (생성할 수 없음)
 *     CREDIT_INSUFFICIENT  : 무료 계정의 크레딧이 모자람 (creditShort)
 */
export interface DraftUsageEstimate extends UsageEstimate {
  reason: 'PROJECT_ARCHIVED' | 'PROJECT_CLOSED' | 'CREDIT_INSUFFICIENT' | null;
}

/** 시안 목록 한 페이지. nextCursor가 null이면 마지막 페이지 */
export interface DraftPage {
  items: DraftView[];
  nextCursor: string | null;
  archivedCount: number; // 보관한 묶음 전체 개수 (받은 페이지와 상관없이)
}

// 커서는 "시각(ms)_publicId"를 base64url로 감싼 문자열. FE는 내용을 몰라도 되고 그대로 돌려주기만 한다
export const encodeDraftCursor = (at: Date, id: string) =>
  Buffer.from(`${at.getTime()}_${id}`).toString('base64url');

/** 잘못된 커서는 400 대신 첫 페이지로 본다 — 서버가 만든 값만 오가므로 깨졌다면 처음부터 다시 받는 게 안전하다 */
export function decodeDraftCursor(cursor?: string): { at: Date; id: string } | null {
  if (!cursor) return null;
  const m = /^(\d{1,15})_([0-9A-Za-z]{1,40})$/.exec(Buffer.from(cursor, 'base64url').toString());
  return m ? { at: new Date(Number(m[1])), id: m[2] } : null;
}
