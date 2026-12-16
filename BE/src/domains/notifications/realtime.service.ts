// 실시간 신호 (SSE, Server-Sent Events). 화면이 GET /events로 연결해 두면 서버가 바로 알려 준다.
// (연결·티켓 API: notifications.controller.ts, 무엇을 누구에게 보내는지: notification.service.ts onActivity)
//
// [왜 SSE인가]
//   화면이 받기만 하면 되는 신호(새 알림·다시 읽으라는 신호)라 양방향 웹소켓이 필요 없다. SSE는 보통 HTTP 응답이라
//   새 의존성 없이 Express 응답에 바로 쓰면 되고, 브라우저 EventSource가 끊기면 알아서 다시 연결한다.
//
// [보내는 이벤트]  (모양은 API 문서 "실시간 신호")
//   ready         연결 직후 한 번. { unread }
//   notification  새 알림이 왔다. { id, type, unread }
//   activity      화면이 그 프로젝트·목록을 다시 읽으라는 신호. { action, workspaceId, projectId }
//   invitation    나에게 온 초대 수가 바뀌었을 수 있다. { action }
//   dm            쪽지 묶음이 바뀌었다 (새 쪽지·지움). { threadId, unreadThreads? } (messages/message.service.ts)
//   presence      누군가의 접속 상태·상태 글이 바뀌었다. { userId } (messages/presence.service.ts — 볼 수 있는 사람에게만)
//   friend        친구 목록이 바뀌었다 (요청·수락·끊기). { } (messages/friend.service.ts)
//   신호에는 내용을 거의 담지 않는다. 화면은 신호를 받으면 평소 API로 다시 읽고, 권한 확인은 그 API가 한다.
//
// [서버가 여러 대일 때]  Redis pub/sub
//   활동이 일어난 서버와 받는 사람이 연결된 서버가 다를 수 있다. 그래서 보낼 것을 Redis 채널 하나에 올리고(publish),
//   모든 서버가 그 채널을 듣다가(subscribe) 자기에게 연결된 사용자 것만 보낸다. 받는 사람 목록은 보내는 쪽이 이미
//   권한에 맞게 골라서 담는다 (알림을 만든 받는 사람 목록, notification.service.ts). 채널 이름 앞에 QUEUE_PREFIX를 붙인다:
//   pub/sub은 Redis DB 번호와 관계없이 서버 전체에 퍼지므로, 같은 Redis를 쓰는 개발 서버와 e2e 테스트가 섞이지 않게 한다.
//
// [Redis가 내려가 있으면]  같은 서버에 연결된 사람에게만 바로 보낸다 (publish가 실패하면 직접 deliver).
//   큐 연결과 같이 기다리지 않고 바로 실패하게 연결한다 (queues.ts queueConnection). 신호는 놓쳐도 화면이 다음에 다시
//   읽으면 되는 빠른 길이라, 메일처럼 쌓아 두었다가 다시 보내지는 않는다.
//   남는 틈: publish는 됐는데 이 서버의 구독 연결만 끊겨 있으면 이 서버에 연결된 사람은 그 신호를 놓친다 (다시 연결되면 이어서 받는다).
import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Response } from 'express';
import Redis from 'ioredis';
import { Env } from '../../core/config/env.validation';
import { queueConnection } from '../../core/infra/queue/queues';

/** 보낼 신호 하나. to = 받는 사람들의 users.public_id (서버마다 DB가 같아도 bigint 대신 공개 ID로 맞춘다) */
export interface RealtimeMessage {
  to: string[];
  event: 'notification' | 'activity' | 'invitation' | 'dm' | 'presence' | 'friend';
  data: Record<string, unknown>;
}

/**
 * 연결 유지용 주석 줄을 보내는 간격. 프록시·로드밸런서는 보통 60초 동안 아무것도 오가지 않으면 연결을 끊는다
 * (nginx proxy_read_timeout 기본 60초). 그보다 넉넉히 짧게 둔다
 */
