// 슬랙식 접속 상태 (규칙: presence.rules.ts, API: presence.controller.ts).
//
// [저장]  지금 접속 중인지 = Redis 열쇠 두 개(seen·active, PING_TTL_SEC), 사람이 정한 값(상태 글·자리 비움·알림 일시 중지·숨기기) = users 칸.
//   API 서버와 워커가 나뉘어도(PROCESS_ROLE) 신호(ping)와 조회는 모두 API 서버가 받으므로 Redis 하나로 맞는다.
// [누가 볼 수 있나]  친구, 그리고 같은 작업실·프로젝트로 묶인 사람(message.service.ts contactsOf)만. 나머지에게는 아무 값도 주지 않는다
//   (오프라인으로도 주지 않는다 — '이 사람이 있다'는 것조차 알려 주지 않게). '내 접속 상태 숨기기'를 켜면 볼 수 있는 사람에게도 오프라인이다.
// [실시간]  상태가 바뀔 때만(활동↔자리 비움↔오프라인, 상태 글·알림 일시 중지 변경) 볼 수 있는 사람에게 'presence' { userId } 신호.
//   화면은 그 신호를 받으면 조회(lookup)로 다시 읽는다. 1분마다 오는 신호(ping) 자체로는 보내지 않는다.
//   shortcut: 탭을 다 닫아 열쇠가 저절로 사라질 때(→ 오프라인)는 신호를 보내지 않는다. 화면이 다시 읽을 때(창 열기·다른 신호) 맞춰진다.
//   정확한 '나감' 알림이 필요해지면 열쇠 만료 이벤트(keyspace notification)를 듣는다.
import { Injectable } from '@nestjs/common';
import { AppException } from '../../core/errors';
import { PrismaService } from '../../core/infra/prisma/prisma.service';
import { RealtimeService } from '../notifications/realtime.service';
import { FriendService } from './friend.service';
import { MessageService } from './message.service';
import {
  cleanStatus,
  clearAtFor,
  DndFor,
  dndOn,
  dndUntilFor,
  liveStatus,
  PING_TTL_SEC,
  PresenceState,
  presenceOf,
  StatusClear,
} from './presence.rules';

const SETTINGS = {
  id: true,
  publicId: true,
  statusEmoji: true,
  statusText: true,
  statusClearAt: true,
  awayManual: true,
  dndUntil: true,
  presenceHidden: true,
} as const;

/** 남에게 보이는 한 사람의 상태 */
export interface PresenceView {
  state: PresenceState;
  status: { emoji: string | null; text: string | null; clearAt: string | null } | null;
  dnd: boolean;
  /** 알림 일시 중지가 끝나는 시각 (켜져 있을 때만). 화면이 그 시각에 맞춰 다시 묻게 (R8) */
  dndUntil: string | null;
}

export interface PresenceUpdate {
  away?: boolean;
  hidden?: boolean;
  status?: { emoji?: string; text?: string; clear: StatusClear; until?: string } | null;
  dnd?: { for: DndFor; until?: string };
}

const seenKey = (pid: string) => `presence:seen:${pid}`;
const activeKey = (pid: string) => `presence:active:${pid}`;
export const LOOKUP_MAX = 200;

