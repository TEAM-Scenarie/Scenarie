// 우리 서비스의 로그인 토큰을 발급·회전·폐기하는 서비스.
//
// [토큰 두 종류]
//   Access Token  : JWT, 15분. 모든 API 요청의 Authorization 헤더에 넣는다.
//                   DB에 저장하지 않고 서명만으로 검증한다 (빠름). 대신 발급 후엔 취소할 수 없어서 수명을 짧게 둔다.
//   Refresh Token : 랜덤 문자열, 14일. HttpOnly 쿠키로만 주고받고, Access가 만료되면 새로 받는 데 쓴다.
//                   DB(refresh_tokens)에 해시로 저장하므로 언제든 폐기(로그아웃)할 수 있다.
//
// [Refresh Token 회전(rotation)과 재사용 감지]
//   refresh를 한 번 쓰면 그 토큰은 폐기하고 새 토큰을 준다. 그래서 정상 사용자는 항상 "최신 토큰 1개"만 갖는다.
//   만약 이미 폐기된 토큰이 다시 들어오면 → 누군가 토큰을 훔쳐서 쓴 것으로 보고
//   그 로그인 세션(family)에서 나온 토큰을 전부 폐기한다. 진짜 사용자도 다시 로그인해야 하지만 도둑도 막힌다.
//
//   family = 로그인 한 번에서 시작된 토큰 체인
//     로그인 → T1 ─refresh→ T2 ─refresh→ T3 ...   (T1, T2, T3는 같은 familyId)
//     다른 기기에서 로그인하면 별도 family가 생기므로, 한 기기 로그아웃이 다른 기기에 영향을 주지 않는다.
//
// [family = 로그인된 기기(세션) 하나]
//   "로그인된 기기 목록"(GET /me/sessions)은 아직 살아 있는 토큰이 있는 family 하나를 기기 하나로 보여준다.
//   familyId는 newPublicId()로 만든 ULID라 외부에 보여도 되는 공개용 식별자다. (토큰 원문·해시와 달리 이 값만으로는 아무것도 할 수 없다)
//   Access Token에도 sid(= familyId)를 담아서, 요청마다 "이 세션이 아직 살아 있는지"를 확인한다 (jwt-auth.guard.ts).
//   그래서 다른 기기를 로그아웃시키면 그 기기의 Access Token도 만료(15분)를 기다리지 않고 바로 거부된다.
//
// [회전 유예 (REFRESH_REUSE_GRACE_SECONDS, 기본 10초)]
//   같은 브라우저의 탭 여러 개가 Access Token 만료 직후 거의 동시에 /auth/refresh를 부르면,
//   쿠키는 하나라서 모든 탭이 같은 토큰(T1)을 보낸다. 첫 요청이 T1을 T2로 바꾸고 나면 나머지 요청은 "이미 쓴 T1"을 보낸 셈이 되어
//   재사용으로 판정되고 family 전체가 폐기된다 → 사용자가 이유 없이 로그아웃된다.
//   그래서 방금(유예 시간 안에) 회전된 토큰이 다시 오고 그 family가 아직 살아 있으면, 재사용으로 보지 않고 같은 family로 새 토큰을 하나 더 준다.
//   유예 시간이 지났거나 family가 이미 폐기됐으면(로그아웃·재사용 감지·비밀번호 변경 등) 지금처럼 거부·폐기한다. (rotate의 ②)
//   유예로 한 family에 살아 있는 토큰이 여러 개가 되어도, 그중 하나로 다음 정상 회전을 하면 나머지는 함께 폐기된다.
//   그래서 한 세션에서 토큰 체인이 둘 이상으로 갈라져 계속 이어지지 않는다. (rotate의 ⑤)
import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { Prisma } from '../../generated/prisma/client';
import { AccessTokenPayload } from '../../core/common/guards/jwt-auth.guard';
import { newPublicId, randomToken, sha256 } from '../../core/common/utils/crypto';
import { Env } from '../../core/config/env.validation';
import { AppException } from '../../core/errors';
import { Db, PrismaService } from '../../core/infra/prisma/prisma.service';
import { RealtimeService } from '../notifications/realtime.service';
import { User } from '../users/user.model';

/** 토큰을 발급한 기기 정보. "로그인된 기기 목록"(GET /me/sessions)과 새 기기 로그인 알림에 쓰도록 같이 저장한다 */
export interface ClientInfo {
  userAgent?: string;
  ip?: string;
}

/** 새로 발급된 refresh 토큰. token(원문)은 쿠키로 보내고, DB에는 해시만 저장되어 있다 */
export interface IssuedRefresh {
  token: string;
  expiresAt: Date; // 쿠키 만료 시각도 이 값에 맞춘다
  familyId: string; // 이 토큰이 속한 세션. 같이 발급하는 Access Token의 sid가 된다
}

