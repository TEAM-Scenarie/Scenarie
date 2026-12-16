// 사용자 사이 쪽지·차단·쪽지 신고 (API: messages.controller.ts, 규칙: message.rules.ts, 표: schema.prisma "사용자 사이 쪽지").
//
// [누가 누구에게 보낼 수 있나]  UID만 알면 누구에게나 묶음을 열 수 있다. 다만 같이 일하지 않는 사이면 '쪽지 요청'이 된다
//   (디스코드 메시지 요청처럼). 같이 일하는 사이(sharesContext)는 바로 보통 묶음이다:
//   - 같은 작업실의 팀원끼리
//   - 프로젝트 참여자(담당·광고주)끼리, 그리고 참여자 ↔ 그 프로젝트 작업실의 대표·관리자
// [쪽지 요청]  direct_threads.request_to = 받는 사람. 받는 사람의 '요청' 칸에만 보이고(안 읽은 수에 세지 않는다),
//   보낸 사람은 수락 전에 쪽지 1개만 보낼 수 있다(REQUEST_SEND_MAX). 받는 사람이 수락하거나 답장하면 보통 묶음이 되고,
//   거절하면 받는 사람 목록에서 사라지고 보낸 사람은 더 보낼 수 없다(보낸 사람에게는 알리지 않는다 — 거절당한 걸 알면 다른 계정으로 다시 조른다).
//   같이 일하는 사이가 되면(같은 프로젝트에 초대됨 등) 다음 보내기에서 저절로 보통 묶음이 된다.
//   왜 1개: 모르는 사람이 UID만 알고 쪽지를 쏟아붓지 못하게. 받는 사람은 첫 쪽지 하나로 누구인지 보고 정한다
// [차단]  어느 쪽이든 막혀 있으면 보낼 수 없다. 막은 사람의 목록에서는 그 묶음이 사라진다 (막힌 사람은 모른다 — 보낼 때만 거절된다).
// [실시간]  보낸 뒤 받는 사람에게 'dm' 신호(묶음 id·안 읽은 묶음 수)를 보내고, 묶음에서 처음 안 읽은 쪽지일 때만 벨 알림 'dm.received'를 남긴다
//   (한 사람이 연달아 보낸 쪽지마다 벨이 쌓이지 않게).
// [개인정보]  운영자는 신고된 쪽지와 앞뒤 5개만 본다 (reportContext). 받은편지함 전체를 여는 API는 만들지 않는다.
// [보관]  탈퇴하면 그 사람이 보낸 쪽지 본문을 지운다 (user.service.ts 탈퇴 트랜잭션). 신고의 본문 사본은 처리 근거라 남긴다.
import { Injectable } from '@nestjs/common';
import { MessageReportReason, MessageReportStatus, Prisma } from '../../generated/prisma/client';
import { newPublicId } from '../../core/common/utils/crypto';
import { AppException } from '../../core/errors';
import { PrismaService } from '../../core/infra/prisma/prisma.service';
import { NotificationService } from '../notifications/notification.service';
import { RealtimeService } from '../notifications/realtime.service';
import { displayName } from '../users/profile';
import { iconDataUrl } from '../workspaces/workspace-icon';
import {
  cleanBody,
  overSendLimit,
  pairOf,
  previewOf,
  REPORT_MEMO_MAX,
  REQUEST_SEND_MAX,
  requestStateOf,
  parseThreadCursor,
  threadCursor,
} from './message.rules';

/** 화면에 보이는 사람 한 명 (쪽지 상대·받는 사람 고르기) */
export interface DmPerson {
  userId: string;
  uid: string;
  name: string;
  avatar: string | null;
  /** 어디서 같이 일하는지 (예: '판사스튜디오 · 팀원', '봄 촬영 · 광고주') */
  where: string[];
}

const PERSON_SELECT = {
  id: true,
  publicId: true,
  uid: true,
  name: true,
  nickname: true,
  avatar: true,
  status: true,
} as const;
type PersonRow = Prisma.UserGetPayload<{ select: typeof PERSON_SELECT }>;

const ROLE_LABEL: Record<string, string> = {
  OWNER: '대표',
  MANAGER: '관리자',
  MEMBER: '팀원',
  ASSIGNEE: '담당',
  CLIENT: '광고주',
};
const PAGE = 50;

