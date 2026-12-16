// 친구 (디스코드처럼): UID로 요청 → 상대가 수락하면 친구. API: friends.controller.ts, 표: schema.prisma Friendship.
//
// [왜 친구가 따로 있나]  쪽지는 같이 일하는 사이(같은 작업실·프로젝트)만 바로 보낼 수 있고, 아니면 '요청' 칸을 거친다 (message.service.ts).
//   일이 끝나 프로젝트가 지워져도 계속 연락할 사람, 아직 같이 일하지 않는 협력사를 위해 사람이 직접 고른 연결을 둔다.
//   친구끼리는 쪽지가 요청 칸을 거치지 않고(sharesContext 4번), 서로 접속 상태가 보인다 (presence.service.ts).
// [막기]  어느 쪽이든 막혀 있으면 요청할 수 없다. 막으면 친구 행을 지운다 (message.service.ts dropFriendship).
// [횟수 제한]  요청은 1분 5개·하루 30개까지. 보낸 사람 행을 잠근 트랜잭션 안에서 세어 동시에 보내도 넘지 않는다 (쪽지 보내기와 같은 방식).
// [알림]  요청이 오면 'friend.request', 수락되면 요청한 사람에게 'friend.accepted' 벨 알림. 양쪽 화면에는 'friend' 실시간 신호.
import { Injectable } from '@nestjs/common';
import { Prisma } from '../../generated/prisma/client';
import { AppException } from '../../core/errors';
import { PrismaService } from '../../core/infra/prisma/prisma.service';
import { NotificationService } from '../notifications/notification.service';
import { RealtimeService } from '../notifications/realtime.service';
import { displayName } from '../users/profile';
import { iconDataUrl } from '../workspaces/workspace-icon';
import { pairOf } from './message.rules';

export const FRIEND_REQ_PER_MINUTE = 5;
export const FRIEND_REQ_PER_DAY = 30;

const PERSON_SELECT = {
  id: true,
  publicId: true,
  uid: true,
  name: true,
  nickname: true,
  avatar: true, // 전역 omit이라 직접 고른다 (iconDataUrl이 빠짐을 잡는다)
  status: true,
  deletedAt: true,
} as const;
type PersonRow = Prisma.UserGetPayload<{ select: typeof PERSON_SELECT }>;

export interface FriendPerson {
  userId: string;
  uid: string;
  name: string;
  avatar: string | null;
  /** 친구가 된 시각 또는 요청한 시각 */
  since: string;
}