/** 세션 로그아웃 대상: 특정 세션 하나, 지정한 세션 여러 개(로그아웃 POST /auth/logout), 또는 지정한 세션을 뺀 나머지 전부 */
export type SessionTarget =
  { familyId: string } | { familyIds: string[] } | { exceptFamilyId: string };

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * refresh_tokens 기록을 남겨 두는 기간: 만료된 지 90일이 지난 행부터 지운다 (pruneHistory).
 *
 * [왜 90일인가]
 *   새 기기 로그인 판단(auth.service.ts startSession)은 최근 90일 동안 만들어진 행의 User-Agent를 본다.
 *   행은 만들어진 뒤 JWT_REFRESH_EXPIRES_DAYS(14일)가 지나야 만료되므로, "만료된 지 90일"이 지난 행은
 *   만들어진 지 90일이 넘었다. 그래서 이 기준으로 지워도 새 기기 판단에 쓰는 기록은 남는다.
 *   그보다 오래된 폐기·만료 행은 다시 쓰일 일이 없다. (그 토큰이 다시 와도 ① DB에 없음 → 401로 끝난다)
 */
export const REFRESH_HISTORY_RETENTION_MS = 90 * DAY_MS;

// 기록 정리에서 한 번에 가져오는 사용자 수와, 한 번의 DELETE에 넣는 행 수 (쿼리 하나가 너무 커지지 않게)
const PRUNE_USER_BATCH = 100;
const PRUNE_DELETE_CHUNK = 1000;

// refresh_tokens.user_agent 컬럼 길이(VARCHAR 500). 저장할 때 이 길이로 자른다.
// 새 기기 판단(auth.service.ts startSession)도 저장된 값과 같은 기준으로 비교하려고 같은 길이로 자르므로, 이 상수를 함께 쓴다.
export const USER_AGENT_MAX = 500;

/**
 * 회전 유예 판정 (순수 함수, 단위 테스트 대상).
 * 폐기된 토큰이 다시 왔을 때, 폐기된 지 graceMs 이내면 true. graceMs가 0이면 항상 false (유예 끔).
 * 폐기 시각이 지금보다 뒤인 경우(서버 간 시계 차이 등)도 유예 안으로 본다.
 * ※ 이 함수는 시간만 본다. family가 아직 살아 있는지(= 회전으로 폐기된 것인지)는 rotate에서 따로 확인한다.
 */
export function withinReuseGrace(revokedAt: Date, now: Date, graceMs: number): boolean {
  return graceMs > 0 && now.getTime() - revokedAt.getTime() <= graceMs;
}

// refresh_tokens 행을 쓰는 트랜잭션(로그인 세션 시작·회전·기기 로그아웃·전체 로그아웃·삭제·기록 정리)의 옵션.
//
// [대기 한도]
//   Prisma 기본값(커넥션 대기 2초)이면 바쁠 때 트랜잭션을 시작하지 못하고 500으로 실패한다.
//   (회전이면 재사용 판정까지 건너뛸 수 있다) 모두 사용자 행을 잠그고 금방 끝나는 짧은 트랜잭션이라 넉넉히 기다리게 한다.
// [READ COMMITTED로 두는 이유: 다른 사용자의 세션 변경과 서로 막지 않게]
//   MySQL 기본 격리 수준(REPEATABLE READ)에서는 "family_id = ? FOR UPDATE", "user_id = ? 인 행 폐기"처럼 인덱스 범위로
//   찾아 잠그는 문장이 찾은 행뿐 아니라 그 사이·바로 다음 빈 구간(gap)까지 잠근다.
//   refresh_tokens 인덱스는 (family_id, revoked_at, expires_at)·(user_id, revoked_at, expires_at)이고,
//     - 세션 ID(family_id)는 만든 시각 순서라 비슷한 때 로그인한 다른 사용자의 세션이 인덱스에서 바로 옆에 붙는다.
//     - 폐기(revoked_at 기록)는 인덱스 값이 바뀌는 것이라, 행이 인덱스 안에서 자리를 옮긴다(옮길 자리에 끼워 넣기 잠금 필요).
//   그래서 서로 다른 사용자의 회전·로그아웃이 동시에 일어나면, 한쪽이 잠근 빈 구간에 다른 쪽이 행을 옮겨 넣으려고 기다리고
//   반대쪽도 마찬가지가 되어 DB가 한쪽을 교착으로 취소한다(재발급·로그아웃이 500으로 실패).
//   READ COMMITTED에서는 범위 검색이 빈 구간을 잠그지 않고 찾은 행만 잠근다. 같은 사용자의 세션 변경끼리의 순서는
//   이 트랜잭션들이 모두 먼저 잡는 사용자 행 잠금(lockUser)이 정하므로, 빈 구간 잠금이 없어도 결과가 섞이지 않는다.
//   또 잠근 뒤의 일반 조회가 문장마다 가장 최근에 커밋된 값을 보므로, "잠근 뒤 다시 읽는" 판정에도 맞다.
//   (refresh_tokens를 쓰는 다른 트랜잭션 — 비밀번호 재설정·변경·설정, 이메일 인증·변경 확인, 구글 연결, 회원 탈퇴 — 도
//    revokeAllForUser·deleteAllForUser를 부를 때 이 옵션으로 연다)
//   email_tokens(메일 링크 토큰)를 쓰는 트랜잭션도 같은 이유로 이 옵션을 쓴다. 새 사용자들의 토큰 발급이 (user_id, purpose)
//   인덱스의 같은 빈 구간을 잠근 채 서로의 INSERT를 기다리는 교착이 생기기 때문이다 (auth.service.ts issueEmailToken [격리 수준]).
export const SESSION_TX_OPTIONS = {
  maxWait: 10_000,
  timeout: 10_000,
  isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
};

