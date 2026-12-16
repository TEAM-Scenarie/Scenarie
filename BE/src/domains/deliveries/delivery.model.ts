// 납품 회차의 응답용 모양과 변환 함수. (3차)
//
// [광고주에게 보이는 설명(note)과 팀 전용 메모(internalNote)]
//   note는 광고주가 회차 응답·공유 페이지(/shared/:token)에서 보는 설명이다. internalNote는 제작자 팀끼리만 보는 메모라서
//   광고주가 받는 응답에는 필드 자체를 넣지 않는다 (audience = 'CLIENT'). 공유 페이지는 note만 쓴다 (share-link.service.ts open).
//   광고주에게 가는 메일(납품 알림·리마인더)에는 둘 다 넣지 않는다 (delivery-reminder.ts).
import { Delivery, DeliveryComment, DeliveryStatus, File } from '../../generated/prisma/client';
import { FileView, toFileView } from '../files/file.model';
import { PersonRef, PersonRefUser, toPersonRef } from '../projects/project.model';

export interface DeliveryView {
  id: string; // deliveries.public_id
  round: number; // 몇 번째 납품인지 (1부터. 폐기한 회차도 번호를 차지한다)
  title: string;
  note: string | null; // 광고주에게 보이는 설명 (회차 응답·공유 페이지)
  // 제작자 팀 전용 메모. 팀이 받는 응답에만 있고, 광고주가 받는 응답에는 이 필드가 없다 (파일 상단 주석)
  internalNote?: string | null;
  status: DeliveryStatus;
  files: FileView[]; // 올린 순서대로. 내용은 GET /files/:fid/download, 전체는 GET /deliveries/:did/download (ZIP)
  createdBy: PersonRef;
  sentBy: PersonRef | null; // 납품(PREPARING → SENT)한 사람. 납품 전이면 null
  sentAt: string | null;
  // 이 시각까지 광고주가 응답하지 않으면 자동으로 수령 확정된다. 확인을 기다리는(SENT) 회차이고
  // 자동 확정이 켜져 있을 때만 값이 있다 (기한 없이 납품한 회차·다른 상태는 null)
  autoAcceptAt: string | null;
  autoAccepted: boolean; // true면 광고주 대신 시스템이 기한이 지나 수령 확정함 (decidedBy는 null)
  // true면 응답할 수 있는 광고주가 남지 않아 제작자 팀(MANAGER)이 닫음 (status: ACCEPTED, decidedBy는 null, autoAccepted는 false).
  // 누가 닫았는지는 활동 기록 delivery.closed (delivery.service.ts close)
  closedByTeam: boolean;
  decidedBy: PersonRef | null; // 수령 확인·수정 요청한 광고주
  decidedAt: string | null;
  decisionNote: string | null; // 수령 확인 메모 또는 수정 요청 내용
  discardedAt: string | null; // 폐기한 시각 (status: DISCARDED)
  createdAt: string;
}

export type DeliveryWithRelations = Delivery & {
  createdBy: PersonRefUser;
  sentBy: PersonRefUser | null;
  decidedBy: PersonRefUser | null;
  files: (File & { uploadedBy: PersonRefUser })[];
};

/**
 * @param autoAcceptEnabled 자동 수령 확정이 켜져 있는지 (DELIVERY_AUTO_ACCEPT_DAYS > 0).
 *   꺼져 있으면 저장된 기한이 있어도 확정하지 않으므로(delivery-reminder.service.ts) 응답에도 보여주지 않는다.
 *   기본값 없이 필수로 받는다: 빠뜨리고 부르면 자동 확정이 꺼져 있어도 autoAcceptAt이 나가므로, 호출하는 쪽이 설정값을 꼭 넘기게 한다
 * @param audience 응답을 받는 사람. 'TEAM'(제작자 팀)에게만 internalNote를 넣는다.
 *   기본값 없이 필수로 받는다: 빠뜨리고 부를 때 팀 메모가 광고주에게 나가는 일이 없게, 호출하는 쪽이 받는 사람을 꼭 정하게 한다
 */
export const toDeliveryView = (
  d: DeliveryWithRelations,
  autoAcceptEnabled: boolean,
  audience: 'TEAM' | 'CLIENT',
): DeliveryView => ({
  id: d.publicId,
  round: d.round,
  title: d.title,
  note: d.note,
  ...(audience === 'TEAM' && { internalNote: d.internalNote }),
  status: d.status,
  files: d.files.map(toFileView),
  createdBy: toPersonRef(d.createdBy),
  sentBy: d.sentBy ? toPersonRef(d.sentBy) : null,
  sentAt: d.sentAt?.toISOString() ?? null,
  autoAcceptAt:
    autoAcceptEnabled && d.status === 'SENT' ? (d.autoAcceptAt?.toISOString() ?? null) : null,
  autoAccepted: d.autoAccepted,
  // 따로 저장하지 않고 세 값으로 판단한다: ACCEPTED가 되는 길은 광고주의 수령 확인(decidedBy를 남김), 자동 확정(autoAccepted),
  // 팀이 닫기 셋뿐이라, 앞의 둘이 아니면 팀이 닫은 것이다. (사용자 행은 지우지 않고 탈퇴 표시만 하므로 decidedBy가 비지 않는다)
  closedByTeam: d.status === 'ACCEPTED' && !d.autoAccepted && d.decidedById === null,
  decidedBy: d.decidedBy ? toPersonRef(d.decidedBy) : null,
  decidedAt: d.decidedAt?.toISOString() ?? null,
  decisionNote: d.decisionNote,
  discardedAt: d.discardedAt?.toISOString() ?? null,
  createdAt: d.createdAt.toISOString(),
});

/** 회차 의견 (시안 의견 CommentView와 같은 모양, imageIndex 대신 fileId) */
export interface DeliveryCommentView {
  id: string;
  author: PersonRef;
  body: string;
  fileId: string | null; // 이 회차의 특정 파일에 대한 의견이면 그 파일 id, 회차 전체 의견이면 null
  createdAt: string;
}

export const toDeliveryCommentView = (
  c: DeliveryComment & { author: PersonRefUser; file: { publicId: string } | null },
): DeliveryCommentView => ({
  id: c.publicId,
  author: toPersonRef(c.author),
  body: c.body,
  fileId: c.file?.publicId ?? null,
  createdAt: c.createdAt.toISOString(),
});