@Injectable()
export class FriendService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationService,
    private readonly realtime: RealtimeService,
  ) {}

  private person(u: PersonRow, since: Date): FriendPerson {
    return {
      userId: u.publicId,
      uid: u.uid,
      name: displayName(u),
      avatar: iconDataUrl(u.avatar),
      since: since.toISOString(),
    };
  }

  /** 내 친구 id들 (수락된 것만). 접속 상태를 볼 수 있는 사람을 고를 때 쓴다 (presence.service.ts) */
  /** among을 주면 그 사람들 중 친구만 (접속 상태 조회처럼 대상이 정해진 경우, presence.service.ts) */
  async friendIds(me: bigint, among?: bigint[]): Promise<bigint[]> {
    const rows = await this.prisma.friendship.findMany({
      where: {
        status: 'ACCEPTED',
        OR: among
          ? [
              { userAId: me, userBId: { in: among } },
              { userBId: me, userAId: { in: among } },
            ]
          : [{ userAId: me }, { userBId: me }],
      },
      select: { userAId: true, userBId: true },
    });
    return rows.map((r) => (r.userAId === me ? r.userBId : r.userAId));
  }

  /** GET /me/friends  친구 · 받은 요청 · 보낸 요청 (탈퇴한 사람·내가 막은 사람 제외) */
  async list(me: bigint) {
    const rows = await this.prisma.friendship.findMany({
      where: { OR: [{ userAId: me }, { userBId: me }] },
      orderBy: { createdAt: 'desc' },
    });
    const blocked = new Set(
      (
        await this.prisma.userBlock.findMany({
          where: { blockerId: me },
          select: { blockedId: true },
        })
      ).map((b) => b.blockedId),
    );
    const otherOf = (r: (typeof rows)[number]) => (r.userAId === me ? r.userBId : r.userAId);
    const users = await this.prisma.user.findMany({
      where: { id: { in: rows.map(otherOf) } },
      select: PERSON_SELECT,
    });
    const byId = new Map(users.map((u) => [u.id, u]));
    const friends: FriendPerson[] = [];
    const incoming: FriendPerson[] = [];
    const outgoing: FriendPerson[] = [];
    for (const r of rows) {
      const u = byId.get(otherOf(r));
      if (!u || u.status !== 'ACTIVE' || u.deletedAt || blocked.has(u.id)) continue;
      if (r.status === 'ACCEPTED') friends.push(this.person(u, r.acceptedAt ?? r.createdAt));
      else (r.requesterId === me ? outgoing : incoming).push(this.person(u, r.createdAt));
    }
    friends.sort((a, b) => a.name.localeCompare(b.name, 'ko'));
    return { friends, incoming, outgoing };
  }

  /** 상대를 찾는다 (탈퇴·정지·나 자신이면 '찾을 수 없어요') */
  private async target(me: bigint, by: { uid?: string; userId?: string }): Promise<PersonRow> {
    const u = await this.prisma.user.findFirst({
      where: {
        ...(by.userId ? { publicId: by.userId } : { uid: by.uid ?? '' }),
        status: 'ACTIVE',
        deletedAt: null,
      },
      select: PERSON_SELECT,
    });
    if (!u || u.id === me) throw new AppException('USER_NOT_FOUND', '사용자를 찾을 수 없어요.');
    return u;
  }

  /**
   * POST /me/friends { uid }  친구 요청. 상대가 이미 나에게 요청했으면 바로 수락한다(서로 요청 = 친구).
   * 반환 status: 'friends' | 'pending'. 어느 쪽이든 막혀 있으면 403, 너무 많이 보내면 429
   */
  async request(me: bigint, uid: string) {
    const other = await this.target(me, { uid });
    const blocked = await this.prisma.userBlock.count({
      where: {
        OR: [
          { blockerId: me, blockedId: other.id },
          { blockerId: other.id, blockedId: me },
        ],
      },
    });
    if (blocked > 0)
      throw new AppException('FORBIDDEN', '이 사람에게는 친구 요청을 보낼 수 없어요.');
    const pair = pairOf(me, other.id);
    const result = await this.prisma.$transaction(async (tx) => {
      // 횟수 세기와 쓰기를 내 사용자 행 잠금 안에서: 따로 세면 같은 순간의 요청들이 모두 "4개"로 세어져 제한을 넘는다
      await tx.$queryRaw`SELECT id FROM users WHERE id = ${me} FOR UPDATE`;
      const row = await tx.friendship.findUnique({ where: { userAId_userBId: pair } });
      if (row?.status === 'ACCEPTED') return 'friends' as const;
      if (row && row.requesterId === me) return 'pending' as const;
      if (row) {
        // 상대가 먼저 보낸 요청 → 수락
        await tx.friendship.update({
          where: { userAId_userBId: pair },
          data: { status: 'ACCEPTED', acceptedAt: new Date() },
        });
        await this.notifications.notifyAccount(tx, other.id, 'friend.accepted', {
          from: await this.nameOf(tx, me),
        });
        return 'friends' as const;
      }
      const now = Date.now();
      const lastMinute = await tx.friendship.count({
        where: { requesterId: me, createdAt: { gt: new Date(now - 60_000) } },
      });
      const lastDay = await tx.friendship.count({
        where: { requesterId: me, createdAt: { gt: new Date(now - 86_400_000) } },
      });
      if (lastMinute >= FRIEND_REQ_PER_MINUTE || lastDay >= FRIEND_REQ_PER_DAY)
        throw new AppException(
          'TOO_MANY_REQUESTS',
          '친구 요청을 너무 많이 보냈어요. 잠시 뒤에 다시 보내 주세요.',
        );
      await tx.friendship.create({ data: { ...pair, requesterId: me } });
      await this.notifications.notifyAccount(tx, other.id, 'friend.request', {
        from: await this.nameOf(tx, me),
      });
      return 'pending' as const;
    });
    await this.changed(me, other.id);
    return { status: result, user: this.person(other, new Date()) };
  }

  /** POST /me/friends/:userId/accept  받은 요청 수락 */
  async accept(me: bigint, userId: string) {
    const other = await this.target(me, { userId });
    const pair = pairOf(me, other.id);
    const done = await this.prisma.$transaction(async (tx) => {
      const row = await tx.friendship.findUnique({ where: { userAId_userBId: pair } });
      if (!row || row.requesterId === me)
        throw new AppException('NOT_FOUND', '받은 친구 요청을 찾을 수 없어요.');
      if (row.status === 'ACCEPTED') return false;
      await tx.friendship.update({
        where: { userAId_userBId: pair },
        data: { status: 'ACCEPTED', acceptedAt: new Date() },
      });
      await this.notifications.notifyAccount(tx, other.id, 'friend.accepted', {
        from: await this.nameOf(tx, me),
      });
      return true;
    });
    if (done) await this.changed(me, other.id);
    return { status: 'friends' as const };
  }

  /** DELETE /me/friends/:userId  받은 요청 거절 · 보낸 요청 취소 · 친구 끊기 (모두 행을 지운다. 상대에게 벨 알림은 보내지 않는다) */
  async remove(me: bigint, userId: string) {
    const u = await this.prisma.user.findUnique({
      where: { publicId: userId },
      select: { id: true },
    });
    if (!u) return { removed: false };
    const gone = await this.prisma.friendship.deleteMany({ where: pairOf(me, u.id) });
    if (gone.count > 0) await this.changed(me, u.id);
    return { removed: gone.count > 0 };
  }

  private async nameOf(tx: Prisma.TransactionClient, id: bigint): Promise<string> {
    const u = await tx.user.findUniqueOrThrow({
      where: { id },
      select: { name: true, nickname: true },
    });
    return displayName(u);
  }

  /** 두 사람 화면의 친구 목록을 다시 읽게 한다 */
  private async changed(a: bigint, b: bigint) {
    const people = await this.prisma.user.findMany({
      where: { id: { in: [a, b] } },
      select: { publicId: true },
    });
    await this.realtime.publish([{ to: people.map((p) => p.publicId), event: 'friend', data: {} }]);
  }
}