@Injectable()
export class TokenService {
  constructor(
    private readonly jwt: JwtService,
    private readonly prisma: PrismaService,
    private readonly config: ConfigService<Env, true>,
    private readonly realtime: RealtimeService,
  ) {}

  /**
   * Access Token(JWT) 발급. 만료 시간은 infra.module.ts의 signOptions 값을 따른다.
   * tokenVersion을 같이 담아서, 나중에 버전이 올라가면 이 토큰을 무효로 만들 수 있게 한다 (jwt-auth.guard.ts)
   * sessionId(refresh family)를 같이 담아서, 그 세션이 로그아웃되면 이 토큰도 바로 거부되게 한다.
   */
  signAccess(user: Pick<User, 'publicId' | 'tokenVersion'>, sessionId: string): Promise<string> {
    return this.jwt.signAsync({
      sub: user.publicId,
      ver: user.tokenVersion,
      sid: sessionId,
    } satisfies AccessTokenPayload);
  }

  /**
   * Refresh Token 발급.
   * familyId를 생략하면 새 family(= 새 로그인 세션), 넘기면 기존 세션을 이어가는 회전이다.
   */
  async issueRefresh(
    userId: bigint,
    client: ClientInfo,
    familyId = newPublicId(),
    db: Db = this.prisma, // 회전 중에는 같은 트랜잭션(tx) 안에서 만든다
  ): Promise<IssuedRefresh> {
    const token = randomToken();
    const days = this.config.get('JWT_REFRESH_EXPIRES_DAYS', { infer: true });
    const expiresAt = new Date(Date.now() + days * DAY_MS);
    await db.refreshToken.create({
      data: {
        userId,
        tokenHash: sha256(token), // 원문은 저장하지 않는다
        familyId,
        expiresAt,
        userAgent: client.userAgent?.slice(0, USER_AGENT_MAX), // 컬럼 길이(VARCHAR 500)에 맞춰 자름
        ip: client.ip,
      },
    });
    return { token, expiresAt, familyId };
  }