export const KEEP_ALIVE_MS = 25_000;
// 한 연결에 못 보내고 쌓아 둘 수 있는 바이트. 신호 하나가 수백 바이트라 정상 연결은 여기까지 가지 않는다
const STALL_BYTES = 256 * 1024;

/**
 * 한 사용자의 동시 연결 수 상한. 탭마다 하나씩 열리므로 보통 몇 개다.
 * 연결은 서버 메모리와 소켓을 쥐고 있어서, 로그인한 계정 하나가 티켓을 계속 받아 연결을 끝없이 늘리지 못하게 막는다
 */
export const MAX_STREAMS_PER_USER = 10;

/** SSE 형식의 이벤트 한 덩어리 (빈 줄로 끝난다) */
export const sseFrame = (event: string, data: unknown): string =>
  `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

@Injectable()
export class RealtimeService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(RealtimeService.name);
  /** 이 서버에 연결된 응답들. 키 = users.public_id */
  private readonly streams = new Map<string, Set<Response>>();
  private readonly channel: string;
  // 세션이 끝났을 때 바로 다시 확인할 수 있게 연결마다 '내부 사용자 id + 살아 있는지 묻는 함수'를 둔다 (kick)
  private readonly checks = new Map<Response, { uid: string; isLive: () => Promise<boolean> }>();
  private pub?: Redis;
  private sub?: Redis;
  private timer?: NodeJS.Timeout;
  private redisDownLogged = false;

  constructor(private readonly config: ConfigService<Env, true>) {
    this.channel = `${config.get('QUEUE_PREFIX', { infer: true })}:realtime`;
  }

  /** Redis가 없을 때 쓰는 이 서버 안의 1회용 기록 (id → 만료 시각) */
  private readonly claimedLocal = new Map<string, number>();

  /**
   * 1회용 값(실시간 연결 티켓의 jti)을 처음 쓰는 것인지. 처음이면 true, 이미 쓴 값이면 false.
   * Redis SET NX EX로 서버가 여러 대여도 한 번만 통과한다. Redis가 끊겨 있으면 이 서버 안에서만 센다
   * (실시간 신호도 그때는 같은 서버 안에서만 전달하므로 같은 범위다)
   */
  async claimOnce(id: string, ttlSec: number): Promise<boolean> {
    const key = `${this.channel}:once:${id}`;
    try {
      if (this.pub) return (await this.pub.set(key, '1', 'EX', ttlSec, 'NX')) === 'OK';
    } catch {
      // 아래 이 서버 안 기록으로
    }
    const now = Date.now();
    for (const [k, until] of this.claimedLocal) if (until <= now) this.claimedLocal.delete(k);
    if (this.claimedLocal.has(key)) return false;
    this.claimedLocal.set(key, now + ttlSec * 1000);
    return true;
  }

  /** Redis가 없을 때 쓰는 접속 신호 열쇠 (key → 만료 시각). 서버 한 대 안에서만 맞다 (실시간 신호도 그때는 서버 안에서만 간다) */
  private readonly touchedLocal = new Map<string, number>();

  /**
   * 열쇠들을 ttlSec 동안 살아 있게 한다 (접속 신호, presence.service.ts). 앞에 채널 이름을 붙여 e2e·개발 서버와 섞이지 않게 한다.
   * 반환: 쓰기 전에 각 열쇠가 살아 있었는지 (상태가 바뀌었는지 알아내 바뀔 때만 신호를 보내려고)
   */
  async touch(keys: string[], ttlSec: number): Promise<boolean[]> {
    const full = keys.map((k) => `${this.channel}:${k}`);
    try {
      if (this.pub?.status === 'ready') {
        const m = this.pub.multi();
        for (const k of full) m.set(k, '1', 'EX', ttlSec, 'GET');
        const res = (await m.exec()) ?? [];
        return res.map(([, v]) => v === '1');
      }
    } catch {
      // 아래 이 서버 안 기록으로
    }
    const now = Date.now();
    return full.map((k) => {
      const was = (this.touchedLocal.get(k) ?? 0) > now;
      this.touchedLocal.set(k, now + ttlSec * 1000);
      return was;
    });
  }

  /** 열쇠들이 지금 살아 있는지 (touch로 쓴 것) */
  async alive(keys: string[]): Promise<boolean[]> {
    if (keys.length === 0) return [];
    const full = keys.map((k) => `${this.channel}:${k}`);
    try {
      if (this.pub?.status === 'ready') return (await this.pub.mget(full)).map((v) => v !== null);
    } catch {
      // 아래 이 서버 안 기록으로
    }
    const now = Date.now();
    return full.map((k) => (this.touchedLocal.get(k) ?? 0) > now);
  }

  /** 열쇠 지우기 (숨기기·로그아웃 등으로 바로 오프라인이 되게) */
  async forget(keys: string[]): Promise<void> {
    const full = keys.map((k) => `${this.channel}:${k}`);
    for (const k of full) this.touchedLocal.delete(k);
    try {
      if (this.pub?.status === 'ready' && full.length) await this.pub.del(full);
    } catch {
      // 열쇠는 PING_TTL_SEC 뒤 저절로 사라진다
    }
  }

  onModuleInit(): void {
    const options = queueConnection(this.config.get('REDIS_URL', { infer: true }));
    // 보내는 연결: Redis가 없으면 기다리지 않고 바로 실패해야 같은 서버 안 전달로 넘어갈 수 있다 (queueConnection 그대로)
    this.pub = new Redis(options);
    // 듣는 연결: 끊겨도 다시 연결되면 ioredis가 구독을 다시 건다(autoResubscribe 기본값). 그때까지 subscribe 명령을 붙들어 둔다
    this.sub = new Redis({ ...options, enableOfflineQueue: true, maxRetriesPerRequest: null });
    for (const conn of [this.pub, this.sub]) {
      // 'error' 처리기가 없으면 ioredis가 다시 연결할 때마다 경고를 찍는다. 끊긴 동안 한 번만 남긴다
      conn.on('error', (e: Error) => {
        if (this.redisDownLogged) return;
        this.redisDownLogged = true;
        this.logger.warn(`실시간 신호용 Redis 연결 오류 (같은 서버 안에서만 전달): ${e.message}`);
      });
      conn.on('ready', () => (this.redisDownLogged = false));
    }
    this.sub.on('message', (channel: string, raw: string) => {
      try {
        if (channel === this.kickChannel) return void this.recheckLocal(raw);
        this.deliver(JSON.parse(raw) as RealtimeMessage[]);
      } catch (e) {
        this.logger.error(`실시간 신호를 읽지 못했습니다: ${String(e)}`);
      }
    });
    this.sub.subscribe(this.channel, this.kickChannel).catch((e: unknown) => {
      this.logger.error(`실시간 신호 채널 구독 실패: ${String(e)}`);
    });
    this.timer = setInterval(() => this.keepAlive(), KEEP_ALIVE_MS);
    this.timer.unref(); // 이 타이머 때문에 프로세스가 종료되지 못하는 일이 없게
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    // 열린 응답을 닫아야 서버 종료(app.close)가 연결이 끊기기를 기다리며 멈추지 않는다
    for (const set of this.streams.values()) for (const res of set) res.end();
    this.streams.clear();
    this.pub?.disconnect();
    this.sub?.disconnect();
  }

  /**
   * 연결을 등록한다. 상한(MAX_STREAMS_PER_USER)을 넘으면 false.
   * check: 세션이 끝났다는 신호(kick)를 받았을 때 이 연결이 아직 살아 있는지 묻는 함수와 내부 사용자 id
   */
  add(
    userId: string,
    res: Response,
    check?: { uid: string; isLive: () => Promise<boolean> },
  ): boolean {
    const set = this.streams.get(userId) ?? new Set<Response>();
    if (set.size >= MAX_STREAMS_PER_USER) return false;
    set.add(res);
    this.streams.set(userId, set);
    if (check) this.checks.set(res, check);
    return true;
  }

  private get kickChannel(): string {
    return `${this.channel}:kick`;
  }

  /**
   * 이 사용자의 세션을 끊었다(로그아웃·기기 로그아웃·비밀번호 변경·정지·탈퇴): 모든 서버에서 그 사람의 열린 연결을 바로 다시 확인해
   * 끝난 세션의 연결을 닫는다. 연결은 주기 확인(notifications.controller.ts STREAM_RECHECK_MS)으로도 닫히지만,
   * 그 사이(최대 1분) 끊은 기기가 새 활동 신호를 계속 받지 않게 한다
   */
  async kick(uid: bigint): Promise<void> {
    const raw = uid.toString();
    if (this.pub?.status === 'ready') {
      try {
        await this.pub.publish(this.kickChannel, raw);
        return;
      } catch {
        // 아래에서 이 서버 안만 확인한다
      }
    }
    this.recheckLocal(raw);
  }

  private recheckLocal(uid: string): void {
    for (const [res, c] of this.checks) {
      if (c.uid !== uid) continue;
      // DB 오류면 열어 둔다 (잠깐의 장애로 모두 끊기지 않게, 주기 확인과 같은 기준)
      void c
        .isLive()
        .catch(() => true)
        .then((live) => {
          if (live) return;
          for (const [userId, set] of this.streams) if (set.has(res)) this.remove(userId, res);
          res.end();
        });
    }
  }

  /** 연결이 끊기면 부른다 (notifications.controller.ts의 res 'close') */
  remove(userId: string, res: Response): void {
    this.checks.delete(res);
    const set = this.streams.get(userId);
    if (!set) return;
    set.delete(res);
    if (set.size === 0) this.streams.delete(userId);
  }

  /** 모든 서버로 보낸다. Redis가 없으면 이 서버에 연결된 사람에게만 (파일 상단 [Redis가 내려가 있으면]) */
  async publish(messages: RealtimeMessage[]): Promise<void> {
    const live = messages.filter((m) => m.to.length > 0);
    if (live.length === 0) return;
    if (this.pub?.status === 'ready') {
      try {
        await this.pub.publish(this.channel, JSON.stringify(live));
        return; // 이 서버도 구독하고 있으므로 message 처리기에서 받아 보낸다
      } catch {
        // 아래에서 같은 서버 안에만 보낸다
      }
    }
    this.deliver(live);
  }

  /** 이 서버에 연결된 받는 사람에게 쓴다 */
  private deliver(messages: RealtimeMessage[]): void {
    for (const m of messages) {
      const frame = sseFrame(m.event, m.data);
      for (const userId of m.to) {
        for (const res of this.streams.get(userId) ?? []) this.send(userId, res, frame);
      }
    }
  }

  /** ':'로 시작하는 줄은 SSE 주석이라 브라우저가 무시한다. 연결이 살아 있게 하는 데만 쓴다 */
  private keepAlive(): void {
    for (const [userId, set] of this.streams)
      for (const res of set) this.send(userId, res, ': ping\n\n');
  }

  /**
   * 한 연결에 쓴다. 받는 쪽이 읽지 않아 못 보낸 바이트가 STALL_BYTES를 넘으면 그 연결을 끊는다 (#19).
   * res.write는 소켓이 막혀도 메모리에 계속 쌓아 두므로, 멈춘 클라이언트(잠든 노트북 등) 하나가 서버 메모리를 끝없이 늘릴 수 있었다.
   * 끊긴 화면은 다시 연결하면서 안 읽은 수를 새로 받는다 (ready 이벤트) — 놓친 신호는 그때 다시 읽어 맞춘다
   */
  private send(userId: string, res: Response, chunk: string): void {
    if (res.writableLength > STALL_BYTES) {
      this.remove(userId, res);
      res.destroy();
      return;
    }
    res.write(chunk);
  }
}
