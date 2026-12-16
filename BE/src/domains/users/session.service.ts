// 로그인된 기기(세션) 목록·로그아웃 로직. (GET /me/sessions, DELETE /me/sessions/:id, DELETE /me/sessions)
//
// [왜 필요한가]
//   제작자·광고주가 여러 기기(회사 PC, 노트북, 휴대폰, 공용 PC)에서 시안을 검토한다.
//   기기를 잃어버렸거나 공용 PC에서 로그아웃하지 않았을 때, 비밀번호를 바꾸지 않고도 그 기기만 골라 끊을 수 있게 한다.
//
// [세션을 끊으면 그 기기의 Access Token도 바로 막힌다]
//   Access Token에는 세션 ID(sid)가 들어 있고, 로그인 가드가 요청마다 그 세션이 살아 있는지 확인한다 (jwt-auth.guard.ts).
//   그래서 끊은 기기는 15분(Access Token 수명)을 기다리지 않고 다음 요청부터 401 UNAUTHORIZED를 받는다.
//   tokenVersion을 올리는 방식(비밀번호 변경)과 달리, 남겨 둔 기기들은 아무 영향을 받지 않는다.
//
// 토큰을 실제로 폐기하는 일(잠금 포함)은 auth/token.service.ts의 revokeSessions가 한다.
//
// [기기를 로그아웃시키면 진행 중인 이메일 변경 요청도 취소한다]
//   다른 기기를 끊는 것은 "모르는 기기가 로그인돼 있다"고 느낄 때 하는 정리다. 끊긴 기기에서 요청해 둔
//   이메일 변경 확인 링크가 살아 있으면 정리 뒤에도 로그인 아이디가 바뀔 수 있다.
//   어느 기기에서 요청한 링크인지는 저장하지 않으므로, 쓰지 않은 이메일 변경 링크를 모두 무효로 한다.
//   (같은 트랜잭션에서. auth/auth.service.ts의 cancelEmailChange) 내가 요청한 것이었다면 다시 요청하면 된다.
//   이메일 변경 세대 번호도 함께 올리므로, 첫 발송이 실패해 큐에서 다시 시도를 기다리던 확인 메일 작업도 링크를 새로 만들지 않는다
//   (요청한 기기가 아니라 다른 기기를 로그아웃시킨 경우에도. auth.service.ts deliverChangeEmail).
import { Injectable } from '@nestjs/common';
import { AppException } from '../../core/errors';
import { PrismaService } from '../../core/infra/prisma/prisma.service';
import { AuthService } from '../auth/auth.service';
import { TokenService } from '../auth/token.service';
import { describeDevice } from '../auth/user-agent';
import { RevokedSessions, SessionView } from './session.model';

@Injectable()
export class SessionService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tokens: TokenService,
    private readonly auth: AuthService,
  ) {}

  /**
   * 내 로그인된 기기 목록. 지금 기기가 맨 앞, 나머지는 최근에 쓴 순서.
   * currentSessionId: 이 요청의 Access Token에 담긴 세션 ID (이 세션의 항목이 current: true)
   */
  async list(userId: bigint, currentSessionId: string): Promise<SessionView[]> {
    const now = new Date();
    // 지금 살아 있는(폐기·만료되지 않은) 토큰을 최근 것부터 가져온다. (보통 세션마다 1개, 회전 유예 직후엔 2개 이상일 수 있음)
    // 살아 있는 세션 목록(TokenService.activeFamilyIds와 같은 조건)은 이 결과의 familyId를 중복 없이 모은 것과 같으므로,
    // 세션 목록을 따로 조회하지 않고 여기서 뽑는다. (쿼리 하나 절약)
    const alive = await this.prisma.refreshToken.findMany({
      where: { userId, revokedAt: null, expiresAt: { gt: now } },
      orderBy: { createdAt: 'desc' },
      select: { familyId: true, userAgent: true, ip: true },
    });
    const families = [...new Set(alive.map((t) => t.familyId))];
    if (families.length === 0) return [];

    // 세션마다 첫 토큰(로그인 시각)과 마지막 토큰(최근 재발급 시각). SQL GROUP BY로 한 번에 센다
    const stats = await this.prisma.refreshToken.groupBy({
      by: ['familyId'],
      where: { userId, familyId: { in: families } },
      _min: { createdAt: true },
      _max: { createdAt: true },
    });
    // 세션마다 살아 있는 토큰 중 가장 최근 것의 기기 정보 (alive가 최근 순이므로 처음 나온 것)
    const latest = new Map<string, (typeof alive)[number]>();
    for (const t of alive) if (!latest.has(t.familyId)) latest.set(t.familyId, t);

    const views = stats.map((s): SessionView => {
      const t = latest.get(s.familyId);
      return {
        id: s.familyId,
        device: describeDevice(t?.userAgent),
        userAgent: t?.userAgent ?? null,
        ip: t?.ip ?? null,
        createdAt: (s._min.createdAt ?? now).toISOString(),
        lastUsedAt: (s._max.createdAt ?? now).toISOString(),
        current: s.familyId === currentSessionId,
      };
    });
    return views.sort(
      (a, b) => Number(b.current) - Number(a.current) || b.lastUsedAt.localeCompare(a.lastUsedAt),
    );
  }

  /**
   * 기기 하나 로그아웃. 지금 기기를 골라도 된다(그러면 지금 기기의 로그아웃과 같다).
   * 실패: 404 NOT_FOUND (없는 세션, 남의 세션, 이미 끝난 세션)
   */
  async revoke(userId: bigint, sessionId: string): Promise<void> {
    const count = await this.tokens.revokeSessions(userId, { familyId: sessionId }, (tx) =>
      this.auth.cancelEmailChange(tx, userId),
    );
    if (count === 0) throw new AppException('NOT_FOUND', '로그인된 기기를 찾을 수 없어요.');
  }

  /**
   * 지금 기기를 뺀 나머지 기기 모두 로그아웃.
   * currentSessionId: 이 요청의 Access Token에 담긴 세션 ID (로그인 가드가 세션 ID가 있는 토큰만 받으므로 늘 있다)
   */
  async revokeOthers(userId: bigint, currentSessionId: string): Promise<RevokedSessions> {
    const revoked = await this.tokens.revokeSessions(
      userId,
      { exceptFamilyId: currentSessionId },
      (tx) => this.auth.cancelEmailChange(tx, userId),
    );
    return { revoked };
  }
}