  /**
   * Refresh Token 회전: 받은 토큰을 폐기하고 같은 family로 새 토큰을 발급한다.
   * 실패하면 전부 401 UNAUTHORIZED (프론트는 로그인 화면으로).
   */
  async rotate(token: string, client: ClientInfo): Promise<{ user: User; refresh: IssuedRefresh }> {
    const tokenHash = sha256(token);
    // familyId는 한 번 정해지면 바뀌지 않으므로 잠그기 전에 먼저 읽어도 안전하다
    const head = await this.prisma.refreshToken.findUnique({
      where: { tokenHash },
      select: { familyId: true, userId: true },
    });
    // ① DB에 없는 토큰 → 위조됐거나 아주 오래된 토큰
    if (!head) throw this.invalid();

    // [트랜잭션 + 잠금으로 처리하는 이유]
    //   "현재 토큰 폐기 → 새 토큰 생성"을 하나의 단위로 처리하고, 같은 family의 요청은 차례대로 실행되게 한다.
    //   같은 family의 행을 먼저 잠그므로, 뒤에 온 요청은 앞의 회전이 끝난 상태(새 토큰 포함)를 보고 판정한다.
    //   사용자 행도 잠가서 비밀번호 재설정·변경(모든 세션 폐기)과 순서가 섞이지 않게 한다. (lockUser 참고)
    // [오류를 트랜잭션 밖에서 던지는 이유]
    //   안에서 던지면 ②④의 family 폐기까지 롤백돼 버린다. 그래서 결과만 돌려받고, 커밋한 뒤에 던진다.
    const outcome = await this.prisma.$transaction(async (tx) => {
      await this.lockUser(tx, head.userId);
      await tx.$queryRaw`SELECT id FROM refresh_tokens WHERE family_id = ${head.familyId} FOR UPDATE`;
      // 잠근 뒤에 읽어야 다른 요청이 방금 커밋한 상태(폐기 여부)를 본다
      const found = await tx.refreshToken.findUnique({
        where: { tokenHash },
        include: { user: true },
      });
      // 잠그기 전에 읽은 뒤 그 사이 지워진 토큰 (탈퇴로 삭제, 오래된 기록 정리 pruneHistory) → ①과 같다
      if (!found) return null;
      const now = new Date();

      // ② 이미 폐기된 토큰이 다시 옴
      //   (비밀번호 재설정으로 전부 폐기된 뒤에 온 회전 요청도 여기로 온다)
      //   (같은 토큰으로 동시에 두 번 요청하면, 잠금 때문에 나중 요청은 여기로 온다)
      //   ②-1 유예: 방금(REFRESH_REUSE_GRACE_SECONDS 안에) 회전된 토큰이고 family가 아직 살아 있음
      //        → 여러 탭의 동시 재발급으로 보고 폐기하지 않는다. 아래 ③④를 똑같이 거친 뒤 같은 family로 새 토큰을 하나 더 준다.
      //        "family가 살아 있음"을 같이 보는 이유: 토큰 하나만 폐기되는 것은 회전뿐이다.
      //        로그아웃·재사용 감지·비밀번호 변경은 family의 토큰을 전부 폐기하므로, 살아 있는 토큰이 없으면 회전이 아닌 이유로 폐기된 것이다.
      //        이 판정도 family 잠금 안에서 하므로, 동시에 온 요청들은 앞 요청이 커밋한 상태를 차례로 보고 같은 기준으로 판정된다.
      //   ②-2 그 외 → 재사용으로 보고 이 세션 전체 폐기 (유예 중에 만들어진 토큰까지 모두)
      const inGrace =
        !!found.revokedAt &&
        withinReuseGrace(found.revokedAt, now, this.reuseGraceMs()) &&
        (await this.familyIsActive(found.familyId, now, tx));
      if (found.revokedAt && !inGrace) {
        await this.revokeFamily(found.familyId, tx);
        return null;
      }
      // ③ 만료
      if (found.expiresAt <= now) return null;
      // ④ 그 사이 정지·탈퇴된 사용자
      if (found.user.status !== 'ACTIVE' || found.user.deletedAt) {
        await this.revokeFamily(found.familyId, tx);
        return null;
      }

      // ⑤ 폐기
      //   유예로 온 토큰: 이미 폐기됨. 폐기 시각을 덮어쓰면 유예가 계속 늘어나므로 건드리지 않는다.
      //     같은 family의 다른 살아 있는 토큰(먼저 회전한 탭이 받은 토큰)도 그대로 둔다. 그 응답이 아직 브라우저로 가는 중일 수 있다.
      //   정상 회전(살아 있던 토큰): 현재 토큰과 함께 같은 family의 "다른 살아 있는 토큰"도 모두 폐기한다.
      //     (현재 토큰도 family의 살아 있는 토큰이므로, family의 살아 있는 토큰 전부를 폐기하면 된다)
      //
      //   [다른 살아 있는 토큰까지 폐기하는 이유]
      //     유예는 토큰 하나에서 새 토큰을 여러 개 만든다 (c0 → c1, 유예로 c0 → g). 이들을 그대로 두면
      //     c1 → c2 → …, g → gg → … 처럼 한 세션에서 서로 다른 토큰 체인 두 개가 기한 없이 함께 이어진다.
      //     그러면 회전의 목적("한 세션에는 최신 토큰 1개만 살아 있다")이 깨지고, 한쪽 체인을 다른 곳에서 계속 써도 재사용으로 드러나지 않는다.
      //     정상 회전 때 나머지를 폐기하면 다음 회전부터는 체인 하나만 이어진다. 폐기된 쪽 토큰이 나중에(유예 시간이 지난 뒤) 다시 오면
      //     ②-2 재사용 판정으로 세션 전체가 폐기된다.
      //
      //   [브라우저에서는 안전한 이유: 쿠키는 하나만 남는다]
      //     refresh 토큰은 쿠키(refresh_token, 같은 이름·경로) 하나로만 오간다. 탭 여러 개가 동시에 재발급해 c1, g를 각각 받아도
      //     브라우저는 나중에 도착한 Set-Cookie 하나만 남기고 앞의 값은 덮어쓴다. 다음 재발급은 모든 탭이 그 남은 쿠키 하나를 보낸다.
      //     그래서 남은 쿠키로 정상 회전할 때 나머지 토큰(덮어써져 아무 탭도 갖고 있지 않은 토큰)을 폐기해도 로그아웃되는 탭은 없다.
      //     같은 순간에 여러 탭이 남은 쿠키를 보내는 경우는 지금처럼 첫 요청만 정상 회전이고 나머지는 유예로 처리된다.
      //   [한계]
      //     폐기된 토큰도 폐기 시각부터 유예 시간 안에는 ②-1 유예로 새 토큰을 받는다 (탭의 응답 순서가 엇갈린 경우를 끊지 않기 위해).
      //     그래서 두 체인이 매번 상대 회전 직후(유예 시간 안)에 재발급해야만 함께 이어질 수 있고, 한쪽이라도 유예 시간을 넘기면 세션이 폐기된다.
      // ⑥ 같은 family로 새 토큰 발급 (같은 트랜잭션. family 행은 위에서 잠갔으므로 폐기와 발급 사이에 다른 요청이 끼어들지 않는다)
      if (!inGrace) {
        await tx.refreshToken.updateMany({
          where: { familyId: found.familyId, revokedAt: null },
          data: { revokedAt: now },
        });
      }
      const refresh = await this.issueRefresh(found.userId, client, found.familyId, tx);
      return { user: found.user, refresh };
    }, SESSION_TX_OPTIONS);

    if (!outcome) throw this.invalid();
    return outcome;
  }