@Injectable()
export class MessageService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationService,
    private readonly realtime: RealtimeService,
  ) {}

  // ---------- 함께 일하는 사람 ----------

  /**
   * 나와 같은 작업실·프로젝트로 묶인 사람들 (id → 어디서 묶였는지). 탈퇴한 사람·나 자신은 뺀다.
   * 쪽지 상대 고르기와 보내기 권한 확인이 같은 함수를 써서, 고를 수 있는 사람과 보낼 수 있는 사람이 어긋나지 않는다
   */
  async contactsOf(me: bigint, among?: bigint[]): Promise<Map<bigint, string[]>> {
    // among = 이 사람들과의 관계만 보면 될 때 (접속 상태 조회, O2). 상대 쪽 조회 4곳에 같은 조건을 걸어 결과는 전체의 부분집합 그대로다
    const only = among ? { userId: { in: among } } : {};
    const out = new Map<bigint, string[]>();
    const add = (id: bigint, where: string) => {
      if (id === me) return;
      const list = out.get(id) ?? [];
      if (!list.includes(where)) list.push(where);
      out.set(id, list);
    };
    // 1) 내가 속한 작업실의 팀원끼리
    const myWs = await this.prisma.workspaceMember.findMany({
      where: { userId: me, workspace: { deletedAt: null } },
      select: { workspaceId: true, role: true, workspace: { select: { name: true } } },
    });
    const wsIds = myWs.map((w) => w.workspaceId);
    if (wsIds.length > 0) {
      const mates = await this.prisma.workspaceMember.findMany({
        where: { workspaceId: { in: wsIds }, ...only },
        select: { userId: true, role: true, workspace: { select: { name: true } } },
      });
      for (const m of mates) add(m.userId, `${m.workspace.name} · ${ROLE_LABEL[m.role]}`);
    }
    // 2) 내가 참여한 프로젝트(담당·광고주): 다른 참여자 + 그 작업실의 대표·관리자
    const myProjects = await this.prisma.projectMember.findMany({
      where: { userId: me, project: { deletedAt: null } },
      select: { projectId: true, project: { select: { title: true, workspaceId: true } } },
    });
    if (myProjects.length > 0) {
      const pids = myProjects.map((p) => p.projectId);
      const peers = await this.prisma.projectMember.findMany({
        where: { projectId: { in: pids }, ...only },
        select: { userId: true, role: true, project: { select: { title: true } } },
      });
      for (const p of peers) add(p.userId, `${p.project.title} · ${ROLE_LABEL[p.role]}`);
      const leads = await this.prisma.workspaceMember.findMany({
        where: {
          workspaceId: { in: myProjects.map((p) => p.project.workspaceId) },
          role: { in: ['OWNER', 'MANAGER'] },
          ...only,
        },
        select: { userId: true, role: true, workspaceId: true },
      });
      for (const l of leads) {
        const titles = myProjects
          .filter((p) => p.project.workspaceId === l.workspaceId)
          .map((p) => p.project.title);
        for (const t of titles) add(l.userId, `${t} · ${ROLE_LABEL[l.role]}`);
      }
    }
    // 3) 내가 대표·관리자인 작업실의 프로젝트 참여자 (광고주 포함)
    const leadWs = myWs
      .filter((w) => w.role === 'OWNER' || w.role === 'MANAGER')
      .map((w) => w.workspaceId);
    if (leadWs.length > 0) {
      const members = await this.prisma.projectMember.findMany({
        where: { project: { workspaceId: { in: leadWs }, deletedAt: null }, ...only },
        select: { userId: true, role: true, project: { select: { title: true } } },
      });
      for (const m of members) add(m.userId, `${m.project.title} · ${ROLE_LABEL[m.role]}`);
    }
    return out;
  }

  /**
   * 두 사람이 지금 함께 일하는지 (contactsOf와 같은 세 규칙) 를 쿼리 한 번으로. 쪽지 보내기마다 쓴다.
   * contactsOf는 고르기 화면용으로 모든 상대와 "어디서 묶였는지"까지 만들어 쿼리가 5~6번이라, 보내기마다 돌리기엔 무거웠다.
   * 규칙: 1) 같은 작업실의 팀원  2) 같은 프로젝트 참여자  3) 한쪽이 프로젝트 참여자이고 다른 쪽이 그 작업실의 대표·관리자 (방향은 둘 다)
   *       4) 친구 (friendships ACCEPTED) — 친구끼리는 쪽지가 '요청' 칸을 거치지 않는다 (friend.service.ts)
   */
  async sharesContext(a: bigint, b: bigint): Promise<boolean> {
    const rows = await this.prisma.$queryRaw<{ ok: number }[]>`
      SELECT 1 AS ok FROM friendships f
        WHERE f.status = 'ACCEPTED' AND f.user_a_id = LEAST(${a}, ${b}) AND f.user_b_id = GREATEST(${a}, ${b})
      UNION ALL
      SELECT 1 FROM workspace_members x
        JOIN workspace_members y ON y.workspace_id = x.workspace_id AND y.user_id = ${b}
        JOIN workspaces w ON w.id = x.workspace_id AND w.deleted_at IS NULL
        WHERE x.user_id = ${a}
      UNION ALL
      SELECT 1 FROM project_members x
        JOIN project_members y ON y.project_id = x.project_id AND y.user_id = ${b}
        JOIN projects p ON p.id = x.project_id AND p.deleted_at IS NULL
        WHERE x.user_id = ${a}
      UNION ALL
      SELECT 1 FROM project_members pm
        JOIN projects p ON p.id = pm.project_id AND p.deleted_at IS NULL
        JOIN workspace_members wm ON wm.workspace_id = p.workspace_id AND wm.role IN ('OWNER', 'MANAGER')
        WHERE (pm.user_id = ${a} AND wm.user_id = ${b}) OR (pm.user_id = ${b} AND wm.user_id = ${a})
      LIMIT 1`;
    return rows.length > 0;
  }

  private person(u: PersonRow, where: string[] = []): DmPerson {
    return {
      userId: u.publicId,
      uid: u.uid,
      name: displayName(u),
      avatar: iconDataUrl(u.avatar),
      where,
    };
  }

  /** GET /me/messages/contacts  쪽지를 보낼 수 있는 사람들 (탈퇴·정지한 사람, 내가 막은 사람 제외) */
  async contacts(me: bigint): Promise<DmPerson[]> {
    const map = await this.contactsOf(me);
    if (map.size === 0) return [];
    const blocked = await this.blockedSet(me);
    const users = await this.prisma.user.findMany({
      where: {
        id: { in: [...map.keys()].filter((id) => !blocked.has(id)) },
        status: 'ACTIVE',
        deletedAt: null,
      },
      select: PERSON_SELECT,
    });
    return users
      .map((u) => this.person(u, (map.get(u.id) ?? []).slice(0, 3)))
      .sort((a, b) => a.name.localeCompare(b.name, 'ko'));
  }

  /** 어느 쪽이든 막았는지 */
  private async isBlockedEither(a: bigint, b: bigint): Promise<boolean> {
    const n = await this.prisma.userBlock.count({
      where: {
        OR: [
          { blockerId: a, blockedId: b },
          { blockerId: b, blockedId: a },
        ],
      },
    });
    return n > 0;
  }

  /** 내가 막은 사람들 */
  private async blockedSet(me: bigint): Promise<Set<bigint>> {
    const rows = await this.prisma.userBlock.findMany({
      where: { blockerId: me },
      select: { blockedId: true },
    });
    return new Set(rows.map((r) => r.blockedId));
  }

  // ---------- 묶음 ----------

  /**
   * POST /me/messages/threads { userId | uid }  그 사람과의 묶음을 열거나 만든다.
   * 새로 만드는 묶음은 같이 일하는 사이면 보통 묶음, 아니면 쪽지 요청(request_to = 상대)이 된다.
   * 탈퇴·정지한 사람이면 404처럼 '찾을 수 없어요'. 어느 쪽이든 막혀 있으면 403
   */
  async open(me: bigint, target: { userId?: string; uid?: string }) {
    const other = await this.prisma.user.findFirst({
      where: {
        ...(target.userId ? { publicId: target.userId } : { uid: target.uid ?? '' }),
        status: 'ACTIVE',
        deletedAt: null,
      },
      select: PERSON_SELECT,
    });
    if (!other || other.id === me)
      throw new AppException('USER_NOT_FOUND', '쪽지를 보낼 사람을 찾을 수 없어요.');
    if (await this.isBlockedEither(me, other.id))
      throw new AppException('FORBIDDEN', '이 사람에게는 쪽지를 보낼 수 없어요.');
    const shared = await this.sharesContext(me, other.id);
    const pair = pairOf(me, other.id);
    // 이미 있는 묶음은 그대로 연다 (요청 상태도 그대로). 새 묶음만 같이 일하는지에 따라 요청으로 만든다
    const thread = await this.prisma.directThread.upsert({
      where: { userAId_userBId: pair },
      create: { publicId: newPublicId(), ...pair, requestTo: shared ? null : other.id },
      update: {},
      select: { publicId: true, requestTo: true },
    });
    return {
      threadId: thread.publicId,
      with: this.person(other),
      request: requestStateOf(me, thread),
    };
  }

  /** 내 묶음을 찾는다 (남의 묶음이면 404) */
  private async myThread(me: bigint, threadId: string) {
    const t = await this.prisma.directThread.findUnique({ where: { publicId: threadId } });
    if (!t || (t.userAId !== me && t.userBId !== me))
      throw new AppException('NOT_FOUND', '쪽지를 찾을 수 없어요.');
    const isA = t.userAId === me;
    return { t, isA, other: isA ? t.userBId : t.userAId, myReadAt: isA ? t.aReadAt : t.bReadAt };
  }

  /** 안 읽은 쪽지가 있는 묶음 수 (사이드바 쪽지 아이콘의 숫자). 내가 막은 사람의 묶음은 세지 않는다 */
  async unreadThreads(me: bigint): Promise<number> {
    const rows = await this.prisma.$queryRaw<{ n: bigint }[]>`
      SELECT COUNT(*) AS n FROM direct_threads t
      WHERE (t.user_a_id = ${me} OR t.user_b_id = ${me})
        AND (t.request_to IS NULL OR t.request_to <> ${me})
        AND NOT EXISTS (SELECT 1 FROM user_blocks b WHERE b.blocker_id = ${me}
              AND b.blocked_id = IF(t.user_a_id = ${me}, t.user_b_id, t.user_a_id))
        AND EXISTS (SELECT 1 FROM direct_messages m
              WHERE m.thread_id = t.id AND m.sender_id <> ${me} AND m.deleted_at IS NULL AND m.hidden_at IS NULL
                AND m.created_at > COALESCE(IF(t.user_a_id = ${me}, t.a_read_at, t.b_read_at), '1970-01-01'))`;
    return Number(rows[0]?.n ?? 0);
  }

  /**
   * GET /me/messages/threads?cursor=&limit=  내 묶음 목록 (최근 쪽지 순, 한 번에 최대 50개, 다음은 nextCursor로). 운영팀 쪽지 묶음은 화면이 알림(admin.message)으로 따로 붙인다.
   * [목록에서 빼는 묶음]  막은 사람의 묶음, 내가 거절한 요청, 받은 요청인데 아직 쪽지가 없는 묶음(상대가 열기만 하고 안 보냄).
   *   이 조건은 SQL에서 50개를 자르기 "전에" 건다. 예전처럼 50개를 먼저 읽고 메모리에서 거르면,
   *   최근 50개가 거절·차단 묶음으로 차 있을 때 그 뒤의 정상 묶음이 목록에서 통째로 사라졌다.
   * [배지 숫자]  unreadThreads·requests는 목록 50개가 아니라 전체 묶음 기준으로 따로 센다 (목록 밖 묶음도 숫자에 들어가게).
   * [쿼리 수]  묶음 id 1번 + 묶음·사람·마지막 쪽지·안 읽은 수 묶음 조회 + 배지 2번. 예전에는 묶음마다 2번씩(최대 100번 넘게) 읽었다
   */
  async threads(me: bigint, cursor?: string, limit = PAGE) {
    // 다음 페이지 (?cursor=, message.rules.ts threadCursor): 받은 표의 (시각, 묶음) 자리 "뒤"만. 표의 묶음은 내 묶음일 때만 기준이 된다
    let after = Prisma.empty;
    if (cursor !== undefined) {
      const c = parseThreadCursor(cursor);
      if (!c) throw new AppException('VALIDATION_FAILED', '목록 위치 값이 올바르지 않아요.');
      const at = await this.prisma.directThread.findFirst({
        where: { publicId: c.publicId, OR: [{ userAId: me }, { userBId: me }] },
        select: { id: true },
      });
      if (!at) throw new AppException('VALIDATION_FAILED', '목록 위치 값이 올바르지 않아요.');
      after = Prisma.sql`AND (t.last_at < ${c.at} OR (t.last_at = ${c.at} AND t.id < ${at.id}))`;
    }
    // 한 개 더 읽어 다음 페이지가 있는지 안다
    const idRows = await this.prisma.$queryRaw<{ id: bigint }[]>`
      SELECT t.id FROM direct_threads t
      WHERE ${this.visibleThreadSql(me)} ${after}
      ORDER BY t.last_at DESC, t.id DESC
      LIMIT ${limit + 1}`;
    const ids = idRows.slice(0, limit).map((r) => r.id);
    const hasMore = idRows.length > limit;
    const [rows, lastIds, unreadRows, unreadThreads, requests] = await Promise.all([
      this.prisma.directThread.findMany({ where: { id: { in: ids } } }),
      ids.length
        ? this.prisma.directMessage.groupBy({
            by: ['threadId'],
            where: { threadId: { in: ids } },
            _max: { id: true },
          })
        : [],
      // 상대가 보낸, 내가 아직 안 읽은 쪽지 수 (unreadThreads와 같은 조건. 두 사람 묶음이라 "내가 보내지 않은 것" = 상대가 보낸 것)
      ids.length
        ? this.prisma.$queryRaw<{ threadId: bigint; n: bigint }[]>`
            SELECT m.thread_id AS threadId, COUNT(*) AS n
            FROM direct_messages m JOIN direct_threads t ON t.id = m.thread_id
            WHERE m.thread_id IN (${Prisma.join(ids)}) AND m.sender_id <> ${me}
              AND m.deleted_at IS NULL AND m.hidden_at IS NULL
              AND m.created_at > COALESCE(IF(t.user_a_id = ${me}, t.a_read_at, t.b_read_at), '1970-01-01')
            GROUP BY m.thread_id`
        : [],
      this.unreadThreads(me),
      // 받은 요청 수 ('요청' 칸). 쪽지 아이콘 숫자에는 넣지 않는다 — 모르는 사람이 숫자를 띄우지 못하게
      this.prisma.$queryRaw<{ n: bigint }[]>`
        SELECT COUNT(*) AS n FROM direct_threads t
        WHERE t.request_to = ${me} AND ${this.visibleThreadSql(me)}`,
    ]);
    const lastRows = await this.prisma.directMessage.findMany({
      where: { id: { in: lastIds.flatMap((g) => (g._max.id ? [g._max.id] : [])) } },
    });
    const lastBy = new Map(lastRows.map((m) => [m.threadId, m]));
    const unreadBy = new Map(unreadRows.map((r) => [r.threadId, Number(r.n)]));
    const order = new Map(ids.map((id, i) => [id, i]));
    rows.sort((x, y) => order.get(x.id)! - order.get(y.id)!);
    const otherIds = rows.map((t) => (t.userAId === me ? t.userBId : t.userAId));
    const people = await this.prisma.user.findMany({
      where: { id: { in: otherIds } },
      select: PERSON_SELECT,
    });
    const byId = new Map(people.map((p) => [p.id, p]));
    const items = rows.map((t) => {
      const other = t.userAId === me ? t.userBId : t.userAId;
      const last = lastBy.get(t.id);
      const u = byId.get(other);
      return {
        id: t.publicId,
        with: u
          ? { ...this.person(u), withdrawn: u.status === 'WITHDRAWN' }
          : {
              userId: '',
              uid: '',
              name: '알 수 없는 사용자',
              avatar: null,
              where: [],
              withdrawn: true,
            },
        last: last && {
          text: last.deletedAt || last.hiddenAt ? null : previewOf(last.body),
          mine: last.senderId === me,
          at: last.createdAt.toISOString(),
        },
        unread: unreadBy.get(t.id) ?? 0,
        lastAt: t.lastAt.toISOString(),
        /** null = 보통 묶음, 'incoming' = 내가 받은 쪽지 요청, 'outgoing' = 내가 보낸 요청(아직 수락 안 됨) */
        request: requestStateOf(me, t),
      };
    });
    const tail = rows[rows.length - 1];
    return {
      items,
      // 다음 페이지 표. 없으면 null (끝). 배지 숫자(unreadThreads·requests)는 페이지와 관계없이 늘 전체 기준이다
      nextCursor: hasMore && tail ? threadCursor(tail.lastAt, tail.publicId) : null,
      unreadThreads,
      requests: Number(requests[0]?.n ?? 0),
    };
  }

  /** 내 목록에 보이는 묶음 조건 (threads 참고). direct_threads를 t로 부르는 쿼리에 끼워 쓴다 */
  private visibleThreadSql(me: bigint) {
    return Prisma.sql`(t.user_a_id = ${me} OR t.user_b_id = ${me})
      AND NOT EXISTS (SELECT 1 FROM user_blocks b WHERE b.blocker_id = ${me}
            AND b.blocked_id = IF(t.user_a_id = ${me}, t.user_b_id, t.user_a_id))
      AND NOT (t.request_to <=> ${me} AND (t.request_declined_at IS NOT NULL
            OR NOT EXISTS (SELECT 1 FROM direct_messages m0 WHERE m0.thread_id = t.id)))`;
  }

  /** GET /me/messages/threads/:id?before=  묶음의 쪽지 (최신 50개부터, before = 이 쪽지보다 앞) */
  async messages(me: bigint, threadId: string, before?: string) {
    const { t } = await this.myThread(me, threadId);
    let cursor: bigint | undefined;
    if (before) {
      const b = await this.prisma.directMessage.findUnique({
        where: { publicId: before },
        select: { id: true, threadId: true },
      });
      if (b && b.threadId === t.id) cursor = b.id;
    }
    const rows = await this.prisma.directMessage.findMany({
      where: { threadId: t.id, ...(cursor && { id: { lt: cursor } }) },
      orderBy: { id: 'desc' },
      take: PAGE + 1,
    });
    const more = rows.length > PAGE;
    return {
      items: rows
        .slice(0, PAGE)
        .reverse()
        .map((m) => ({
          id: m.publicId,
          mine: m.senderId === me,
          // 지운 쪽지·숨긴 쪽지는 본문을 보내지 않는다 (자리만 남겨 대화 흐름이 끊기지 않게)
          text: m.deletedAt || m.hiddenAt ? null : m.body,
          state: m.hiddenAt ? 'hidden' : m.deletedAt ? 'deleted' : 'ok',
          at: m.createdAt.toISOString(),
        })),
      more,
    };
  }

  /** POST /me/messages/threads/:id/read  다 읽음 (지금 시각까지) */
  async read(me: bigint, threadId: string) {
    const { t, isA } = await this.myThread(me, threadId);
    await this.prisma.directThread.update({
      where: { id: t.id },
      data: isA ? { aReadAt: new Date() } : { bReadAt: new Date() },
    });
    return { unreadThreads: await this.unreadThreads(me) };
  }

  /**
   * POST /me/messages/threads/:id  쪽지 보내기 { text }.
   * 거절: 어느 쪽이든 막았거나, 거절당한 요청이거나, 수락 전 요청에 이미 1개를 보냈으면 403. 상대가 탈퇴·정지면 409, 너무 많이 보내면 429.
   * 받은 요청에 답장하면 수락한 것으로 본다. 같이 일하는 사이가 됐으면 보낸 요청도 보통 묶음이 된다
   */
  async send(me: bigint, threadId: string, raw: unknown) {
    const cleaned = cleanBody(raw);
    if ('error' in cleaned) throw new AppException('VALIDATION_FAILED', cleaned.error);
    const { t, isA, other } = await this.myThread(me, threadId);
    const peer = await this.prisma.user.findUnique({
      where: { id: other },
      select: { publicId: true, status: true, deletedAt: true },
    });
    if (!peer || peer.status !== 'ACTIVE' || peer.deletedAt) {
      throw new AppException(
        'INVALID_STATUS_TRANSITION',
        '이 사람에게는 더 이상 쪽지를 보낼 수 없어요.',
      );
    }
    if (await this.isBlockedEither(me, other))
      throw new AppException('FORBIDDEN', '이 사람에게는 쪽지를 보낼 수 없어요.');
    // 쪽지 요청: 받은 쪽이 보내면 수락, 보낸 쪽이면 거절됐는지·같이 일하게 됐는지 본다 (1개 제한은 아래 잠금 안에서 센다)
    let clearRequest = false;
    let limitRequest = false;
    if (t.requestTo === me) clearRequest = true;
    else if (t.requestTo === other) {
      if (t.requestDeclinedAt)
        throw new AppException('FORBIDDEN', '이 사람에게는 쪽지를 보낼 수 없어요.');
      if (await this.sharesContext(me, other)) clearRequest = true;
      else limitRequest = true;
    }
    const otherReadAt = isA ? t.bReadAt : t.aReadAt;
    const me_ = await this.prisma.user.findUniqueOrThrow({
      where: { id: me },
      select: { name: true, nickname: true },
    });
    const msg = await this.prisma.$transaction(async (tx) => {
      // 보낸 수 세기와 새 쪽지 쓰기를 보낸 사람 행 잠금 안에서 한다: 따로 세면 같은 순간의 요청 수십 개가 모두 "19개"로 세어져 1분·하루 제한을 넘겼다.
      // 같은 사람의 보내기만 줄을 서고, 다른 사람끼리는 서로 기다리지 않는다
      await tx.$queryRaw`SELECT id FROM users WHERE id = ${me} FOR UPDATE`;
      const now = Date.now();
      // 한 트랜잭션 연결이라 차례로 센다
      const lastMinute = await tx.directMessage.count({
        where: { senderId: me, createdAt: { gt: new Date(now - 60_000) } },
      });
      const lastDay = await tx.directMessage.count({
        where: { senderId: me, createdAt: { gt: new Date(now - 86_400_000) } },
      });
      const limited = overSendLimit(lastMinute, lastDay);
      if (limited) throw new AppException('TOO_MANY_REQUESTS', limited);
      // 수락 전 요청은 1개까지 (같은 잠금 안에서 세어 동시에 보내도 넘지 않는다)
      if (limitRequest) {
        const sent = await tx.directMessage.count({ where: { threadId: t.id, senderId: me } });
        if (sent >= REQUEST_SEND_MAX)
          throw new AppException('FORBIDDEN', '상대가 쪽지 요청을 받아 주면 더 보낼 수 있어요.');
      }
      // 상대에게 이미 안 읽은 내 쪽지가 있으면 벨 알림을 또 쌓지 않는다 (묶음당 하나)
      const pending = await tx.directMessage.count({
        where: {
          threadId: t.id,
          senderId: me,
          deletedAt: null,
          ...(otherReadAt && { createdAt: { gt: otherReadAt } }),
        },
      });
      const m = await tx.directMessage.create({
        data: { publicId: newPublicId(), threadId: t.id, senderId: me, body: cleaned.body },
      });
      // 내가 보냈다는 건 이 묶음을 보고 있다는 뜻이라 내 읽음 시각도 올린다
      await tx.directThread.update({
        where: { id: t.id },
        data: {
          lastAt: m.createdAt,
          ...(isA ? { aReadAt: m.createdAt } : { bReadAt: m.createdAt }),
          ...(clearRequest && { requestTo: null, requestDeclinedAt: null }),
        },
      });
      if (pending === 0) {
        await this.notifications.notifyAccount(tx, other, 'dm.received', {
          threadId: t.publicId,
          from: displayName(me_),
          preview: previewOf(cleaned.body),
          // 모르는 사람이 보낸 요청이면 벨 문구를 '쪽지 요청'으로 (화면 logSay)
          ...(limitRequest && { request: true }),
        });
      }
      return m;
    });
    this.prisma.afterCommit(async () => {
      await this.realtime.publish([
        {
          to: [peer.publicId],
          event: 'dm',
          data: { threadId: t.publicId, unreadThreads: await this.unreadThreads(other) },
        },
      ]);
    });
    return {
      id: msg.publicId,
      mine: true,
      text: msg.body,
      state: 'ok',
      at: msg.createdAt.toISOString(),
    };
  }

  /** POST /me/messages/threads/:id/accept  받은 쪽지 요청 수락 → 보통 묶음 */
  async accept(me: bigint, threadId: string) {
    const { t } = await this.myThread(me, threadId);
    if (t.requestTo !== me) return { request: requestStateOf(me, t) };
    await this.prisma.directThread.update({
      where: { id: t.id },
      data: { requestTo: null, requestDeclinedAt: null },
    });
    return { request: null };
  }

  /** POST /me/messages/threads/:id/decline  받은 쪽지 요청 거절 → 내 목록에서 사라지고 상대는 더 보낼 수 없다 */
  async decline(me: bigint, threadId: string) {
    const { t } = await this.myThread(me, threadId);
    if (t.requestTo !== me)
      throw new AppException('INVALID_STATUS_TRANSITION', '받은 쪽지 요청만 거절할 수 있어요.');
    if (!t.requestDeclinedAt)
      await this.prisma.directThread.update({
        where: { id: t.id },
        data: { requestDeclinedAt: new Date() },
      });
    return { declined: true };
  }

  /** DELETE /me/messages/:messageId  내가 보낸 쪽지 지우기 (본문을 비우고 '삭제된 쪽지예요'로 남긴다) */
  async remove(me: bigint, messageId: string) {
    const m = await this.prisma.directMessage.findUnique({ where: { publicId: messageId } });
    if (!m || m.senderId !== me) throw new AppException('NOT_FOUND', '쪽지를 찾을 수 없어요.');
    if (!m.deletedAt)
      await this.prisma.directMessage.update({
        where: { id: m.id },
        data: { deletedAt: new Date(), body: '' },
      });
    const t = await this.prisma.directThread.findUniqueOrThrow({ where: { id: m.threadId } });
    const other = t.userAId === me ? t.userBId : t.userAId;
    const peer = await this.prisma.user.findUnique({
      where: { id: other },
      select: { publicId: true },
    });
    if (peer)
      await this.realtime.publish([
        { to: [peer.publicId], event: 'dm', data: { threadId: t.publicId } },
      ]);
    return { deleted: true };
  }

  // ---------- 차단 ----------

  /** GET /me/messages/blocks  내가 막은 사람들 */
  async blocks(me: bigint): Promise<DmPerson[]> {
    const ids = [...(await this.blockedSet(me))];
    if (ids.length === 0) return [];
    const users = await this.prisma.user.findMany({
      where: { id: { in: ids } },
      select: PERSON_SELECT,
    });
    return users.map((u) => this.person(u));
  }

  /** POST /me/messages/blocks { userId }  막기 (이미 막았으면 그대로) */
  async block(me: bigint, userId: string) {
    const u = await this.prisma.user.findUnique({
      where: { publicId: userId },
      select: { id: true },
    });
    if (!u || u.id === me) throw new AppException('USER_NOT_FOUND', '사용자를 찾을 수 없어요.');
    await this.prisma.userBlock.upsert({
      where: { blockerId_blockedId: { blockerId: me, blockedId: u.id } },
      create: { blockerId: me, blockedId: u.id },
      update: {},
    });
    await this.dropFriendship(me, u.id);
    return { blocked: true };
  }

  /** DELETE /me/messages/blocks/:userId  막기 풀기 */
  async unblock(me: bigint, userId: string) {
    const u = await this.prisma.user.findUnique({
      where: { publicId: userId },
      select: { id: true },
    });
    if (u) await this.prisma.userBlock.deleteMany({ where: { blockerId: me, blockedId: u.id } });
    return { blocked: false };
  }

  /**
   * 막으면 친구 사이(요청 포함)도 끊는다: 친구로 남아 있으면 막은 사람의 접속 상태가 계속 보이고 친구 목록에도 남았다.
   * 양쪽 친구 목록이 바뀌었다고 알린다 (막힌 사람에게는 친구에서 빠진 것만 보인다 — 막혔다는 사실은 알리지 않는다)
   */
  private async dropFriendship(me: bigint, other: bigint) {
    const pair = pairOf(me, other);
    const gone = await this.prisma.friendship.deleteMany({ where: pair });
    if (gone.count === 0) return;
    const people = await this.prisma.user.findMany({
      where: { id: { in: [me, other] } },
      select: { publicId: true },
    });
    await this.realtime.publish([{ to: people.map((p) => p.publicId), event: 'friend', data: {} }]);
  }

  // ---------- 신고 ----------

  /**
   * POST /me/messages/:messageId/report { reason, memo?, block? }  받은 쪽지 신고.
   * 내가 받은(상대가 보낸) 쪽지만. 같은 쪽지를 다시 신고하면 그대로 둔다. block이면 보낸 사람도 막는다
   */
  async report(
    me: bigint,
    messageId: string,
    input: { reason: MessageReportReason; memo?: string; block?: boolean },
  ) {
    const m = await this.prisma.directMessage.findUnique({ where: { publicId: messageId } });
    if (!m || m.senderId === me) throw new AppException('NOT_FOUND', '쪽지를 찾을 수 없어요.');
    const t = await this.prisma.directThread.findUniqueOrThrow({ where: { id: m.threadId } });
    if (t.userAId !== me && t.userBId !== me)
      throw new AppException('NOT_FOUND', '쪽지를 찾을 수 없어요.');
    const memo = input.memo?.trim().slice(0, REPORT_MEMO_MAX) || null;
    await this.prisma.messageReport.upsert({
      where: { messageId_reporterId: { messageId: m.id, reporterId: me } },
      create: {
        publicId: newPublicId(),
        messageId: m.id,
        threadId: t.id,
        reporterId: me,
        targetId: m.senderId,
        reason: input.reason,
        memo,
        // 보낸 사람이 나중에 지워도 처리 근거가 남게 본문을 복사해 둔다
        snapshot: m.body || '(신고 전에 지워진 쪽지)',
      },
      update: {},
    });
    if (input.block) {
      await this.prisma.userBlock.upsert({
        where: { blockerId_blockedId: { blockerId: me, blockedId: m.senderId } },
        create: { blockerId: me, blockedId: m.senderId },
        update: {},
      });
      await this.dropFriendship(me, m.senderId);
    }
    return { reported: true, blocked: !!input.block };
  }

  // ---------- 운영자 (admin-reports.controller.ts) ----------

  /** 신고 목록 (상태별, 최신부터) */
  async adminReports(status: MessageReportStatus | undefined, page: number, size: number) {
    const where = status ? { status } : {};
    const [total, rows] = await Promise.all([
      this.prisma.messageReport.count({ where }),
      this.prisma.messageReport.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * size,
        take: size,
      }),
    ]);
    const ids = [...new Set(rows.flatMap((r) => [r.reporterId, r.targetId]))];
    const users = await this.prisma.user.findMany({
      where: { id: { in: ids } },
      select: {
        id: true,
        publicId: true,
        uid: true,
        name: true,
        nickname: true,
        email: true,
        status: true,
      },
    });
    const byId = new Map(users.map((u) => [u.id, u]));
    const who = (id: bigint) => {
      const u = byId.get(id);
      return u
        ? { userId: u.publicId, uid: u.uid, name: displayName(u), email: u.email, status: u.status }
        : null;
    };
    return {
      data: rows.map((r) => ({
        id: r.publicId,
        status: r.status,
        reason: r.reason,
        memo: r.memo,
        snapshot: r.snapshot,
        note: r.note,
        reporter: who(r.reporterId),
        target: who(r.targetId),
        createdAt: r.createdAt.toISOString(),
        handledAt: r.handledAt?.toISOString() ?? null,
      })),
      meta: { page, size, total },
    };
  }

  /**
   * 신고 하나와 그 쪽지 앞뒤 5개 (운영자가 볼 수 있는 쪽지는 이것뿐이다).
   * 앞뒤 쪽지는 지금 상태(지움·숨김)를 따른다. 신고된 쪽지는 사본(snapshot)으로 보인다
   */
  async reportContext(reportId: string) {
    const r = await this.prisma.messageReport.findUnique({ where: { publicId: reportId } });
    if (!r) throw new AppException('NOT_FOUND', '신고를 찾을 수 없어요.');
    const [before, after] = await Promise.all([
      this.prisma.directMessage.findMany({
        where: { threadId: r.threadId, id: { lt: r.messageId } },
        orderBy: { id: 'desc' },
        take: 5,
      }),
      this.prisma.directMessage.findMany({
        where: { threadId: r.threadId, id: { gt: r.messageId } },
        orderBy: { id: 'asc' },
        take: 5,
      }),
    ]);
    const target = await this.prisma.directMessage.findUnique({ where: { id: r.messageId } });
    const row = (m: {
      publicId: string;
      senderId: bigint;
      body: string;
      createdAt: Date;
      deletedAt: Date | null;
      hiddenAt: Date | null;
    }) => ({
      id: m.publicId,
      from: m.senderId === r.targetId ? 'target' : 'reporter',
      text: m.deletedAt ? null : m.body,
      hidden: !!m.hiddenAt,
      at: m.createdAt.toISOString(),
    });
    return {
      messages: [
        ...before.reverse().map(row),
        {
          id: target?.publicId ?? '',
          from: 'target',
          text: r.snapshot,
          hidden: !!target?.hiddenAt,
          at: (target?.createdAt ?? r.createdAt).toISOString(),
          reported: true,
        },
        ...after.map(row),
      ],
    };
  }

  /** 신고 처리 상태 바꾸기 (처리됨·기각) + 메모. 반환: 바꾸기 전 값 (감사 기록용) */
  async setReportStatus(
    reportId: string,
    status: MessageReportStatus,
    note: string | null,
    adminId: bigint,
  ) {
    const r = await this.prisma.messageReport.findUnique({ where: { publicId: reportId } });
    if (!r) throw new AppException('NOT_FOUND', '신고를 찾을 수 없어요.');
    await this.prisma.messageReport.update({
      where: { id: r.id },
      data: { status, note, handledBy: adminId, handledAt: status === 'NEW' ? null : new Date() },
    });
    return { before: { status: r.status, note: r.note }, after: { status, note } };
  }

  /** 신고된 쪽지를 숨긴다 (양쪽 화면에서 '운영팀이 숨긴 쪽지예요') */
  async hideReported(reportId: string) {
    const r = await this.prisma.messageReport.findUnique({ where: { publicId: reportId } });
    if (!r) throw new AppException('NOT_FOUND', '신고를 찾을 수 없어요.');
    await this.prisma.directMessage.updateMany({
      where: { id: r.messageId, hiddenAt: null },
      data: { hiddenAt: new Date() },
    });
    return { hidden: true, targetUserId: r.targetId };
  }
}
