// 앱 안 알림의 응답 모양. (만드는 규칙: notification.service.ts, 받는 사람·공개 범위: notification-audience.ts)
import { Notification, Prisma } from '../../generated/prisma/client';

export interface NotificationView {
  id: string; // notifications.public_id
  type: string; // 활동 기록의 action과 같은 값 (예: 'draft_version.approved') → 프론트가 이 값으로 문구를 고른다
  actor: { userId: string; name: string; avatar: string | null } | null; // 한 사람 (계정을 찾을 수 없으면 null)
  project: { id: string; title: string } | null; // 프로젝트 밖 일(작업실·멤버·초대)이면 null
  workspace: { id: string; name: string } | null;
  payload: Prisma.JsonValue | null; // 활동 기록의 payload를 받는 사람이 볼 수 있게 거른 것
  readAt: string | null;
  createdAt: string;
}

/** 목록 응답. 페이지 정보(meta)에 안 읽은 알림 수(unread)가 함께 온다 (response.interceptor.ts가 meta로 옮긴다) */
export interface NotificationPage {
  items: NotificationView[];
  page: number;
  size: number;
  total: number;
  unread: number;
}

/** 알림 한 행 + 따로 읽어 온 사람·프로젝트·작업실 (외래 키가 없어 join 대신 id로 모아 읽는다, schema.prisma Notification) */
export const toNotificationView = (
  n: Notification,
  refs: {
    actor?: NotificationView['actor'];
    project?: NotificationView['project'];
    workspace?: NotificationView['workspace'];
  },
): NotificationView => ({
  id: n.publicId,
  type: n.type,
  actor: refs.actor ?? null,
  project: refs.project ?? null,
  workspace: refs.workspace ?? null,
  payload: n.payload,
  readAt: n.readAt?.toISOString() ?? null,
  createdAt: n.createdAt.toISOString(),
});