  /**
   * refresh 토큰(쿠키 원문)이 속한 세션(사용자 + 세션 ID). DB에 없는 토큰이면 null.
   * 로그아웃(auth.service.ts logout)이 "이 쿠키의 세션"을 찾을 때 쓴다.
   *
   * [사용자를 따로 확인하지 않는 이유]
   *   토큰 원문은 그 세션을 받은 브라우저의 HttpOnly 쿠키에만 있고, DB에는 해시만 있다. 원문을 가졌다는 것 자체가
   *   그 세션의 주인이라는 증명이다 (재발급 POST /auth/refresh도 쿠키만으로 그 세션의 새 토큰을 내준다).
   *   그래서 Access Token 없이 쿠키만으로도 그 세션을 끝낼 수 있게 한다. 끝낼 수 있는 것은 그 쿠키의 세션 하나뿐이다.
   * 이미 회전으로 폐기된 토큰이어도 세션을 돌려준다. 그런 토큰으로 재발급을 부르면 재사용 감지로 세션 전체가 폐기되므로(rotate ②-2),
   * 로그아웃으로 그 세션을 끝내도 그 토큰으로 이미 할 수 있던 것보다 더 하는 일이 없다.
   */
  async sessionOfRefresh(token: string): Promise<{ userId: bigint; familyId: string } | null> {
    return this.prisma.refreshToken.findUnique({
      where: { tokenHash: sha256(token) },
      select: { userId: true, familyId: true },
    });
  }

  /**
   * Access Token(JWT)이 속한 세션(사용자 + 세션 ID). 서명이 맞지 않거나, 만료됐거나, 모양이 다르거나, 사용자가 없으면 null.
   * 로그아웃(auth.service.ts logout)이 전역 인증 가드를 거치지 않고(@Public) "이 탭의 세션"을 찾을 때 쓴다.
   * 가드와 달리 토큰 버전·세션이 살아 있는지는 보지 않는다. 이미 끝난 세션이면 끝낼 것이 없을 뿐이고(revokeSessions가 0),
   * 살아 있는 세션이면 그 Access Token을 가진 쪽이 자기 세션을 끝내는 것이라 막을 이유가 없다.
   * 만료된 토큰은 받지 않는다: 그 탭의 세션은 보통 같은 브라우저의 쿠키로 끝나고(쿠키는 그 세션의 최신 토큰),
   * 만료된 토큰까지 받으면 오래전에 새어 나간 토큰으로도 세션을 끊을 수 있게 된다.
   */
  async sessionOfAccess(token: string): Promise<{ userId: bigint; familyId: string } | null> {
    let payload: Partial<AccessTokenPayload>;
    try {
      payload = await this.jwt.verifyAsync<AccessTokenPayload>(token);
    } catch {
      return null; // 위조·만료·형식 오류: 이 토큰으로는 끝낼 세션이 없다
    }
    // 가드와 같은 모양 검사 (jwt-auth.guard.ts 3): sid가 없으면 어느 세션인지 알 수 없다
    if (typeof payload.sub !== 'string' || typeof payload.sid !== 'string' || !payload.sid) {
      return null;
    }
    const user = await this.prisma.user.findUnique({
      where: { publicId: payload.sub },
      select: { id: true },
    });
    return user ? { userId: user.id, familyId: payload.sid } : null;
  }