@Injectable()
export class PresenceService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly realtime: RealtimeService,
    private readonly messages: MessageService,
    private readonly friends: FriendService,
  ) {}

  private async settings(me: bigint) {
    return this.prisma.user.findUniqueOrThrow({ where: { id: me }, select: SETTINGS });
  }

  private async liveOf(
    publicIds: string[],
  ): Promise<Map<string, { seen: boolean; active: boolean }>> {
    const flags = await this.realtime.alive(publicIds.flatMap((p) => [seenKey(p), activeKey(p)]));
    return new Map(publicIds.map((p, i) => [p, { seen: flags[i * 2], active: flags[i * 2 + 1] }]));
  }

  /** GET /me/presence  내 상태와 설정 (내 화면에는 숨기기를 켜도 실제 상태를 보여 준다) */
  async mine(me: bigint) {
    const s = await this.settings(me);
    const live = (await this.liveOf([s.publicId])).get(s.publicId)!;
    const now = new Date();
    return {
      state: presenceOf({ ...live, awayManual: s.awayManual, hidden: false }),
      away: s.awayManual,
      hidden: s.presenceHidden,
      status: liveStatus(s, now),
      dndUntil: dndOn(s.dndUntil, now) ? s.dndUntil!.toISOString() : null,
    };
  }

  /**
   * POST /me/presence/ping { idle }  화면이 1분마다 보내는 신호. idle = 보이는 탭이 아니거나 10분 넘게 안 움직임.
   * 보이는 상태가 바뀌었을 때만 볼 수 있는 사람에게 알린다
   */
  async ping(me: bigint, idle: boolean) {
    const s = await this.settings(me);
    const before = (await this.liveOf([s.publicId])).get(s.publicId)!;
    await this.realtime.touch(
      idle ? [seenKey(s.publicId)] : [seenKey(s.publicId), activeKey(s.publicId)],
      PING_TTL_SEC,
    );
    // idle 신호가 와도 다른 탭의 active 열쇠는 그대로 둔다 (그 탭이 보이고 있을 수 있다 — 열쇠는 2.5분 뒤 저절로 사라진다)
    const after = { seen: true, active: before.active || !idle };
    const view = (l: typeof before) =>
      presenceOf({ ...l, awayManual: s.awayManual, hidden: s.presenceHidden });
    if (view(before) !== view(after)) await this.announce(me, s.publicId);
    return { ok: true };
  }

  /** PATCH /me/presence  자리 비움·숨기기·상태 글·알림 일시 중지 바꾸기 */
  async update(me: bigint, input: PresenceUpdate) {
    const now = new Date();
    const data: Record<string, unknown> = {};
    if (input.away !== undefined) data.awayManual = !!input.away;
    if (input.hidden !== undefined) data.presenceHidden = !!input.hidden;
    if (input.status !== undefined) {
      if (input.status === null)
        Object.assign(data, { statusEmoji: null, statusText: null, statusClearAt: null });
      else {
        const c = cleanStatus(input.status.emoji, input.status.text);
        if ('error' in c) throw new AppException('VALIDATION_FAILED', c.error);
        const at = clearAtFor(input.status.clear, now, input.status.until);
        if (at === 'error')
          throw new AppException('VALIDATION_FAILED', '지울 시각을 지금보다 뒤로 골라 주세요.');
        Object.assign(data, {
          statusEmoji: c.emoji,
          statusText: c.text,
          statusClearAt: c.emoji || c.text ? at : null,
        });
      }
    }
    if (input.dnd !== undefined) {
      const until = dndUntilFor(input.dnd.for, now, input.dnd.until);
      if (until === 'error')
        throw new AppException('VALIDATION_FAILED', '끝나는 시각을 지금보다 뒤로 골라 주세요.');
      data.dndUntil = until;
    }
    const s = await this.prisma.user.update({ where: { id: me }, data, select: SETTINGS });
    // 숨기기를 켜는 순간에도 알린다: 보던 사람 화면에서 바로 오프라인이 되게
    await this.announce(me, s.publicId);
    return this.mine(me);
  }

  /** 내 상태를 볼 수 있는 사람들 (친구 + 같이 일하는 사람) 의 users.id */
  /**
   * among을 주면 그 사람들 중에서만 관계를 확인한다 (O2: 조회 대상은 최대 200명인데 예전엔 내 작업실·프로젝트 관계망 전체를 읽었다).
   * 캐시를 두지 않고 매번 DB에서 확인하므로, 친구 끊기·작업실 나가기·프로젝트 제외 직후에도 바로 반영된다 (무효화할 것이 없다)
   */
  private async audience(me: bigint, among?: bigint[]): Promise<Set<bigint>> {
    const [friends, contacts] = await Promise.all([
      this.friends.friendIds(me, among),
      this.messages.contactsOf(me, among),
    ]);
    return new Set([...friends, ...contacts.keys()]);
  }

  private async announce(me: bigint, publicId: string) {
    const ids = [...(await this.audience(me))];
    if (ids.length === 0) return;
    const people = await this.prisma.user.findMany({
      where: { id: { in: ids } },
      select: { publicId: true },
    });
    await this.realtime.publish([
      { to: people.map((p) => p.publicId), event: 'presence', data: { userId: publicId } },
    ]);
  }

  /**
   * POST /me/presence/lookup { userIds }  여러 사람의 상태 (최대 LOOKUP_MAX). 볼 수 없는 사람은 결과에서 빠진다.
   * 쪽지·친구·팀원 목록이 화면에 보이는 사람들만 한 번에 묻는다
   */
  async lookup(me: bigint, userIds: string[]): Promise<Record<string, PresenceView>> {
    const want = [...new Set(userIds)].slice(0, LOOKUP_MAX);
    if (want.length === 0) return {};
    const rows = await this.prisma.user.findMany({
      where: { publicId: { in: want }, status: 'ACTIVE', deletedAt: null },
      select: SETTINGS,
    });
    const others = rows.filter((r) => r.id !== me).map((r) => r.id);
    const allowed = others.length ? await this.audience(me, others) : new Set<bigint>();
    const visible = rows.filter((r) => r.id === me || allowed.has(r.id));
    const live = await this.liveOf(visible.map((r) => r.publicId));
    const now = new Date();
    const out: Record<string, PresenceView> = {};
    for (const r of visible) {
      const hidden = r.id !== me && r.presenceHidden;
      out[r.publicId] = {
        state: presenceOf({ ...live.get(r.publicId)!, awayManual: r.awayManual, hidden }),
        // 숨긴 사람은 상태 글·알림 일시 중지도 보이지 않는다 (상태 글이 바뀌는 것으로 접속을 짐작하지 못하게)
        status: hidden ? null : liveStatus(r, now),
        dnd: !hidden && dndOn(r.dndUntil, now),
        dndUntil: !hidden && dndOn(r.dndUntil, now) ? r.dndUntil!.toISOString() : null,
      };
    }
    return out;
  }
}
