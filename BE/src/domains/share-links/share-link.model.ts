// 공유 링크의 응답용 모양과 변환 함수. (3차)
//
// [두 가지 응답]
//   ShareLinkView : 제작자 팀이 보는 링크 관리 정보 (열람 수, 만료, 취소 여부)
//   SharedView    : 링크를 받은 사람(로그인 없음)이 보는 결과물. 프로젝트 내부 정보(참여자·프롬프트·메모)는 넣지 않는다
import { Delivery, Draft, DraftVersion, ShareLink } from '../../generated/prisma/client';
import { PersonRef, PersonRefUser, toPersonRef } from '../projects/project.model';

export type ShareTargetType = 'DELIVERY' | 'DRAFT_VERSION';

/**
 * 공유 링크가 자동으로 취소된 이유 (share_links.revoked_reason). 사람이 직접 취소하면 null
 *   DELIVERY_REVISION_REQUESTED : 공유한 납품 회차에 광고주가 수정을 요청함 (share-link-cleanup.service.ts)
 *   DRAFT_APPROVAL_REVOKED      : 공유한 시안 버전의 승인을 MANAGER가 취소함 (draft-review.service.ts unapprove)
 */
// ADMIN_REVOKED: 운영자가 관리자 화면에서 거둠 (admin.service.ts revokeShareLink)
export type ShareLinkRevokeReason =
  'DELIVERY_REVISION_REQUESTED' | 'DRAFT_APPROVAL_REVOKED' | 'ADMIN_REVOKED';

export interface ShareLinkView {
  id: string; // share_links.public_id
  target: { type: ShareTargetType; id: string; title: string };
  active: boolean; // 취소되지 않았고 아직 만료 전
  expiresAt: string;
  revokedAt: string | null;
  revokedReason: ShareLinkRevokeReason | null; // 자동으로 취소된 이유 (직접 취소했으면 null)
  hasPassword: boolean; // 열람 비밀번호가 있는지 (비밀번호·해시는 돌려주지 않는다)
  // 비밀번호를 너무 많이 틀려 지금 비밀번호 확인이 잠시 막혀 있는지 (unlock-lockout.ts).
  // active(취소·만료 여부)와 따로 둔다: 잠긴 링크도 취소·만료된 것은 아니라 잠금이 풀리면 다시 열린다.
  // 그동안 링크를 받은 사람은 맞는 비밀번호로도 열 수 없으므로(429), 팀이 "왜 안 열리는지"를 목록에서 알 수 있게 한다.
  // 오래 막혀 있으면(최대 24시간) 링크를 취소하고 새로 만들어 보내면 된다 (새 토큰은 잠금 기록이 없다)
  locked: boolean;
  lockedUntil: string | null; // 잠금이 풀리는 시각 (locked일 때만, 아니면 null)
  viewCount: number;
  lastViewedAt: string | null;
  createdBy: PersonRef;
  createdAt: string;
}

/** POST /shared/:token/unlock 응답. 비밀번호가 있는 링크를 열 때 X-Share-Access 헤더로 보낸다 */
export interface ShareAccessGrant {
  accessToken: string;
  expiresAt: string; // 이 시각이 지나면 비밀번호를 다시 확인한다
}

/** 링크를 만들 때만 돌려주는 값. token(=url)은 다시 조회할 수 없다 (DB에는 해시만 저장) */
export interface CreatedShareLink extends ShareLinkView {
  url: string; // 프론트 공유 페이지 주소 (APP_WEB_URL/shared/<token>)
  token: string;
}

export type ShareLinkWithRelations = ShareLink & {
  createdBy: PersonRefUser;
  delivery: Pick<Delivery, 'publicId' | 'round' | 'title'> | null;
  draftVersion:
    (Pick<DraftVersion, 'publicId' | 'version'> & { draft: Pick<Draft, 'title'> }) | null;
};

/**
 * 공유 대상의 화면 표시용 제목. 예: "최종본 (2회차)", "따뜻한 자연광 v3"
 * delivery·draftVersion만 받는다: 열람(share-link.service.ts open)은 작성자(createdBy)를 읽지 않고도 부를 수 있어야 한다
 */
export const shareTarget = (
  l: Pick<ShareLinkWithRelations, 'delivery' | 'draftVersion'>,
): ShareLinkView['target'] =>
  l.delivery
    ? {
        type: 'DELIVERY',
        id: l.delivery.publicId,
        title: `${l.delivery.title} (${l.delivery.round}회차)`,
      }
    : {
        type: 'DRAFT_VERSION',
        id: l.draftVersion?.publicId ?? '',
        title: `${l.draftVersion?.draft.title ?? ''} v${l.draftVersion?.version ?? ''}`,
      };

export const toShareLinkView = (l: ShareLinkWithRelations, now = new Date()): ShareLinkView => {
  // 막는 시각이 지났으면 이미 풀린 것이다 (상태를 따로 지우지 않는다, unlock-lockout.ts startUnlockAttempt).
  // 비밀번호가 없는 링크는 확인 자체가 없으므로 잠기지 않는다 (비밀번호를 지운 링크에 남은 기록도 무시)
  const lockedUntil =
    l.passwordHash !== null && l.unlockBlockedUntil && l.unlockBlockedUntil > now
      ? l.unlockBlockedUntil
      : null;
  return {
    id: l.publicId,
    target: shareTarget(l),
    active: !l.revokedAt && l.expiresAt > now,
    expiresAt: l.expiresAt.toISOString(),
    revokedAt: l.revokedAt?.toISOString() ?? null,
    revokedReason: (l.revokedReason as ShareLinkRevokeReason | null) ?? null,
    hasPassword: l.passwordHash !== null,
    locked: lockedUntil !== null,
    lockedUntil: lockedUntil?.toISOString() ?? null,
    viewCount: l.viewCount,
    lastViewedAt: l.lastViewedAt?.toISOString() ?? null,
    createdBy: toPersonRef(l.createdBy),
    createdAt: l.createdAt.toISOString(),
  };
};

/** 공유 페이지의 파일 하나. url·thumbnailUrl은 10분짜리 서명 URL (만료되면 공유 API를 다시 조회) */
export interface SharedFile {
  id: string;
  name: string;
  mimeType: string;
  sizeBytes: number;
  width: number | null;
  height: number | null;
  url: string;
  thumbnailUrl: string | null; // jpg·png·webp만
  previewUrl: string; // 크게 보기용 (긴 변 1600px WebP). 못 만드는 형식이면 원본 URL과 같다
}

/** GET /shared/:token 응답 */
export interface SharedView {
  type: ShareTargetType;
  title: string;
  note: string | null; // 납품 회차의 설명 (시안은 null)
  project: { title: string; workspaceName: string };
  files: SharedFile[];
  // 대표 이미지 (files[].id 중 하나). 승인된 시안이고 광고주가 촬영 기준 이미지를 골랐으면 그 이미지, 아니면 null
  coverFileId: string | null;
  // 납품 회차의 파일 전체를 ZIP 하나로 받는 서명 URL (10분, 파일 URL과 같은 만료). 시안이거나 파일이 없으면 null
  archiveUrl: string | null;
  expiresAt: string; // 링크 만료 시각
  urlsExpireAt: string; // 파일 URL 만료 시각
}