  /**
   * 사용자 행을 잠근다 (트랜잭션 안에서, 가장 먼저 호출).
   *
   * [왜 필요한가]
   *   세션 발급(로그인·회전)과 세션 전체 폐기(비밀번호 재설정·변경, 탈퇴, 계정 정리)가 동시에 실행되면,
   *   폐기가 끝난 직후에 앞서 시작한 발급이 새 토큰을 만들 수 있다.
   *   두 쪽 모두 사용자 행을 먼저 잠그면 한쪽이 끝날 때까지 다른 쪽이 기다리므로 순서가 섞이지 않는다.
   * [잠금 순서 규칙]  (워크스페이스 행 →) 사용자 행 → refresh_tokens 행
   *   모든 경로가 같은 순서로 잠가야 서로 상대의 잠금을 기다리는 교착(deadlock)이 생기지 않는다.
   *   보통은 트랜잭션에서 가장 먼저 잠근다. 워크스페이스 행도 잠가야 하는 회원 탈퇴만 워크스페이스 행을 먼저 잡는다.
   *   (워크스페이스 쪽 경로가 "워크스페이스 행 → 사용자 행" 순서라서. user.service.ts의 withdrawInTx 참고)
   */
  async lockUser(tx: Prisma.TransactionClient, userId: bigint): Promise<void> {
    await tx.$queryRaw`SELECT id FROM users WHERE id = ${userId} FOR UPDATE`;
  }

