// 사람 카드 (디스코드의 프로필 팝업처럼): 화면 어디서든 이름·얼굴에 마우스를 올리거나 초점을 주면 뜨는 작은 카드의 내용.
//   GET /users/:userId/card  (users.controller.ts)
// [누구의 카드를 볼 수 있나] 접속 상태를 볼 수 있는 사람과 같은 범위(presence.service.ts audience) + 이미 쪽지를 주고받은 사람 + 나 자신.
//   아무나 볼 수 있게 하면 public id만 알아도 이름·사진·소개를 모을 수 있다. 같이 일하지 않는 사람의 카드는 '없는 사람'처럼 404로 답해
//   "있는데 못 본다"는 것조차 알려 주지 않는다. 어느 쪽이든 막았으면(user_blocks) 역시 404.
// [같이 있는 곳] 두 사람이 함께 속한 작업실·프로젝트만 보여 준다. 상대만 있는 작업실·프로젝트 이름은 내가 알면 안 되는 정보다
import { Injectable } from '@nestjs/common';
import { AppException } from '../../core/errors';
import { PrismaService } from '../../core/infra/prisma/prisma.service';
import { displayName } from '../users/profile';
import { iconDataUrl } from '../workspaces/workspace-icon';
import { MessageService } from './message.service';
import { PresenceService, type PresenceView } from './presence.service';

const SHARED_MAX = 5; // 카드는 작다: 같이 있는 곳은 몇 개만 (더 있으면 more로 개수만)

export interface ProfileCard {
  userId: string;
  uid: string;
  name: string;
  title: string | null;
  bio: string | null;
  avatar: string | null;
  banner: string | null;
  bannerColor: string | null;
  presence: PresenceView | null;
  /** 친구 사이: friends = 친구, sent = 내가 요청함, received = 상대가 요청함, none */
  friend: 'self' | 'friends' | 'sent' | 'received' | 'none';
  shared: {
    workspaces: { id: string; name: string }[];
    projects: { id: string; title: string }[];
    more: number; // 위 둘에서 잘린 개수
  };
}

@Injectable()
export class ProfileCardService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly messages: MessageService,
    private readonly presence: PresenceService,
  ) {}

  async card(me: bigint, userId: string): Promise<ProfileCard> {
    const u = await this.prisma.user.findFirst({
      where: { publicId: userId, status: 'ACTIVE', deletedAt: null },
      select: {
        id: true,
        publicId: true,
        uid: true,
        name: true,
        nickname: true,
        title: true,
        bio: true,
        avatar: true, // 전역 omit이라 직접 고른다 (prisma.service.ts)
        banner: true,
        bannerColor: true,
      },
    });
    const notFound = () => new AppException('USER_NOT_FOUND', '사용자를 찾을 수 없어요.');
    if (!u) throw notFound();
    const self = u.id === me;
    if (!self && !(await this.canSee(me, u.id))) throw notFound();

    const [workspaces, projects, friendRow, presence] = await Promise.all([
      this.prisma.workspace.findMany({
        where: {
          deletedAt: null,
          AND: [{ members: { some: { userId: me } } }, { members: { some: { userId: u.id } } }],
        },
        select: { publicId: true, name: true },
        orderBy: { id: 'asc' },
      }),
      this.prisma.project.findMany({
        where: {
          deletedAt: null,
          AND: [{ members: { some: { userId: me } } }, { members: { some: { userId: u.id } } }],
        },
        select: { publicId: true, title: true },
        orderBy: { id: 'desc' },
      }),
      self
        ? null
        : this.prisma.friendship.findUnique({
            where: {
              userAId_userBId: { userAId: me < u.id ? me : u.id, userBId: me < u.id ? u.id : me },
            },
            select: { status: true, requesterId: true },
          }),
      this.presence.lookup(me, [u.publicId]),
    ]);
    const friend: ProfileCard['friend'] = self
      ? 'self'
      : !friendRow
        ? 'none'
        : friendRow.status === 'ACCEPTED'
          ? 'friends'
          : friendRow.requesterId === me
            ? 'sent'
            : 'received';
    return {
      userId: u.publicId,
      uid: u.uid,
      name: displayName(u),
      title: u.title,
      bio: u.bio,
      avatar: iconDataUrl(u.avatar),
      banner: iconDataUrl(u.banner),
      bannerColor: u.bannerColor,
      presence: presence[u.publicId] ?? null,
      friend,
      shared: {
        workspaces: workspaces.slice(0, SHARED_MAX).map((w) => ({ id: w.publicId, name: w.name })),
        projects: projects.slice(0, SHARED_MAX).map((p) => ({ id: p.publicId, title: p.title })),
        more:
          Math.max(0, workspaces.length - SHARED_MAX) + Math.max(0, projects.length - SHARED_MAX),
      },
    };
  }

  /** 카드를 볼 수 있는 사이인지: 막힘 없음 + (같이 일함·친구 | 쪽지 묶음이 이미 있음) */
  private async canSee(me: bigint, other: bigint): Promise<boolean> {
    const blocked = await this.prisma.userBlock.count({
      where: {
        OR: [
          { blockerId: me, blockedId: other },
          { blockerId: other, blockedId: me },
        ],
      },
    });
    if (blocked > 0) return false;
    if (await this.messages.sharesContext(me, other)) return true;
    // 같이 일하는 사이는 끝났어도 쪽지를 주고받던 사람: 쪽지 화면에서 이름을 눌렀을 때 카드가 떠야 한다
    const thread = await this.prisma.directThread.count({
      where: {
        OR: [
          { userAId: me, userBId: other },
          { userAId: other, userBId: me },
        ],
      },
    });
    return thread > 0;
  }
}
