// 관리자 로그인: 아이디·비밀번호 → (2단계 인증 코드) → 세션 쿠키. 첫 관리자 만들기, 2단계 인증 등록, 내 비밀번호 바꾸기.
//
// [흐름]
//   1) POST /api/auth/login { username, password }  (이메일은 연락용 선택 칸이라 로그인에 쓰지 않는다)
//        2단계 인증을 켠 계정 → { needTotp: true, challenge } (아직 세션 없음. challenge는 5분·5번까지)
//        아직 켜지 않은 계정(첫 로그인, OWNER가 2단계 인증을 초기화함) → 바로 세션. 다만 가드가 '등록' 화면 말고는 막는다
//   2) POST /api/auth/totp { challenge, code } → 세션
//   세션 = 무작위 32바이트 토큰을 쿠키 scn_admin에 넣고, DB에는 그 SHA-256만 둔다 (DB가 새도 쿠키를 만들 수 없게)
//
// [틀린 시도 막기: 세 겹]
//   - 아이디별·접속 주소별 서버 메모리 제한 (AttemptLimiter, 15분): 없는 아이디도 똑같이 세어 계정이 있는지 드러나지 않게
//   - 계정 잠금 (DB failed_count·locked_until): 비밀번호·코드를 합쳐 10번 틀리면 15분. 서버를 다시 켜도 유지된다
//   - challenge 하나로는 코드를 5번까지만 (그 뒤에는 비밀번호부터 다시)
//   틀린 시도·잠김·성공은 감사 기록에 남긴다. 판단 전에 서버 쪽 오류(DB 끊김 등)로 끝난 시도는 세지 않는다(release).
//
// [첫 관리자 만들기]  관리자 계정이 하나도 없을 때만. .env ADMIN_TOKEN을 아는 사람(= 서버 주인)이 OWNER를 만든다.
//   관리자가 한 명이라도 생기면 이 길은 닫히고 ADMIN_TOKEN으로는 아무것도 할 수 없다 (예전 x-admin-token 로그인은 없앴다).
//   두 요청이 동시에 와도 OWNER가 둘 생기지 않게 SERIALIZABLE 트랜잭션에서 "0명인지 확인 → 만들기"를 한다.
import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AdminRole, AdminUser, Prisma } from '../generated/prisma/client';
import { AttemptLimiter } from '../core/common/utils/attempt-limiter';
import { newPublicId, randomToken, sha256 } from '../core/common/utils/crypto';
import { hashPassword, verifyPassword } from '../core/common/utils/password';
import { isRetryableTxError } from '../core/common/utils/retryable-tx';
import { Env } from '../core/config/env.validation';
import { AppException } from '../core/errors';
import { PrismaService } from '../core/infra/prisma/prisma.service';
import { tokenMatches } from './admin-access';
import { AdminAuditService, AuditWho } from './admin-audit.service';
import { sessionAlive, SESSION_ABSOLUTE_MS, SESSION_TOUCH_MS } from './admin-policy';
import {
  base32Encode,
  newTotpSecret,
  openSecret,
  otpauthUri,
  sealSecret,
  verifyTotp,
} from './totp';

const WINDOW_MS = 15 * 60 * 1000;
export const LOCK_AFTER = 10;
const LOCK_MS = 15 * 60 * 1000;
const CHALLENGE_TTL_MS = 5 * 60 * 1000;
const CHALLENGE_TRIES = 5;

/** 가드가 요청에 붙이는 "지금 로그인한 관리자" */
export interface AdminActor {
  id: bigint;
  publicId: string;
  username: string;
  email: string | null; // 연락용 (선택)
  name: string;
  role: AdminRole;
  totpEnabled: boolean;
  mustChangePassword: boolean;
  sessionId: string;
  ip: string | null;
}

export interface ClientInfo {
  ip: string | null;
  userAgent?: string;
}

/** 화면이 받는 내 정보 (GET /api/auth/me) */
export const meView = (
  a: Pick<
    AdminActor,
    'publicId' | 'username' | 'email' | 'name' | 'role' | 'totpEnabled' | 'mustChangePassword'
  >,
) => ({
  id: a.publicId,
  username: a.username,
  email: a.email,
  name: a.name,
  role: a.role,
  totpEnabled: a.totpEnabled,
  mustChangePassword: a.mustChangePassword,
});
export type MeView = ReturnType<typeof meView>;