  /**
   * 모든 기기 로그아웃. 비밀번호 재설정처럼 "계정이 털렸을 수도 있는" 상황에서 쓴다.
   * 트랜잭션 안에서 부를 때는 그 트랜잭션을 SESSION_TX_OPTIONS(READ COMMITTED)로 열어야 한다 (위 SESSION_TX_OPTIONS 주석)
   */
  async revokeAllForUser(userId: bigint, db: Db = this.prisma): Promise<void> {
    await db.refreshToken.updateMany({
      where: { userId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    // 부른 쪽의 트랜잭션이 아직 커밋 전일 수 있다: 잠깐 뒤에 열린 실시간 연결을 다시 확인하게 한다 (커밋 전에 물으면 살아 있다고 나온다).
    // shortcut: 2초 안에 커밋되지 않으면 주기 확인(최대 1분)이 닫는다, 더 줄이려면 afterCommit 훅으로 옮긴다
    const kick = setTimeout(() => void this.realtime.kick(userId).catch(() => undefined), 2_000);
    kick.unref();
  }

  /**
   * 회원 탈퇴: 이 사용자의 refresh 토큰 행을 모두 지운다. (users/user.service.ts withdrawInTx, 사용자 행을 잠근 트랜잭션 안)
   *
   * [폐기(revokedAt)가 아니라 삭제하는 이유]
   *   행에는 로그인한 기기의 IP·User-Agent가 남아 있다. 탈퇴한 계정은 이름·전화번호를 지우는데, 폐기만 하면
   *   이 기록은 사용자 ID와 이어진 채로 계속 남는다. 탈퇴한 계정은 다시 로그인할 수 없으므로 기록을 둘 이유가 없다.
   *   행이 없어도 로그아웃 효과는 같다: Access Token은 sid의 세션에 살아 있는 행이 없어 거부되고(jwt-auth.guard.ts),
   *   쿠키의 토큰으로 재발급하면 ① DB에 없는 토큰 → 401이다 (rotate).
   */
  async deleteAllForUser(userId: bigint, db: Db = this.prisma): Promise<void> {
    await db.refreshToken.deleteMany({ where: { userId } });
  }

  /**
   * 로그인된 기기(세션) 로그아웃. DELETE /me/sessions/:id, DELETE /me/sessions (domains/users/session.service.ts),
   * POST /auth/logout (auth.service.ts logout)
   *   { familyId }       : 그 세션 하나
   *   { familyIds }      : 그 세션들 (로그아웃: Access Token의 세션 + 쿠키의 세션)
   *   { exceptFamilyId } : 그 세션(보통 지금 요청한 기기)을 뺀 나머지 전부
   * 반환: 로그아웃시킨 세션 수 (살아 있는 내 세션만 센다. 0이면 대상이 없음)
   * afterRevoke: 하나 이상 로그아웃시켰을 때, 같은 트랜잭션(사용자 행 잠금 안)에서 이어서 할 일.
   *   (기기 로그아웃 때 진행 중인 이메일 변경 요청 취소 등. 메일 토큰은 이 서비스가 다루지 않으므로 호출하는 쪽이 넘긴다)
   *
   * [tokenVersion을 올리지 않는 이유]
   *   tokenVersion을 올리면 이 사용자의 모든 Access Token이 무효가 되어 남겨 둘 기기(지금 기기 등)까지 401을 받는다.
   *   대신 Access Token의 sid로 세션이 살아 있는지 매 요청 확인하므로(jwt-auth.guard.ts),
   *   로그아웃된 세션의 Access Token만 정확히 바로 거부된다.
   * [사용자 행을 먼저 잠그는 이유]
   *   회전(rotate)과 같은 잠금 순서(사용자 행 → refresh_tokens 행)를 지킨다.
   *   회전이 진행 중이면 끝나기를 기다렸다가, 그 회전이 만든 새 토큰까지 같이 폐기한다.
   */
  async revokeSessions(
    userId: bigint,
    target: SessionTarget,
    afterRevoke?: (tx: Prisma.TransactionClient) => Promise<void>,
  ): Promise<number> {
    return this.prisma
      .$transaction(async (tx) => {
        await this.lockUser(tx, userId);
        const now = new Date();
        // 잠근 뒤에 읽어야 방금 끝난 회전·로그인의 결과를 본다
        const families = await this.activeFamilyIds(userId, now, tx);
        const ids =
          'exceptFamilyId' in target
            ? families.filter((id) => id !== target.exceptFamilyId)
            : families.filter((id) =>
                'familyIds' in target ? target.familyIds.includes(id) : id === target.familyId,
              );
        if (ids.length === 0) return 0;
        await tx.refreshToken.updateMany({
          where: { userId, familyId: { in: ids }, revokedAt: null },
          data: { revokedAt: now },
        });
        await afterRevoke?.(tx);
        return ids.length;
      }, SESSION_TX_OPTIONS)
      .then((n) => {
        // 커밋된 뒤에 알린다: 열린 실시간 연결이 끝난 세션을 바로 다시 확인해 닫는다 (realtime.service.ts kick)
        if (n > 0) void this.realtime.kick(userId).catch(() => undefined);
        return n;
      });
  }

  /**
   * 세션이 시작된 시각(그 family의 첫 토큰 = 로그인 시각). 세션이 이미 끝났거나 내 것이 아니면 null.
   * "최근에 로그인했는지" 확인할 때 쓴다 (비밀번호가 없는 계정의 비밀번호 설정·이메일 변경, user.service.ts)
   */
  async sessionStartedAt(userId: bigint, familyId: string): Promise<Date | null> {
    const now = new Date();
    if (!(await this.familyIsActive(familyId, now, this.prisma, userId))) return null;
    const first = await this.prisma.refreshToken.aggregate({
      where: { userId, familyId },
      _min: { createdAt: true },
    });
    return first._min.createdAt;
  }

  /** 이 사용자의 살아 있는(폐기·만료되지 않은 토큰이 있는) 세션 ID 목록 */
  async activeFamilyIds(userId: bigint, now = new Date(), db: Db = this.prisma): Promise<string[]> {
    // groupBy: SQL GROUP BY로 family마다 한 줄만 가져온다 (유예로 살아 있는 토큰이 둘 이상이어도 한 번만)
    const rows = await db.refreshToken.groupBy({
      by: ['familyId'],
      where: { userId, revokedAt: null, expiresAt: { gt: now } },
    });
    return rows.map((r) => r.familyId);
  }

  /**
   * family에 아직 살아 있는 토큰이 있는지 (= 로그아웃·폐기되지 않은 세션인지). userId를 주면 그 사용자의 세션인지도 확인.
   * db에 트랜잭션(tx)을 넘기면 그 트랜잭션 안에서 조회한다. (사용자 행을 잠근 뒤 "요청한 세션이 아직 살아 있는지"를
   * 다시 확인하는 곳에서 같이 쓴다: auth.service.ts deliverChangeEmail, oauth.service.ts link)
   */
  async familyIsActive(
    familyId: string,
    now: Date,
    db: Db = this.prisma,
    userId?: bigint,
  ): Promise<boolean> {
    const alive = await db.refreshToken.findFirst({
      where: { familyId, userId, revokedAt: null, expiresAt: { gt: now } },
      select: { id: true },
    });
    return alive !== null;
  }

  /**
   * 오래된 refresh_tokens 기록 정리 (주기 점검 auth-token-sweeper.ts가 부른다). 반환: 지운 행 수
   *
   * [왜 지우나]
   *   회전할 때마다 새 행이 생기고 옛 행은 폐기 표시만 되므로, 오래 쓰는 세션일수록 행이 끝없이 쌓인다.
   *   쌓인 행은 로그인된 기기 목록·세션 확인 같은 조회를 느리게 하고, 로그인 기기의 IP·User-Agent를 기한 없이 남긴다.
   * [무엇을 지우나]
   *   만료된 지 REFRESH_HISTORY_RETENTION_MS(90일)가 지난 행. 단, 세션(family)에 그보다 새 행이 남아 있으면
   *   그 세션의 "첫 행"은 남긴다. 세션이 시작된 시각(sessionStartedAt: family의 가장 이른 created_at)이
   *   최근 로그인 확인(비밀번호 없는 계정의 본인 확인)에 쓰이기 때문이다. 첫 행을 지우면 오래전에 시작된 세션이
   *   "방금 로그인한 세션"처럼 보이게 된다. 세션의 행이 모두 기준을 넘으면 첫 행까지 모두 지운다.
   * [사용자별로, 사용자 행을 잠근 뒤 지운다]
   *   회전·로그아웃·로그인과 같은 잠금 순서(사용자 행 → refresh_tokens 행)를 지킨다. 회전이 family 행을 잠그는 동안
   *   같은 행을 다른 순서로 지우다 서로 기다리는(교착) 일이 없게 하기 위해서다.
   */
  async pruneHistory(now = new Date()): Promise<number> {
    const cutoff = new Date(now.getTime() - REFRESH_HISTORY_RETENTION_MS);
    let deleted = 0;
    let after = 0n; // 사용자 ID 순서로 한 번씩만 본다 (첫 행만 남은 사용자를 다시 보며 끝나지 않는 일이 없게)
    for (;;) {
      const users = await this.prisma.refreshToken.groupBy({
        by: ['userId'],
        where: { expiresAt: { lt: cutoff }, userId: { gt: after } },
        orderBy: { userId: 'asc' },
        take: PRUNE_USER_BATCH,
      });
      for (const { userId } of users) {
        deleted += await this.pruneUserHistory(userId, cutoff);
        after = userId;
      }
      if (users.length < PRUNE_USER_BATCH) return deleted;
    }
  }

  /** pruneHistory의 사용자 한 명 몫 (사용자 행을 잠근 트랜잭션 하나) */
  private pruneUserHistory(userId: bigint, cutoff: Date): Promise<number> {
    return this.prisma.$transaction(async (tx) => {
      await this.lockUser(tx, userId);
      const old = await tx.refreshToken.findMany({
        where: { userId, expiresAt: { lt: cutoff } },
        select: { id: true, familyId: true },
      });
      if (old.length === 0) return 0;
      const oldPerFamily = new Map<string, number>();
      for (const r of old) oldPerFamily.set(r.familyId, (oldPerFamily.get(r.familyId) ?? 0) + 1);
      const families = await tx.refreshToken.groupBy({
        by: ['familyId'],
        where: { userId, familyId: { in: [...oldPerFamily.keys()] } },
        _min: { id: true },
        _count: { _all: true },
      });
      // 기준을 넘지 않은 행이 남는 세션은 첫 행(가장 작은 id = 가장 먼저 만든 행)을 남긴다
      const keep = new Set<bigint>();
      for (const f of families) {
        if (f._count._all > (oldPerFamily.get(f.familyId) ?? 0) && f._min.id !== null) {
          keep.add(f._min.id);
        }
      }
      const ids = old.filter((r) => !keep.has(r.id)).map((r) => r.id);
      for (let i = 0; i < ids.length; i += PRUNE_DELETE_CHUNK) {
        await tx.refreshToken.deleteMany({
          where: { id: { in: ids.slice(i, i + PRUNE_DELETE_CHUNK) } },
        });
      }
      return ids.length;
    }, SESSION_TX_OPTIONS);
  }

  /** 회전 유예 시간(ms). .env의 REFRESH_REUSE_GRACE_SECONDS (0이면 끔) */
  private reuseGraceMs(): number {
    return this.config.get('REFRESH_REUSE_GRACE_SECONDS', { infer: true }) * 1000;
  }

  private async revokeFamily(familyId: string, db: Db = this.prisma): Promise<void> {
    await db.refreshToken.updateMany({
      where: { familyId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
  }

  // 실패 이유(위조/만료/재사용)를 프론트에 구분해서 알려주지 않는다. 공격자에게 힌트가 되기 때문
  private invalid(): AppException {
    return new AppException('UNAUTHORIZED', '로그인이 만료됐어요. 다시 로그인해 주세요.');
  }
}