const actorOf = (a: AdminUser, sessionId: string, ip: string | null): AdminActor => ({
  id: a.id,
  publicId: a.publicId,
  username: a.username,
  email: a.email,
  name: a.name,
  role: a.role,
  totpEnabled: !!a.totpEnabledAt,
  mustChangePassword: a.mustChangePassword,
  sessionId,
  ip,
});

/** 관리자 아이디는 NFKC·앞뒤 공백 제거·소문자로 맞춰 저장·비교한다 (대소문자만 다른 두 계정이 생기지 않게, admin-auth.schema.ts와 같은 규칙) */
export const adminUsername = (raw: string) => raw.normalize('NFKC').trim().toLowerCase();

/** 감사 기록에 남길 때 아이디를 가린다 (앞 2자만): 없는 계정으로 시도한 글자가 기록 보는 사람에게 그대로 보이지 않게 */
export const maskUsername = (u: string) =>
  u.length <= 2 ? '*'.repeat(Math.max(1, u.length)) : u.slice(0, 2) + '*'.repeat(u.length - 2);

export interface IssuedSession {
  token: string;
  expiresAt: Date;
  admin: MeView;
}

@Injectable()
export class AdminAuthService {
  private readonly byUsername = new AttemptLimiter(WINDOW_MS, LOCK_AFTER);
  private readonly byIp = new AttemptLimiter(WINDOW_MS, 30);
  // 비밀번호까지 맞은 로그인 (코드 확인 대기). 키 = challenge의 SHA-256. 관리자 서버는 한 대라 메모리로 충분하다
  // (서버를 다시 켜면 사라진다 = 비밀번호부터 다시 하면 된다)
  private readonly challenges = new Map<
    string,
    { adminId: bigint; expiresAt: number; tries: number }
  >();

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService<Env, true>,
    private readonly audit: AdminAuditService,
  ) {}

  private secretKey(): string {
    const key = this.config.get('ADMIN_SECRET_KEY', { infer: true });
    // main.ts가 이 값 없이는 서버를 띄우지 않는다. 테스트 등에서 빠뜨렸을 때 원인을 바로 알게
    if (!key) throw new Error('ADMIN_SECRET_KEY가 비어 있어요 (.env.example 참고)');
    return key;
  }

  // ---------- 세션 ----------

  /** 쿠키의 토큰 → 로그인한 관리자. 끝났거나(12시간·1시간) 끊겼거나 막힌 계정이면 null */
  async resolve(token: unknown, ip: string | null, now = Date.now()): Promise<AdminActor | null> {
    if (typeof token !== 'string' || !token || token.length > 100) return null;
    const id = sha256(token);
    const s = await this.prisma.adminSession.findUnique({
      where: { id },
      include: { admin: true },
    });
    if (!s || !sessionAlive(s, now) || s.admin.disabledAt) return null;
    if (now - s.lastSeenAt.getTime() >= SESSION_TOUCH_MS) {
      await this.prisma.adminSession.update({ where: { id }, data: { lastSeenAt: new Date(now) } });
    }
    return actorOf(s.admin, id, ip);
  }

  private async issue(
    tx: Prisma.TransactionClient,
    admin: AdminUser,
    client: ClientInfo,
  ): Promise<IssuedSession> {
    const token = randomToken(32);
    const now = Date.now();
    const expiresAt = new Date(now + SESSION_ABSOLUTE_MS);
    await tx.adminSession.create({
      data: {
        id: sha256(token),
        adminId: admin.id,
        lastSeenAt: new Date(now),
        expiresAt,
        ip: client.ip?.slice(0, 45) ?? null,
        userAgent: client.userAgent?.slice(0, 255) ?? null,
      },
    });
    return { token, expiresAt, admin: meView(actorOf(admin, '', null)) };
  }

  async logout(actor: AdminActor): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      await tx.adminSession.update({
        where: { id: actor.sessionId },
        data: { revokedAt: new Date() },
      });
      await this.audit.write(tx, actor, { action: 'auth.logout' });
    });
  }

  // ---------- 틀린 시도 제한 ----------

  /** 막혔으면 429, 아니면 이 시도를 미리 세어 둔다 (AttemptLimiter.tryAcquire 주석: 동시 요청도 세려고) */
  private acquire(username: string, ip: string | null): void {
    const ipKey = ip ?? '-';
    const wait = Math.max(this.byUsername.retryAfterMs(username), this.byIp.retryAfterMs(ipKey));
    if (wait > 0) throw tooMany(wait, '로그인을 너무 많이 시도했어요.');
    this.byUsername.tryAcquire(username);
    this.byIp.tryAcquire(ipKey);
  }

  /** 세지 않을 시도 (판단 전 서버 오류, 맞은 비밀번호) */
  private release(username: string, ip: string | null): void {
    this.byUsername.release(username);
    this.byIp.release(ip ?? '-');
  }

  /** 잠긴 계정에 들어온 시도도 '잠김'으로 감사 기록에 남기고 막는다 (누가 잠긴 계정을 계속 두드리는지 보이게) */
  private async assertNotLockedRecorded(
    admin: AdminUser | null,
    username: string,
    step: 'password' | 'totp',
    client: ClientInfo,
  ): Promise<void> {
    const until = admin?.lockedUntil?.getTime() ?? 0;
    if (!admin || until <= Date.now()) return;
    await this.audit.record(
      { id: admin.id, username: admin.username, ip: client.ip },
      {
        action: 'auth.login.fail',
        target: { type: 'admin', id: admin.publicId },
        summary: { username: maskUsername(username), step, reason: 'locked' },
      },
    );
    this.assertNotLocked(admin);
  }

  private assertNotLocked(admin: AdminUser | null, now = Date.now()): void {
    const until = admin?.lockedUntil?.getTime() ?? 0;
    if (until > now)
      throw tooMany(until - now, '비밀번호나 인증 코드를 너무 많이 틀려 계정을 잠갔어요.');
  }

  /** 틀린 비밀번호·코드: 계정의 실패 수를 올리고 10번이면 15분 잠근다. 감사 기록에 남긴다 */
  private async fail(
    admin: AdminUser | null,
    username: string,
    step: 'password' | 'totp',
    client: ClientInfo,
  ): Promise<void> {
    const who: AuditWho = admin
      ? { id: admin.id, username: admin.username, ip: client.ip }
      : { id: null, username: maskUsername(username), ip: client.ip };
    await this.prisma.$transaction(async (tx) => {
      await this.audit.write(tx, who, {
        action: 'auth.login.fail',
        // 없는 계정이면 시도한 아이디를 가려 대상으로 둔다: 감사 기록을 보는 사람에게 시도한 글자가 그대로 보이지 않게
        target: { type: 'admin', id: admin?.publicId ?? maskUsername(username) },
        summary: {
          username: maskUsername(username),
          step,
          // 화면(Audit.tsx)이 문장으로 바꾼다: 없는 계정·비활성·비밀번호 틀림·인증 코드 틀림
          reason: !admin
            ? 'no_account'
            : admin.disabledAt
              ? 'disabled'
              : step === 'totp'
                ? 'wrong_totp'
                : 'wrong_password',
        },
      });
      if (!admin || admin.disabledAt) return;
      const after = await tx.adminUser.update({
        where: { id: admin.id },
        data: { failedCount: { increment: 1 } },
      });
      if (after.failedCount >= LOCK_AFTER) {
        const lockedUntil = new Date(Date.now() + LOCK_MS);
        await tx.adminUser.update({
          where: { id: admin.id },
          data: { failedCount: 0, lockedUntil },
        });
        await this.audit.write(tx, who, {
          action: 'auth.lock',
          target: { type: 'admin', id: admin.publicId },
          summary: { lockedUntil: lockedUntil.toISOString() },
        });
      }
    });
  }

  /** 로그인 성공: 기록 지우기 + 세션 + 감사 기록 */
  private async succeed(
    admin: AdminUser,
    client: ClientInfo,
    method: 'password' | 'totp' | 'bootstrap',
    step?: number,
  ) {
    this.byUsername.reset(admin.username);
    this.byIp.release(client.ip ?? '-');
    return this.prisma.$transaction(async (tx) => {
      const fresh = await tx.adminUser.update({
        where: { id: admin.id },
        data: {
          lastLoginAt: new Date(),
          lastLoginIp: client.ip?.slice(0, 45) ?? null,
          failedCount: 0,
          lockedUntil: null,
          ...(step !== undefined && { totpLastStep: step }),
        },
      });
      const issued = await this.issue(tx, fresh, client);
      await this.audit.write(
        tx,
        { id: admin.id, username: admin.username, ip: client.ip },
        {
          action: 'auth.login',
          target: { type: 'admin', id: admin.publicId },
          summary: { method, totpEnabled: !!fresh.totpEnabledAt },
        },
      );
      return issued;
    });
  }

  // ---------- 로그인 ----------

  async login(
    rawUsername: string,
    password: string,
    client: ClientInfo,
  ): Promise<{ needTotp: true; challenge: string } | { needTotp: false; session: IssuedSession }> {
    const username = adminUsername(rawUsername);
    this.acquire(username, client.ip);
    try {
      const admin = await this.prisma.adminUser.findUnique({ where: { username } });
      await this.assertNotLockedRecorded(admin, username, 'password', client);
      // 없는 계정도 가짜 해시로 같은 시간을 들인다 (verifyPassword 주석: 응답 시간으로 계정이 있는지 드러나지 않게)
      const ok = await verifyPassword(admin?.passwordHash, password);
      if (!ok || !admin || admin.disabledAt) {
        await this.fail(admin, username, 'password', client);
        throw new AppException('INVALID_CREDENTIALS', '아이디 또는 비밀번호가 맞지 않아요.');
      }
      if (admin.totpEnabledAt && admin.totpSecret) {
        this.release(username, client.ip); // 비밀번호는 맞았다. 코드 단계의 시도는 따로 센다
        const challenge = randomToken(32);
        this.pruneChallenges();
        this.challenges.set(sha256(challenge), {
          adminId: admin.id,
          expiresAt: Date.now() + CHALLENGE_TTL_MS,
          tries: 0,
        });
        return { needTotp: true, challenge };
      }
      return { needTotp: false, session: await this.succeed(admin, client, 'password') };
    } catch (e) {
      if (!(e instanceof AppException)) this.release(username, client.ip);
      throw e;
    }
  }

  async loginTotp(challenge: string, code: string, client: ClientInfo): Promise<IssuedSession> {
    const key = sha256(challenge);
    const c = this.challenges.get(key);
    const expired = () =>
      new AppException(
        'UNAUTHORIZED',
        '로그인 단계가 끝났어요. 아이디와 비밀번호부터 다시 해 주세요.',
      );
    if (!c || c.expiresAt <= Date.now()) {
      this.challenges.delete(key);
      throw expired();
    }
    const admin = await this.prisma.adminUser.findUnique({ where: { id: c.adminId } });
    if (!admin || admin.disabledAt || !admin.totpEnabledAt || !admin.totpSecret) {
      this.challenges.delete(key);
      throw expired();
    }
    this.acquire(admin.username, client.ip);
    try {
      await this.assertNotLockedRecorded(admin, admin.username, 'totp', client);
      const step = verifyTotp(
        openSecret(admin.totpSecret, this.secretKey()),
        code,
        Date.now(),
        admin.totpLastStep,
      );
      // 같은 코드가 동시에 두 번 와도 한 번만 통과하게: 칸 번호를 "지금 값보다 클 때만" 바꾼 행이 있어야 성공
      const claimed =
        step !== null &&
        (
          await this.prisma.adminUser.updateMany({
            where: { id: admin.id, OR: [{ totpLastStep: null }, { totpLastStep: { lt: step } }] },
            data: { totpLastStep: step },
          })
        ).count === 1;
      if (!claimed) {
        if (++c.tries >= CHALLENGE_TRIES) this.challenges.delete(key);
        await this.fail(admin, admin.username, 'totp', client);
        throw new AppException(
          'INVALID_CREDENTIALS',
          '인증 코드가 맞지 않아요. 휴대폰 인증 앱의 지금 코드를 넣어 주세요.',
        );
      }
      this.challenges.delete(key);
      return await this.succeed(admin, client, 'totp');
    } catch (e) {
      if (!(e instanceof AppException)) this.release(admin.username, client.ip);
      throw e;
    }
  }

  private pruneChallenges(): void {
    if (this.challenges.size < 1000) return;
    const now = Date.now();
    for (const [k, v] of this.challenges) if (v.expiresAt <= now) this.challenges.delete(k);
  }

  // ---------- 첫 관리자 만들기 ----------

  async bootstrapState(): Promise<{ needed: boolean; tokenConfigured: boolean }> {
    return {
      needed: (await this.prisma.adminUser.count()) === 0,
      tokenConfigured: !!this.config.get('ADMIN_TOKEN', { infer: true }),
    };
  }

  async bootstrap(
    dto: { token: string; username: string; email?: string | null; name: string; password: string },
    client: ClientInfo,
  ): Promise<IssuedSession> {
    const closed = () =>
      new AppException('FORBIDDEN', '이미 관리자 계정이 있어요. 로그인해 주세요.');
    if ((await this.prisma.adminUser.count()) > 0) throw closed();
    const ipKey = client.ip ?? '-';
    const wait = this.byIp.tryAcquire(ipKey);
    if (wait > 0) throw tooMany(wait, '너무 많이 시도했어요.');
    if (!tokenMatches(dto.token, this.config.get('ADMIN_TOKEN', { infer: true }))) {
      await this.audit.record(
        { id: null, username: maskUsername(dto.username), ip: client.ip },
        { action: 'auth.bootstrap.fail', summary: { username: maskUsername(dto.username) } },
      );
      throw new AppException(
        'INVALID_CREDENTIALS',
        'ADMIN_TOKEN이 맞지 않아요. 서버 .env의 값을 그대로 넣어 주세요.',
      );
    }
    const passwordHash = await hashPassword(dto.password);
    let owner: AdminUser;
    try {
      owner = await this.prisma.$transaction(
        async (tx) => {
          if ((await tx.adminUser.count()) > 0) throw closed();
          const made = await tx.adminUser.create({
            data: {
              publicId: newPublicId(),
              username: dto.username,
              email: dto.email ?? null,
              name: dto.name,
              role: 'OWNER',
              passwordHash,
            },
          });
          await this.audit.write(
            tx,
            { id: made.id, username: made.username, ip: client.ip },
            {
              action: 'admin.bootstrap',
              target: { type: 'admin', id: made.publicId },
              summary: {
                username: made.username,
                email: made.email,
                name: made.name,
                role: made.role,
              },
            },
          );
          return made;
        },
        { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
      );
    } catch (e) {
      // 동시에 들어온 다른 요청이 먼저 만들었다 (교착으로 이 트랜잭션이 취소됨)
      if (isRetryableTxError(e)) throw closed();
      throw e;
    }
    return this.succeed(owner, client, 'bootstrap');
  }

  // ---------- 2단계 인증 등록 ----------

  /**
   * 등록할 비밀값과 인증 앱 주소. 이미 만들어 둔(아직 확인 전) 비밀값이 있으면 그것을 다시 준다:
   * 화면을 새로고침할 때마다 바뀌면, 앱에 먼저 넣은 비밀값과 서버 값이 어긋난다.
   */
  async totpSetup(actor: AdminActor): Promise<{ secret: string; uri: string }> {
    const admin = await this.prisma.adminUser.findUniqueOrThrow({ where: { id: actor.id } });
    if (admin.totpEnabledAt)
      throw new AppException('INVALID_STATUS_TRANSITION', '이미 2단계 인증을 켰어요.');
    let secret: Buffer;
    if (admin.totpSecret) {
      secret = openSecret(admin.totpSecret, this.secretKey());
    } else {
      secret = newTotpSecret();
      await this.prisma.adminUser.update({
        where: { id: admin.id },
        data: { totpSecret: sealSecret(secret, this.secretKey()) },
      });
    }
    return { secret: base32Encode(secret), uri: otpauthUri(secret, admin.username) };
  }

  async totpEnable(actor: AdminActor, code: string): Promise<MeView> {
    const admin = await this.prisma.adminUser.findUniqueOrThrow({ where: { id: actor.id } });
    if (admin.totpEnabledAt)
      throw new AppException('INVALID_STATUS_TRANSITION', '이미 2단계 인증을 켰어요.');
    if (!admin.totpSecret) {
      throw new AppException(
        'INVALID_STATUS_TRANSITION',
        '등록 화면을 다시 열어 QR 코드부터 받아 주세요.',
      );
    }
    this.acquire(admin.username, actor.ip);
    const step = verifyTotp(openSecret(admin.totpSecret, this.secretKey()), code, Date.now());
    if (step === null) {
      throw new AppException(
        'INVALID_CODE',
        '인증 코드가 맞지 않아요. 휴대폰 시계가 자동으로 맞춰져 있는지도 확인해 주세요.',
      );
    }
    this.release(admin.username, actor.ip);
    const done = await this.prisma.$transaction(async (tx) => {
      const a = await tx.adminUser.update({
        where: { id: admin.id },
        data: { totpEnabledAt: new Date(), totpLastStep: step },
      });
      await this.audit.write(tx, actor, {
        action: 'auth.totp.enable',
        target: { type: 'admin', id: a.publicId },
      });
      return a;
    });
    return meView(actorOf(done, actor.sessionId, actor.ip));
  }

  // ---------- 내 비밀번호 바꾸기 ----------

  /** 지금 비밀번호 확인 → 새 비밀번호. 이 세션 말고 다른 기기의 세션은 모두 끊는다 (비밀번호가 샜을 때 바로 쫓아내려고) */
  async changePassword(actor: AdminActor, current: string, next: string): Promise<MeView> {
    const admin = await this.prisma.adminUser.findUniqueOrThrow({ where: { id: actor.id } });
    this.acquire(admin.username, actor.ip);
    if (!(await verifyPassword(admin.passwordHash, current))) {
      throw new AppException('INVALID_PASSWORD', '지금 비밀번호가 맞지 않아요.');
    }
    this.release(admin.username, actor.ip);
    if (current === next)
      throw new AppException('VALIDATION_FAILED', '지금과 다른 비밀번호를 써 주세요.');
    const passwordHash = await hashPassword(next);
    const done = await this.prisma.$transaction(async (tx) => {
      const a = await tx.adminUser.update({
        where: { id: admin.id },
        data: { passwordHash, mustChangePassword: false },
      });
      const { count } = await tx.adminSession.updateMany({
        where: { adminId: admin.id, revokedAt: null, NOT: { id: actor.sessionId } },
        data: { revokedAt: new Date() },
      });
      await this.audit.write(tx, actor, {
        action: 'auth.password.change',
        target: { type: 'admin', id: a.publicId },
        summary: { revokedSessions: count },
      });
      return a;
    });
    return meView(actorOf(done, actor.sessionId, actor.ip));
  }

  /**
   * PATCH /api/auth/me: 내 아이디·연락용 이메일 바꾸기. 둘 다 선택 (email null = 지우기).
   * 겹치면 409: 아이디는 로그인 열쇠라 두 계정이 같으면 안 되고, 이메일도 넣었다면 서로 달라야 한다 (DB UNIQUE가 마지막 방어)
   */
  async updateProfile(
    actor: AdminActor,
    dto: { username?: string; email?: string | null },
  ): Promise<MeView> {
    const data: { username?: string; email?: string | null } = {};
    if (dto.username !== undefined && dto.username !== actor.username) data.username = dto.username;
    if (dto.email !== undefined && dto.email !== actor.email) data.email = dto.email;
    if (Object.keys(data).length === 0) return meView(actor);
    try {
      const done = await this.prisma.$transaction(async (tx) => {
        const a = await tx.adminUser.update({ where: { id: actor.id }, data });
        await this.audit.write(tx, actor, {
          action: 'admin.profile.update',
          target: { type: 'admin', id: a.publicId },
          summary: {
            changes: Object.fromEntries(
              Object.keys(data).map((k) => [
                k,
                // 다른 감사 기록과 같은 {from,to} 모양 (audit-context changesOf). before/after로 남기면 화면이 '없음 → 없음'으로 읽었다
                { from: actor[k as 'username' | 'email'], to: a[k as 'username' | 'email'] },
              ]),
            ),
          },
        });
        return a;
      });
      return meView(actorOf(done, actor.sessionId, actor.ip));
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
        throw new AppException('USERNAME_TAKEN', '이미 다른 관리자가 쓰는 아이디나 이메일이에요.');
      }
      throw e;
    }
  }
}

function tooMany(waitMs: number, lead: string): AppException {
  const minutes = Math.ceil(waitMs / 60_000);
  return new AppException('TOO_MANY_REQUESTS', `${lead} ${minutes}분 뒤에 다시 해 주세요.`, [
    { retryAfterSeconds: Math.ceil(waitMs / 1000) },
  ]);
}
