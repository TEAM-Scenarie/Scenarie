// 이메일 계정의 가입·인증·로그인·비밀번호 재설정·이메일 주소 변경 로직. (기능 명세 A-1 ~ A-4, A-6)
//
// [이 파일이 하는 일 / 하지 않는 일]
//   하는 일   : 사용자 조회·생성, 비밀번호 해시·검증, 이메일 토큰 발급·사용, 메일 발송 요청, 보안 알림 메일 요청(notify)
//              (메일은 큐에 넣고, 워커(auth-mail.worker.ts)가 deliverAccountMail로 보낸다)
//   맡기는 일 : 로그인 토큰(JWT·refresh) 발급·회전·폐기 → token.service.ts
//              쿠키 굽기·HTTP 응답 만들기          → domains/auth/auth.controller.ts
//   그래서 이 파일은 HTTP(요청·응답·쿠키)를 전혀 모른다. 테스트할 때 서버를 띄울 필요가 없다.
//
// [이메일 토큰 (email_tokens 테이블)]
//   이메일 인증·비밀번호 재설정·이메일 주소 변경 링크에 들어가는 1회용 토큰.
//   메일에는 원문 토큰을, DB에는 SHA-256 해시만 저장한다. 한 번 쓰면 used_at을 채워 재사용을 막는다.
//   이메일 변경 토큰(CHANGE_EMAIL)은 바꿀 주소를 new_email에 같이 저장한다. (링크를 받은 새 주소 = 확인되면 바꿀 주소)
//   토큰 발급(워커)·사용·무효화는 모두 사용자 행을 잠근(token.service.ts의 lockUser) 트랜잭션에서 한다.
//   그래야 "발급"과 "계정 정리(이메일 변경 확인, 비밀번호 재설정·변경, 기기 로그아웃)"가 동시에 일어나도,
//   정리보다 먼저 만들어진 링크는 정리가 무효로 하고, 정리 뒤에는 정리 전 상태를 보고 링크를 만들지 않는다.
//
// [보안 알림 메일 (notify)]
//   비밀번호 변경·재설정·설정, 구글 계정 연결·해제, 새 기기 로그인, 이메일 변경이 일어나면 계정 주인에게 알린다.
//   원래 요청이 끝난(커밋된) 뒤에 큐에 넣기만 하고 기다리지 않는다. 큐·메일 서버 문제로 원래 요청이 실패하거나 느려지지 않게 하기 위해서다.
import { SystemSettingsService } from '../system-settings/system-settings.service';
import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EmailTokenPurpose, Prisma } from '../../generated/prisma/client';
import { Queue } from 'bullmq';
import { newPublicId, randomToken, sha256 } from '../../core/common/utils/crypto';
import { hashPassword, needsRehash, verifyPassword } from '../../core/common/utils/password';
import { webUrl } from '../../core/common/utils/web-url';
import { Env } from '../../core/config/env.validation';
import { AppException } from '../../core/errors';
import { maskEmail } from '../../core/common/utils/mask-email';
import { MailService } from '../../core/infra/mail/mail.service';
import { Db, PrismaService } from '../../core/infra/prisma/prisma.service';
import {
  AUTH_MAIL_JOB_OPTIONS,
  AUTH_MAIL_QUEUE,
  AuthMailJobData,
  SecurityNoticeKind,
} from '../../core/infra/queue/queues';
import { PublicUser, toPublicUser, User } from '../users/user.model';
import { LoginDto, ResetPasswordDto, SignupDto } from './auth.schema';
import { LoginAttemptService, lockedMessage } from './login-attempt.service';
import { buildSecurityNotice } from './security-notice';
import {
  ClientInfo,
  IssuedRefresh,
  SESSION_TX_OPTIONS,
  TokenService,
  USER_AGENT_MAX,
} from './token.service';
import { describeDevice, isNewDevice } from './user-agent';
import { consentData } from './terms';
import { createWithUid } from '../users/uid';
import { InvitationCleanupService } from '../invitations/invitation-cleanup.service';

// 이메일 인증 링크 유효 시간: 24시간 (명세에 없어서 정한 값)
const VERIFY_EMAIL_TTL_MS = 24 * 60 * 60 * 1000;
// 비밀번호 재설정 링크 유효 시간: 30분 (기능 명세 A-6)
const RESET_PASSWORD_TTL_MS = 30 * 60 * 1000;
// 이메일 변경 확인 링크 유효 시간: 1시간.
// 로그인 아이디가 바뀌는 작업이라 인증 링크(24시간)보다 짧게 두되, 메일을 확인하러 가는 시간은 넉넉히 준다
const CHANGE_EMAIL_TTL_MS = 60 * 60 * 1000;
// 새 기기 로그인 판단에 쓰는 기간: 최근 90일 동안 로그인·재발급에 쓴 기기(브라우저·OS)가 아니면 새 기기로 본다
// (refresh_tokens 기록 정리 기준 REFRESH_HISTORY_RETENTION_MS(token.service.ts)가 이 기간의 기록을 남기도록 맞춰져 있다.
//  이 값을 늘리면 그쪽도 같이 늘려야 한다)
const KNOWN_DEVICE_WINDOW_MS = 90 * 24 * 60 * 60 * 1000;
// [인증·재설정 메일의 받는 주소별 발송 간격]
//   재발송·비밀번호 찾기 API는 IP당 분당 5회 제한뿐이라, 여러 곳에서 같은 주소로 계속 요청하면 그 주소로 메일이 끝없이 가고,
//   새 메일이 갈 때마다 앞서 보낸 링크가 무효가 되어 주인이 방금 받은 링크로 재설정하지 못할 수 있다.
//   그래서 워커가 보내기 직전에(사용자 행 잠금 안에서) 같은 목적의 최근 발송 기록(email_tokens)을 보고 건너뛴다.
//     - 쓰지 않은 링크를 보낸 지 1분이 안 됐으면 보내지 않는다 (방금 받은 링크가 살아 있게)
//     - 1시간 안에 같은 목적으로 5통을 보냈으면 보내지 않는다
//   건너뛰어도 API 응답(204)은 같다. 응답은 큐에 넣는 것으로 끝나고, 판단은 워커가 하기 때문이다 (가입 여부를 드러내지 않는 것과 같은 이유).
const ACCOUNT_MAIL_MIN_INTERVAL_MS = 60 * 1000;
const ACCOUNT_MAIL_WINDOW_MS = 60 * 60 * 1000;
const ACCOUNT_MAIL_MAX_PER_WINDOW = 5;
// 만료된 메일 토큰을 남겨 두는 기간. 이 기간이 지나면 주기 점검이 지운다 (pruneEmailTokens).
// 위 발송 간격 판단(최근 1시간)에 쓰는 기록보다 충분히 길다
const EMAIL_TOKEN_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
// 기록 정리에서 한 번에 가져오는 사용자 수
const PRUNE_USER_BATCH = 100;
// refresh_tokens.user_agent 컬럼 길이(USER_AGENT_MAX)는 token.service.ts에 있다. 저장된 값과 같은 기준으로 비교하려고
// 저장할 때(issueRefresh)와 같은 상수로 자른다.

/** 보안 알림에 같이 적을 정보 */
export interface NoticeDetail {
  client?: ClientInfo; // 기기·IP를 적을 때
  previousEmail?: string; // EMAIL_CHANGED: 알림을 받을 이전 주소
}

/**
 * 로그인·재발급 결과.
 * 컨트롤러가 refresh는 쿠키로 굽고, 나머지(accessToken, user)만 응답 바디로 보낸다.
 */
export interface AuthResult {
  accessToken: string;
  user: PublicUser;
  refresh: IssuedRefresh;
}

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly tokens: TokenService,
    private readonly mail: MailService,
    private readonly config: ConfigService<Env, true>,
    private readonly attempts: LoginAttemptService,
    private readonly invitationCleanup: InvitationCleanupService,
    private readonly settings: SystemSettingsService,
    @InjectQueue(AUTH_MAIL_QUEUE) private readonly mailQueue: Queue<AuthMailJobData>,
  ) {}

  /**
   * 이메일 가입 (A-1). 가입 직후에는 이메일 미인증 상태이고, 인증 메일을 보낸다.
   * 실패: 409 EMAIL_ALREADY_EXISTS
   *
   * [인증 메일 발송이 가입 성공 여부에 영향을 주지 않는 이유]
   *   계정은 이미 만들어졌으므로, 메일 쪽 문제로 오류를 돌려주면 사용자는 가입이 실패한 줄 알고 다시 가입하다가
   *   409를 받게 된다. 메일은 큐로 넘겨 워커가 다시 시도하고, 큐에 넣는 것조차 실패하면 로그만 남긴다.
   *   (그래도 메일을 못 받았다면 사용자가 "인증 메일 재발송"을 누르면 된다)
   */
  /**
   * 새 가입을 막아 둔 동안(관리자 '긴급 설정', 처음 값은 .env SIGNUP_OPEN)은 이메일 가입·구글 첫 가입 모두 막는다.
   * 이미 있는 계정의 로그인은 그대로 (system-settings.service.ts)
   */
  assertSignupOpen(): Promise<void> {
    return this.settings.assertSignupOpen();
  }

  async signup(dto: SignupDto): Promise<PublicUser> {
    await this.assertSignupOpen();
    let user: User;
    try {
      const passwordHash = await hashPassword(dto.password);
      // UID가 겹치면 createWithUid가 다시 뽑는다. 이메일이 겹친 P2002는 그대로 올라와 아래에서 409가 된다
      user = await createWithUid((uid) =>
        this.prisma.user.create({
          data: {
            publicId: newPublicId(),
            uid,
            email: dto.email, // schemas에서 이미 소문자로 정규화됨
            passwordHash,
            name: dto.name, // 앞뒤 공백은 검증 전에 DTO(auth.schema.ts)에서 이미 제거됐다
            // 약관·개인정보 동의 기록. DTO가 둘 다 true인 요청만 여기까지 보낸다 (terms.ts)
            ...consentData(),
          },
        }),
      );
    } catch (e) {
      // "먼저 조회해서 있으면 오류"로 하지 않고 DB unique 제약에 맡기는 이유:
      // 같은 이메일로 동시에 두 번 가입하면 조회 시점엔 둘 다 "없음"이라 둘 다 통과해 버린다.
      // P2002 = Prisma의 unique 제약 위반 오류 코드
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
        throw new AppException('EMAIL_ALREADY_EXISTS', '이미 가입한 이메일이에요.');
      }
      throw e; // 그 외 DB 오류는 전역 필터가 500으로 처리
    }
    await this.enqueue({ kind: 'VERIFY_EMAIL', email: user.email }).catch((e: unknown) =>
      this.logger.error(`가입 인증 메일을 큐에 넣지 못했습니다: ${String(e)}`),
    );
    return toPublicUser(user);
  }

  /**
   * 이메일 인증 완료 (A-2). 메일 링크의 token을 받아 처리한다.
   * 실패: 400 INVALID_TOKEN (없음·만료·이미 사용·계정 상태 변경)
   *
   * [미인증이던 계정이면 그동안의 소셜 연결·세션을 정리한다]
   *   미인증 상태에서 만들어진 소셜 연결과 로그인 세션은 이메일 주인이 만든 것인지 확인되지 않았다.
   *   (예: 이메일이 미인증인 구글 계정으로 만든 소셜 전용 계정. oauth.service.ts 5))
   *   메일 링크로 이메일 소유를 증명한 지금, 비밀번호 재설정(resetPassword)·소셜 연결(oauth.service.ts 2))과
   *   같은 규칙으로 정리한다: 소셜 연결 삭제, 모든 refresh 세션 폐기, tokenVersion 증가(Access Token 무효화).
   *   비밀번호는 그대로 둔다. 이메일 가입 계정의 비밀번호는 가입한 사람이 정한 것이고, 미인증 상태에서는
   *   비밀번호로 로그인할 수 없으므로(login의 EMAIL_NOT_VERIFIED) 그 비밀번호로 만든 세션도 없다.
   *   비밀번호가 없는 소셜 전용 계정은 정리 후 로그인 수단이 없어지므로, 비밀번호 찾기로 비밀번호를 정해 로그인한다.
   * [이미 인증된 계정]
   *   처음 인증 시각을 덮어쓰지 않고, 세션도 건드리지 않는다.
   * [이미 쓴 링크를 다시 보낸 경우: 계정이 인증돼 있으면 204]
   *   메일 앱·브라우저가 링크를 두 번 열거나(미리보기 후 다시 열기, 더블클릭, 응답이 늦어 새로고침), 인증을 마친 뒤 같은 메일을
   *   다시 누르는 일이 흔하다. 첫 요청이 성공했는데 두 번째에 "만료되었거나 이미 사용"을 보여 주면 사용자는 인증이 실패한 줄 안다.
   *   이 링크의 목적(이 계정의 이메일이 인증된 상태)이 이미 이루어져 있으면 아무것도 바꾸지 않고 성공(204)으로 답한다.
   *   - "이미 쓴 링크"인지는 used_at으로만 본다. 새 링크를 받아 무효가 된 이전 링크도 used_at이 채워져 있으므로 같은 규칙이다
   *     (그 계정이 인증돼 있다는 것은 어느 링크로든 같은 사실이라, 이전 링크에 204를 줘도 틀린 안내가 아니다).
   *   - 상태를 바꾸지 않으므로 세션·소셜 연결 정리도 다시 하지 않는다. 계정이 미인증이거나 탈퇴·정지됐으면 지금처럼 400이다.
   *   - 만료됐지만 쓰지 않은 링크는 인증된 계정이어도 400이다 (이 링크로 인증된 것이 아니므로).
   */
  async verifyEmail(token: string, password?: string): Promise<void> {
    const found = await this.findEmailToken(token, 'VERIFY_EMAIL');
    if (found.usedAt) {
      // 이미 쓴 링크: 사용 처리와 인증은 같은 트랜잭션에서 커밋됐으므로, 잠그지 않고 지금 계정 상태만 보면 된다
      if (await this.isVerifiedActive(found.userId)) return;
      throw invalidToken();
    }
    if (found.expiresAt <= new Date()) throw invalidToken();
    const { id: tokenId, userId } = found;
    // [가입 비밀번호 확인]  남의 이메일로 가입해 두고 주인이 링크만 누르면 그 비밀번호의 계정이 살아나는 일을 막는다.
    //   링크를 누른 사람이 가입한 비밀번호를 알아야 한다. 모르면 비밀번호 찾기로 새로 정한다 (실패해도 링크는 남는다).
    const pending = await this.prisma.user.findUniqueOrThrow({
      where: { id: userId },
      select: { emailVerifiedAt: true, passwordHash: true },
    });
    if (
      !pending.emailVerifiedAt &&
      pending.passwordHash &&
      !(password && (await verifyPassword(pending.passwordHash, password)))
    ) {
      throw new AppException(
        'INVALID_CREDENTIALS',
        password ? '비밀번호가 맞지 않아요.' : '가입할 때 정한 비밀번호를 입력해 주세요.',
      );
    }
    await this.prisma.$transaction(async (tx) => {
      // 진행 중인 로그인·토큰 회전이 끝나기를 기다린 뒤 바꾼다 (token.service.ts의 lockUser).
      // 잠근 뒤에 읽어야 같은 순간 끝난 다른 인증·재설정 결과를 본다
      await this.tokens.lockUser(tx, userId);
      // 링크 사용 처리도 잠근 뒤에 한다. 그 사이 이메일 변경이 끝났으면 이 링크는 무효가 되어 있다 (consumeEmailToken 주석)
      const consumed = await this.consumeEmailToken(tx, tokenId, 'VERIFY_EMAIL');
      const user = await tx.user.findUniqueOrThrow({ where: { id: userId } });
      // 그 사이 탈퇴·정지된 계정이면 아무것도 바꾸지 않는다 (롤백되어 링크도 사용되지 않은 상태로 남는다. resetPassword와 같은 규칙)
      if (user.status !== 'ACTIVE' || user.deletedAt) throw invalidToken();
      if (!consumed) {
        // 위에서 읽은 뒤 잠금을 기다리는 사이 같은 링크가 먼저 사용 처리됨 (같은 링크를 거의 동시에 두 번 보냄).
        // 잠근 뒤에 읽은 값이라 앞 요청의 인증 결과가 보인다. 위 [이미 쓴 링크를 다시 보낸 경우]와 같은 기준으로 답한다
        if (user.emailVerifiedAt && (await this.emailTokenUsed(tx, tokenId))) return;
        throw invalidToken();
      }
      if (user.emailVerifiedAt) return;

      await tx.authProvider.deleteMany({ where: { userId } });
      await tx.user.update({
        where: { id: userId },
        // tokenVersion 증가: 이미 발급된 Access Token도 즉시 무효화 (jwt-auth.guard.ts에서 버전 비교)
        data: { emailVerifiedAt: new Date(), tokenVersion: { increment: 1 } },
      });
      await this.tokens.revokeAllForUser(userId, tx);
    }, SESSION_TX_OPTIONS);
  }

  /**
   * 인증 메일 재발송.
   * 가입 여부·인증 여부와 관계없이 항상 성공으로 응답한다. (이메일로 가입 여부를 떠보지 못하게)
   * 여기서는 큐에 넣기만 하고, 가입·인증 여부 확인과 발송은 워커가 한다 (deliverAccountMail).
   * 그래서 가입된 이메일이든 아니든 응답까지 하는 일과 걸리는 시간이 같고, 메일 서버 상태와도 관계없다.
   * 단, 작업 큐(Redis)에 넣지 못하면 오류를 그대로 올려 500으로 응답한다 (가입과 달리 이 요청의 목적이 메일 접수 자체라서,
   * 접수되지 않았는데 204로 답하면 사용자가 다시 시도할 이유를 모른다). 어느 이메일이든 같이 실패하므로 가입 여부는 드러나지 않는다.
   * (API 문서에 적어 두었고, 그동안 GET /api/health는 503 redis: down)
   */
  async resendVerifyEmail(email: string): Promise<void> {
    await this.enqueue({ kind: 'VERIFY_EMAIL', email });
  }

  /**
   * 이메일 로그인 (A-3).
   * 실패: 401 INVALID_CREDENTIALS (이메일·비밀번호 불일치), 403 EMAIL_NOT_VERIFIED (미인증)
   */
  async login(dto: LoginDto, client: ClientInfo): Promise<AuthResult> {
    // 이메일별 실패 횟수 제한 (login-attempt.service.ts). 가입 여부와 관계없이 같은 규칙.
    // 한도 확인과 동시에 이 시도를 실패 1회로 먼저 기록한다. 아래 await 동안 같은 이메일로 들어온 요청도
    // 이 시도를 횟수에 넣고 판단하게 하기 위해서다. 비밀번호가 맞으면 아래에서 기록을 지운다.
    // 실패는 (이메일, 접속 IP) 쌍으로 센다: 남이 일부러 틀려도 주인 IP의 로그인은 막히지 않는다 (login-attempt.service.ts)
    const origin = client.ip ?? 'unknown';
    this.attempts.acquire(dto.email, origin);
    let user: User | null;
    let valid: boolean;
    try {
      const found = await this.findActiveByEmail(dto.email);
      // [찾은 계정의 이메일이 입력과 글자 그대로 같을 때만 그 계정으로 본다]
      //   이메일 컬럼은 글자 그대로 비교하는 규칙(utf8mb4_0900_bin)이라 보통은 항상 같다. 비교 규칙과 관계없이
      //   "실패 횟수를 센 키(입력 이메일)와 비밀번호를 확인하는 계정"이 늘 같은 주소가 되도록 한 번 더 확인한다.
      //   다르면 가입하지 않은 이메일과 똑같이 처리한다.
      user = found?.email === dto.email ? found : null;
      // 가입 안 된 이메일·소셜 전용 계정도 가짜 해시로 똑같이 검증한다 (타이밍 공격 방지, password.ts 참고)
      valid = await verifyPassword(user?.passwordHash, dto.password);
    } catch (e) {
      // [비밀번호가 맞는지 판단하기 전에 서버 쪽 오류로 끝나면 미리 센 시도를 되돌린다]
      //   DB 장애·연결 대기 초과 등은 틀린 비밀번호가 아니다. 그대로 두면 장애 동안 다시 시도한 사용자가
      //   장애가 끝난 뒤에도 맞는 비밀번호로 15분 동안 429를 받는다. (login-attempt.service.ts의 release)
      this.attempts.release(dto.email, origin);
      throw e;
    }
    if (!user || !valid) {
      // [5번째 실패: 잠김 안내 + 재설정 메일]
      //   이 실패로 (이메일, IP) 쌍이 잠겼으면 401 대신 429로 잠겼다고 알리고, 계정 주인에게 재설정 메일을 보낸다.
      //   메일은 잠김 창마다 한 번(claimLockMail)이고, 가입한 정상 계정만 받는다(워커가 다시 확인). 응답 문장은 가입 여부와 관계없이 같다
      const lockedMs = this.attempts.lockedFor(dto.email, origin);
      if (lockedMs > 0) {
        if (this.attempts.claimLockMail(dto.email)) {
          this.logger.warn(`로그인 5번 실패로 잠김: ${maskEmail(dto.email)} (${origin})`);
          if (user) {
            await this.enqueue({ kind: 'RESET_PASSWORD', email: dto.email, locked: true }).catch(
              (e: unknown) => this.logger.error(`잠김 재설정 메일 큐 추가 실패: ${String(e)}`),
            );
          }
        }
        throw new AppException('TOO_MANY_REQUESTS', lockedMessage(Math.ceil(lockedMs / 60_000)), [
          { retryAfterSeconds: Math.ceil(lockedMs / 1000) },
        ]);
      }
      throw new AppException('INVALID_CREDENTIALS', '이메일이나 비밀번호가 맞지 않아요.');
    }
    this.attempts.reset(dto.email, origin);
    // 해시 설정이 올라갔으면 지금 맞은 비밀번호로 다시 해시해 둔다 (password.ts needsRehash).
    // 조건부 갱신: 그 사이 비밀번호가 바뀌었으면 덮지 않는다. 실패해도 로그인은 계속한다
    if (user.passwordHash && needsRehash(user.passwordHash)) {
      const fresh = await hashPassword(dto.password);
      await this.prisma.user
        .updateMany({
          where: { id: user.id, passwordHash: user.passwordHash },
          data: { passwordHash: fresh },
        })
        .catch(() => undefined);
    }
    // 비밀번호 확인 "후에" 인증 여부를 본다. 순서가 반대면 비밀번호 없이도 미인증 계정인지 알 수 있다
    if (!user.emailVerifiedAt) {
      throw new AppException(
        'EMAIL_NOT_VERIFIED',
        '이메일 인증이 필요해요. 받은 메일의 링크를 눌러 주세요.',
      );
    }

    return this.startSession(user, client);
  }

  /**
   * 본인 확인이 끝난 사용자의 새 로그인 세션을 시작한다. (마지막 로그인 시각 갱신 + 토큰 발급)
   * 이메일 로그인(login), 소셜 로그인(oauth.service.ts), 비밀번호 변경(user.service.ts)이 같이 쓴다.
   *
   * [본인 확인 때 읽은 사용자 정보가 그대로인지 다시 확인한다]
   *   비밀번호 확인과 세션 발급 사이에 비밀번호 재설정·변경이 끝났다면, 확인에 쓴 정보는 이미 낡은 것이다.
   *   사용자 행을 잠근 뒤 tokenVersion·상태가 확인 시점과 같을 때만 세션을 만든다.
   *   잠금 때문에 재설정이 이 트랜잭션 도중에 끼어들 수 없고, 끝난 뒤에 온 재설정은 여기서 만든 세션까지 폐기한다.
   * 실패: 401 UNAUTHORIZED (확인 이후 계정 정보가 바뀜 → 다시 로그인)
   *
   * [새 기기 로그인 알림]
   *   최근 90일 동안 이 계정이 쓴 적 없는 기기(브라우저 + OS, user-agent.ts)에서 세션이 시작되면 계정 주인에게 알림 메일을 보낸다.
   *   User-Agent 원문이 아니라 브라우저·OS만 비교하는 이유와 한계는 user-agent.ts 참고.
   *   IP는 기준에 넣지 않는다. 모바일·회사·집을 오가면 수시로 바뀌어 알림이 너무 잦아지기 때문이다. (알림 본문에는 적는다)
   *   이 계정의 첫 로그인(가입 직후 등, lastLoginAt이 아직 없음)에는 보내지 않는다.
   *   "첫 로그인"은 90일 기록과 따로 판단한다. 90일 넘게 쓰지 않은 계정은 90일 안 기기 기록이 비어 있지만
   *   첫 로그인이 아니므로, 어떤 기기로 들어와도 새 기기로 보고 알린다.
   */
  async startSession(user: User, client: ClientInfo): Promise<AuthResult> {
    const { current, refresh, newDevice } = await this.prisma.$transaction(async (tx) => {
      await this.tokens.lockUser(tx, user.id);
      const latest = await tx.user.findUniqueOrThrow({ where: { id: user.id } });
      if (
        latest.tokenVersion !== user.tokenVersion ||
        latest.status !== 'ACTIVE' ||
        latest.deletedAt
      ) {
        throw new AppException('UNAUTHORIZED', '계정 정보가 바뀌었어요. 다시 로그인해 주세요.');
      }
      // 새 토큰을 만들기 전에, 최근 이 계정이 쓴 기기 목록을 본다 (groupBy: 같은 User-Agent는 한 줄로)
      // 잠근 뒤 읽은 lastLoginAt이 없으면 이 계정의 첫 로그인이다 (동시에 들어온 다른 첫 로그인은 잠금 뒤에 이 값을 본다)
      const firstLogin = latest.lastLoginAt === null;
      const known = await tx.refreshToken.groupBy({
        by: ['userAgent'],
        where: {
          userId: user.id,
          createdAt: { gte: new Date(Date.now() - KNOWN_DEVICE_WINDOW_MS) },
        },
      });
      const updated = await tx.user.update({
        where: { id: user.id },
        data: { lastLoginAt: new Date() },
      });
      // familyId 없이 발급 → 새 로그인 세션(family) 시작. 같은 트랜잭션 안에서 만든다
      return {
        current: updated,
        refresh: await this.tokens.issueRefresh(user.id, client, undefined, tx),
        newDevice:
          !firstLogin &&
          isNewDevice(
            client.userAgent?.slice(0, USER_AGENT_MAX),
            known.map((k) => k.userAgent),
          ),
      };
    }, SESSION_TX_OPTIONS);
    // 세션이 만들어진(커밋된) 뒤에 알린다
    if (newDevice) this.notify(current, 'NEW_DEVICE_LOGIN', { client });
    return this.issue(current, refresh);
  }

  /** 토큰 재발급 (A-4). 검증·회전·재사용 감지는 token.service.ts가 담당 */
  async refresh(token: string, client: ClientInfo): Promise<AuthResult> {
    const { user, refresh } = await this.tokens.rotate(token, client);
    return this.issue(user, refresh);
  }

  /**
   * 로그아웃 (A-4). refresh 쿠키가 속한 세션과, 이 요청의 Access Token이 속한 세션을 끝낸다. 둘 다 있어도 되고 하나만 있어도 된다.
   * 어느 쪽도 쓸 수 없는 값이면(없음·위조·만료·이미 끝난 세션) 끝낼 것이 없을 뿐 오류로 보지 않는다. (컨트롤러는 항상 204 + 쿠키 삭제)
   *
   * [Access Token 없이도, 무효인 Access Token이어도 쿠키의 세션을 끝내는 이유]
   *   로그아웃은 "이 브라우저에서 내 계정이 더 이상 열리지 않게" 하는 동작이다. 이 브라우저의 진짜 로그인 상태는 refresh 쿠키다
   *   (Access Token은 15분짜리이고, 쿠키만 있으면 언제든 새로 받는다). 다른 곳에서 이 탭의 세션이 끊겼거나 Access Token이 만료된
   *   탭에서 로그아웃을 눌렀을 때 401로 거절하면, 같은 브라우저의 쿠키(다시 로그인한 다른 세션)는 그대로 살아 있어
   *   공용 PC라면 다음 사람이 그 계정으로 계속 들어가게 된다. 쿠키의 원문을 가진 것 자체가 그 세션의 주인이라는 증명이므로
   *   (token.service.ts sessionOfRefresh) 쿠키만으로 그 세션을 끝낸다.
   * [쿠키만 보지 않고 Access Token의 세션도 끝내는 이유]
   *   쿠키가 없으면(지워졌거나 요청에 실리지 않음) 아무것도 끝내지 못하고, 그 기기의 Access Token은 세션이 살아 있어
   *   만료(15분)까지 계속 쓰인다. 같은 브라우저에서 다시 로그인해 쿠키가 다른 세션으로 바뀐 경우(탭 두 개)도, 쿠키의 세션만 끝내면
   *   이 탭의 세션은 남는다. 그래서 유효한(서명이 맞고 만료되지 않은) Access Token이 함께 오면 그 세션도 끝낸다.
   * [두 세션이 다른 계정일 수도 있다]
   *   같은 브라우저의 탭 하나는 A 계정, 쿠키는 나중에 로그인한 B 계정일 수 있다. 계정마다 따로(각자의 사용자 행을 잠근
   *   트랜잭션 하나씩) 끝낸다. 한 트랜잭션에서 두 사용자 행을 잠그지 않으므로 잠금 순서 규칙(사용자 행 → refresh_tokens 행)이 그대로다.
   * [기기 로그아웃(DELETE /me/sessions/:id)과 같은 처리]
   *   같은 revokeSessions로 사용자 행을 잠근 뒤 끝내고(SESSION_TX_OPTIONS), 하나라도 끝냈으면 그 계정의 쓰지 않은 이메일 변경
   *   확인 링크도 무효로 한다. 지금 기기의 세션 ID로 기기 로그아웃을 부른 것과 결과가 같다.
   */
  async logout(input: { refreshToken?: string; accessToken?: string }): Promise<void> {
    const sessions = await Promise.all([
      input.refreshToken ? this.tokens.sessionOfRefresh(input.refreshToken) : null,
      input.accessToken ? this.tokens.sessionOfAccess(input.accessToken) : null,
    ]);
    // 계정별로 끝낼 세션 ID를 모은다 (둘이 같은 세션이면 하나로)
    const byUser = new Map<bigint, Set<string>>();
    for (const s of sessions) {
      if (!s) continue;
      const ids = byUser.get(s.userId) ?? new Set<string>();
      ids.add(s.familyId);
      byUser.set(s.userId, ids);
    }
    for (const [userId, familyIds] of byUser) {
      // 끝낼 세션이 이미 끝났으면(이미 로그아웃됨 등) revokeSessions가 0을 돌려주고 아무것도 바꾸지 않는다
      await this.tokens.revokeSessions(userId, { familyIds: [...familyIds] }, (tx) =>
        this.cancelEmailChange(tx, userId),
      );
    }
  }

  /**
   * 비밀번호 찾기 (A-6): 재설정 링크를 메일로 보낸다.
   * 가입되지 않은 이메일이어도 똑같이 성공으로 응답한다. (명세: 존재 여부와 무관하게 성공)
   * resendVerifyEmail과 같은 이유로 큐에 넣기만 하고, 가입 여부 확인과 발송은 워커가 한다.
   * 큐(Redis)에 넣지 못했을 때 500으로 응답하는 것도 resendVerifyEmail과 같다.
   */
  async forgotPassword(email: string): Promise<void> {
    await this.enqueue({ kind: 'RESET_PASSWORD', email });
  }

  /**
   * 계정 메일 작업 처리. 워커(auth-mail.worker.ts)가 호출한다.
   * 정상 계정이 아니거나(가입 안 됨·탈퇴·정지), 이미 인증된 계정의 인증 메일이면 보내지 않고 끝낸다.
   * 메일 발송에 실패하면 예외를 그대로 던져 워커가 다시 시도하게 한다.
   * (다시 시도할 때 토큰을 새로 발급하면서 앞서 만든 토큰은 무효가 되므로, 살아 있는 링크는 늘 하나다)
   *
   * [받는 주소별 발송 간격 (ACCOUNT_MAIL_* 상수)]
   *   인증·재설정 메일은 같은 목적의 최근 발송 기록을 보고 너무 잦으면 보내지 않는다 (recentlySent).
   *   retry: 같은 작업의 재시도(앞 시도가 토큰을 만든 뒤 발송에 실패했을 수 있음)면 간격을 보지 않는다.
   *   간격을 보면 방금 그 작업이 만든 토큰 때문에 건너뛰어, 메일이 한 통도 가지 않게 되기 때문이다.
   */
  async deliverAccountMail(job: AuthMailJobData, opts: { retry?: boolean } = {}): Promise<void> {
    if (job.kind === 'CHANGE_EMAIL') return this.deliverChangeEmail(job);
    if (job.kind === 'SECURITY_NOTICE') return this.deliverSecurityNotice(job);

    const { kind, email } = job;
    const found = await this.findActiveByEmail(email);
    if (!found) return;

    // [사용자 행을 잠근 뒤 주소가 그대로인지 다시 보고 토큰을 만든다]
    //   위에서 사용자를 찾은 뒤 토큰을 만들기 전에 이메일 주소 변경 확인(confirmEmailChange)이 끝났을 수 있다.
    //   그대로 토큰을 만들면, 변경 확인이 무효로 한 "이전 주소로 나가는 링크"가 변경 뒤에 새로 생겨 이전 주소로 나간다.
    //   변경 확인과 같은 잠금 안에서 확인하므로 둘 중 하나만 일어난다:
    //     변경이 먼저 끝남 → 여기서 주소가 달라진 것을 보고 보내지 않는다
    //     토큰이 먼저 커밋됨 → 변경 확인이 쓰지 않은 링크를 모두 무효로 할 때 이 토큰도 무효가 된다
    // 트랜잭션은 READ COMMITTED(SESSION_TX_OPTIONS)로 연다. 이유는 issueEmailToken의 [격리 수준] 주석.
    const token = await this.prisma.$transaction(async (tx) => {
      await this.tokens.lockUser(tx, found.id);
      const user = await tx.user.findUniqueOrThrow({ where: { id: found.id } });
      if (user.email !== email || user.status !== 'ACTIVE' || user.deletedAt) return null;
      if (kind === 'VERIFY_EMAIL' && user.emailVerifiedAt) return null;
      // 발송 간격 확인도 잠금 안에서 한다. 같은 주소의 작업 여러 개가 동시에 처리돼도 차례로 앞 작업의 기록을 본다
      if (!opts.retry && (await this.recentlySent(tx, user.id, kind))) return null;
      const ttlMs = kind === 'VERIFY_EMAIL' ? VERIFY_EMAIL_TTL_MS : RESET_PASSWORD_TTL_MS;
      return this.issueEmailToken(user.id, kind, ttlMs, undefined, tx);
    }, SESSION_TX_OPTIONS);
    if (!token) return;

    // 메일은 토큰이 커밋된 뒤에, 잠금 안에서 확인한 주소(= email)로 보낸다
    try {
      await this.mail.send({
        to: email,
        ...(kind === 'VERIFY_EMAIL'
          ? {
              subject: '[Scenarié] 이메일 인증',
              // 남이 이 주소로 먼저 가입했을 수 있다(선점 가입). 모르는 가입이면 누르지 않게 안내한다 (oauth.service.ts [비밀번호가 있는 인증된 계정...])
              text: `아래 링크를 눌러 이메일 인증을 완료해 주세요.\n${this.webUrl('/verify-email', token)}\n\n가입하지 않았다면 이 메일을 무시해 주세요.`,
            }
          : {
              subject: job.locked ? '[Scenarié] 로그인이 잠겼어요' : '[Scenarié] 비밀번호 재설정',
              text: job.locked
                ? `로그인을 5번 실패해서 잠겼어요. 본인이 맞다면 비밀번호를 새로 정해 주세요.\n${this.webUrl('/reset-password', token)}\n\n링크는 30분 동안 쓸 수 있어요. 본인이 시도한 게 아니라면 비밀번호를 바꾸는 게 안전해요.`
                : `아래 링크에서 30분 안에 새 비밀번호를 정해 주세요.\n${this.webUrl('/reset-password', token)}`,
            }),
      });
    } catch (err) {
      // [보내지 못한 토큰은 지운다]
      //   발송 기록은 email_tokens 행이다 (recentlySent). 남겨 두면 메일 서버 장애 때 재시도만으로 시간당 한도가 차서,
      //   한 통도 받지 못한 사용자가 복구 뒤에도 재발송을 받지 못한다. 미인증 사용자는 그동안 로그인할 수 없다.
      //   지우는 데 실패해도 원래 오류로 재시도하게 둔다 (행은 한도 계산에 남을 뿐이고 만료 뒤 정리된다)
      await this.discardUnsentToken(found.id, token).catch((e: unknown) =>
        this.logger.error(`보내지 못한 메일 토큰 삭제 실패: ${String(e)}`),
      );
      throw err;
    }
  }

  /** 발송에 실패한 토큰을 지운다. 토큰을 바꾸는 다른 작업과 같은 순서(사용자 행 → email_tokens 행)로 잠근다 */
  private async discardUnsentToken(userId: bigint, token: string): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      await this.tokens.lockUser(tx, userId);
      await tx.emailToken.deleteMany({ where: { tokenHash: sha256(token) } });
    }, SESSION_TX_OPTIONS);
  }

  /**
   * 이메일 변경 확인 메일 (워커). 받는 사람은 새 주소다.
   * 다음 경우에는 보내지 않는다. (확인 때도 계정 상태·주소 중복은 다시 검사한다)
   *   - 요청 뒤에 계정이 정지·탈퇴됐거나 새 주소를 다른 계정이 쓰게 됨
   *   - 요청 뒤에 비밀번호 변경·재설정·설정 등으로 tokenVersion이 바뀜, 또는 요청한 세션이 로그아웃됨
   *     그런 정리는 쓰지 않은 이메일 변경 링크를 무효로 한다(cancelEmailChange). 큐에서 기다리던 작업이 정리 뒤에
   *     링크를 새로 만들면 그 정리가 소용없어지므로, 요청 당시의 상태가 그대로일 때만 보낸다.
   *   - 요청 뒤에 이메일 변경 세대 번호(users.email_change_seq)가 바뀜: 그 요청이 취소됐거나 더 새 요청이 있다.
   *   (비교할 값 ver·sid·seq는 요청할 때 작업에 늘 담긴다: requestEmailChange)
   *
   * [세대 번호가 필요한 이유]
   *   tokenVersion과 요청한 세션만 보면 "요청하지 않은 다른 기기의 로그아웃"을 알 수 없다. 기기 로그아웃은 어느 기기에서 요청한
   *   변경이든 취소하지만(cancelEmailChange) tokenVersion은 올리지 않는다(남겨 둘 기기까지 끊지 않으려고, token.service.ts revokeSessions).
   *   그래서 첫 발송이 실패해 작업이 다시 시도되는 사이 다른 기기를 로그아웃시키면, 지금 DB에 있는 링크는 무효가 되지만
   *   다시 시도한 작업이 요청한 기기가 살아 있는 것을 보고 링크를 새로 만들어 취소된 요청이 되살아난다.
   *   취소마다 세대 번호를 올리고, 작업에는 요청 때의 번호를 담아 같을 때만 보내면 어떤 취소 뒤에도 그 요청의 링크가 다시 생기지 않는다.
   *   새 요청도 번호를 올리므로, 큐에서 늦게 처리된 이전 요청의 작업이 새 요청의 링크를 무효로 하고 이전 주소의 링크를 보내는 일도 없다.
   *
   * 확인·발급을 사용자 행 잠금 안에서 하는 이유는 deliverAccountMail 주석과 같다. 세대 번호를 올리는 쪽도 모두 같은
   * 사용자 행 잠금 안에서 올리므로, 이 확인과 링크 발급 사이에 취소가 끼어들 수 없다 (먼저 커밋된 취소는 여기서 보이고,
   * 나중 취소는 여기서 만든 링크까지 무효로 한다).
   */
  private async deliverChangeEmail(
    job: Extract<AuthMailJobData, { kind: 'CHANGE_EMAIL' }>,
  ): Promise<void> {
    const { newEmail } = job;
    const found = await this.findActiveByPublicId(job.userId);
    if (!found) return;

    // READ COMMITTED로 연다 (issueEmailToken의 [격리 수준] 주석). 아래 세션 확인(familyIsActive)도 잠근 뒤 문장마다
    // 가장 최근에 커밋된 상태를 보므로, 사용자 행 잠금을 기다리는 사이 끝난 로그아웃을 놓치지 않는다.
    const token = await this.prisma.$transaction(async (tx) => {
      await this.tokens.lockUser(tx, found.id);
      const user = await tx.user.findUniqueOrThrow({ where: { id: found.id } });
      if (user.status !== 'ACTIVE' || user.deletedAt || user.email === newEmail) return null;
      // 요청 뒤 취소·새 요청이 있었으면 보내지 않는다 (위 [세대 번호가 필요한 이유])
      if (user.emailChangeSeq !== job.seq) return null;
      if (user.tokenVersion !== job.ver) return null;
      if (!(await this.tokens.familyIsActive(job.sid, new Date(), tx, user.id))) return null;
      if (await tx.user.findUnique({ where: { email: newEmail }, select: { id: true } })) {
        return null;
      }
      return this.issueEmailToken(user.id, 'CHANGE_EMAIL', CHANGE_EMAIL_TTL_MS, newEmail, tx);
    }, SESSION_TX_OPTIONS);
    if (!token) return;

    await this.mail.send({
      to: newEmail,
      subject: '[Scenarié] 이메일 주소 변경 확인',
      text:
        `Scenarié 계정의 로그인 이메일을 이 주소로 바꾸려면 1시간 안에 아래 링크를 눌러 주세요.\n` +
        `${this.webUrl('/confirm-email-change', token)}\n\n` +
        `직접 요청하지 않았다면 이 메일은 무시해도 돼요. 링크를 누르지 않으면 아무것도 바뀌지 않아요.`,
    });
  }

  /**
   * 보안 알림 메일 (워커). 받는 사람은 지금 계정의 이메일, 이메일 변경 알림만 이전 주소.
   * 그 사이 탈퇴·정지된 계정이면 보내지 않는다.
   */
  private async deliverSecurityNotice(
    job: Extract<AuthMailJobData, { kind: 'SECURITY_NOTICE' }>,
  ): Promise<void> {
    const user = await this.findActiveByPublicId(job.userId);
    if (!user) return;
    const { subject, text } = buildSecurityNotice(job.notice, {
      occurredAt: new Date(job.occurredAt),
      device: job.device,
      ip: job.ip,
      newEmail: job.notice === 'EMAIL_CHANGED' ? user.email : undefined,
    });
    await this.mail.send({ to: job.previousEmail ?? user.email, subject, text });
  }

  /**
   * 비밀번호 재설정 (A-6). 성공하면 모든 기기에서 로그아웃된다.
   * 실패: 400 INVALID_TOKEN (없음·만료·이미 사용·계정 상태 변경)
   *
   * [이미 쓴 링크를 다시 보낸 경우: 400이지만 안내 문구를 나눈다]
   *   응답이 늦어 다시 누르거나 새로고침하면, 첫 요청이 이미 비밀번호를 바꾼 뒤 같은 링크가 다시 온다.
   *   인증·이메일 변경 확인과 달리 성공(204)으로 답할 수 없다: 이번 요청의 새 비밀번호가 첫 요청의 것과 같은지 알 수 없어서,
   *   204를 주면 사용자는 이번에 입력한 비밀번호로 바뀐 줄 안다 (비밀번호 원문은 저장하지 않으므로 비교할 수도 없다).
   *   그래서 400 INVALID_TOKEN은 그대로 두고, 링크가 있고 이미 사용 처리된 경우에만 "이미 사용한 링크이니 바뀐 비밀번호로
   *   로그인하라"는 문구를 쓴다 (linkAlreadyUsed). 없는 링크·만료된 링크는 지금 문구 그대로다.
   *   used_at은 실제 사용과 무효화(새 링크 발급, 비밀번호 변경·설정, 이메일 변경 확인)를 구분하지 않는다. 어느 경우든
   *   이 링크로는 더 할 수 있는 일이 없고, 비밀번호가 바뀌었을 수 있다는 안내가 틀리지 않는다 (아니면 새 링크를 받으면 된다).
   */
  async resetPassword(dto: ResetPasswordDto): Promise<void> {
    const found = await this.findEmailToken(dto.token, 'RESET_PASSWORD');
    if (found.usedAt) throw linkAlreadyUsed();
    if (found.expiresAt <= new Date()) throw invalidToken();
    const { id: tokenId, userId } = found;
    // 해시는 느리므로(argon2) 잠금을 잡기 전에 만든다
    const passwordHash = await hashPassword(dto.newPassword);

    const user = await this.prisma.$transaction(async (tx) => {
      // 진행 중인 로그인·토큰 회전이 끝나기를 기다린 뒤 바꾼다 (token.service.ts의 lockUser)
      await this.tokens.lockUser(tx, userId);
      // [링크 사용 처리를 잠근 뒤에 한다]
      //   이 링크는 요청 당시 이메일 주소로 나갔다. 그 사이 이메일 변경 확인이 먼저 커밋됐으면, 그쪽이 쓰지 않은 링크를 모두
      //   무효로 했으므로 여기서 400이 된다. 이전 주소로 받은 링크가 바뀐 계정의 비밀번호를 바꾸지 못한다 (consumeEmailToken 주석)
      //   비밀번호 변경·설정도 같은 잠금 안에서 그 전에 만들어진 재설정 링크를 무효로 한다(cancelLinksOnPasswordChange).
      //   그래서 비밀번호를 바꾼 뒤에는 그 전에 받은 링크로 비밀번호를 다시 덮어쓸 수 없다 (여기서는 tokenVersion을 보지 않으므로
      //   링크 자체를 무효로 하는 것으로 막는다). 오류는 이미 쓴 링크와 같은 400 INVALID_TOKEN이다.
      //   위에서 읽은 뒤 잠금을 기다리는 사이 사용 처리된 경우(같은 링크를 거의 동시에 두 번 보냄 등)도 위와 같은 문구로 답한다.
      if (!(await this.consumeEmailToken(tx, tokenId, 'RESET_PASSWORD'))) {
        throw (await this.emailTokenUsed(tx, tokenId)) ? linkAlreadyUsed() : invalidToken();
      }
      const user = await tx.user.findUniqueOrThrow({ where: { id: userId } });
      // [잠근 뒤 계정 상태를 확인한다]
      //   그 사이 같은 계정의 탈퇴가 먼저 커밋됐으면, 여기서 그대로 바꿀 경우 탈퇴가 지운 비밀번호가 탈퇴한 계정에 다시 저장된다.
      //   탈퇴·정지된 계정이면 아무것도 바꾸지 않고 링크가 무효인 것으로 응답한다.
      //   (이메일 변경 확인 confirmEmailChange, 메일 발송 deliverAccountMail과 같은 기준)
      if (user.status !== 'ACTIVE' || user.deletedAt) throw invalidToken();
      // 미인증 계정에 붙어 있던 소셜 연결은 "이메일 주인이 아닌 사람"이 만들었을 수 있다.
      // (예: 이메일이 미인증인 구글 계정으로 남의 이메일을 써서 만든 계정)
      // 메일 링크로 소유를 증명한 지금 정리한다. 새 비밀번호가 생기므로 로그인 수단은 남는다.
      if (!user.emailVerifiedAt) await tx.authProvider.deleteMany({ where: { userId } });

      await tx.user.update({
        where: { id: userId },
        data: {
          passwordHash,
          // 메일 링크를 눌러서 왔다는 것 자체가 이메일 소유 증명이므로, 미인증 상태였다면 인증 처리한다
          emailVerifiedAt: user.emailVerifiedAt ?? new Date(),
          // 이미 발급된 Access Token도 즉시 무효화 (jwt-auth.guard.ts에서 버전 비교)
          tokenVersion: { increment: 1 },
          // 아래에서 진행 중인 이메일 변경 링크를 무효로 하므로, 큐에서 기다리던 그 요청의 확인 메일도 보내지 않게 한다
          // (deliverChangeEmail [세대 번호가 필요한 이유])
          emailChangeSeq: { increment: 1 },
        },
      });
      // 비밀번호를 바꾸는 이유가 "계정이 털린 것 같아서"일 수 있으므로 기존 세션을 전부 끊는다
      await this.tokens.revokeAllForUser(userId, tx);
      // 같은 이유로 아직 쓰지 않은 다른 메일 링크(이메일 변경 확인 등)도 모두 무효로 한다.
      // 재설정 전에 만들어진 링크로 재설정 뒤에 로그인 아이디가 바뀌지 않게 한다. (이메일 변경 확인과 같은 규칙)
      await tx.emailToken.updateMany({
        where: { userId, usedAt: null },
        data: { usedAt: new Date() },
      });
      return user;
    }, SESSION_TX_OPTIONS);
    // 메일로 본인임을 증명했으므로, 실패 횟수 제한에 걸려 있었다면 바로 새 비밀번호로 로그인할 수 있게 한다
    this.attempts.reset(user.email);
    this.notify(user, 'PASSWORD_RESET');
  }

  /**
   * 이메일 주소 변경 요청: 새 주소로 확인 링크를 보낸다. (본인 확인은 호출하는 쪽 user.service.ts의 requestEmailChange가 끝냈다)
   * 큐에 넣기만 하고, 토큰 발급·발송은 워커가 한다 (deliverAccountMail). 큐에 넣지 못하면 오류가 그대로 나간다(500).
   * 확인 링크가 오지 않으면 다시 요청해야 하므로, 가입 메일과 달리 실패를 숨기지 않는다.
   * 지금의 tokenVersion과 요청한 세션(sessionId)을 작업에 같이 담는다. 발송 전에 계정이 정리됐으면 보내지 않기 위해서다 (deliverChangeEmail).
   *
   * [이메일 변경 세대 번호를 올리고 그 값을 작업에 담는다]
   *   발송할 때 번호가 그대로여야 보낸다 (deliverChangeEmail [세대 번호가 필요한 이유]). 이 요청 뒤의 취소(기기 로그아웃 등)나
   *   더 새 요청은 번호를 다시 올리므로, 큐에서 기다리거나 다시 시도하는 이 작업은 그 뒤로 링크를 만들지 못한다.
   *   올리기는 사용자 행을 잠근(lockUser) 짧은 트랜잭션에서 한다. 취소·발송과 같은 잠금이라, 이 번호를 읽은 뒤 커밋 전에
   *   다른 취소가 끼어들어 같은 번호를 보게 되는 일이 없다 (잠금 순서: 사용자 행만 잡는다).
   *   작업은 커밋된 뒤에 넣는다. 커밋 전에 넣으면 워커가 아직 올라가지 않은 번호를 보고 건너뛸 수 있다.
   *   큐에 넣지 못하면(500) 번호만 올라간 채 남는다. 그 사이 큐에서 기다리던 이전 요청의 작업은 보내지 않게 되지만,
   *   이미 받은 이전 링크는 그대로 동작하고, 사용자는 실패 응답을 받았으므로 다시 요청한다.
   */
  async requestEmailChange(
    user: Pick<User, 'id' | 'publicId' | 'tokenVersion'>,
    newEmail: string,
    sessionId: string,
  ): Promise<void> {
    const seq = await this.prisma.$transaction(async (tx) => {
      await this.tokens.lockUser(tx, user.id);
      const updated = await tx.user.update({
        where: { id: user.id },
        data: { emailChangeSeq: { increment: 1 } },
        select: { emailChangeSeq: true },
      });
      return updated.emailChangeSeq;
    }, SESSION_TX_OPTIONS);
    await this.enqueue({
      kind: 'CHANGE_EMAIL',
      userId: user.publicId,
      newEmail,
      ver: user.tokenVersion,
      sid: sessionId,
      seq,
    });
  }

  /**
   * 쓰지 않은 이메일 변경 확인 링크를 모두 무효로 한다.
   * 계정을 정리하는 트랜잭션(기기 로그아웃 session.service.ts) 안에서,
   * 사용자 행을 잠근 뒤에 부른다. 같은 잠금을 쓰는 확인 메일 발송(deliverChangeEmail)·확인(confirmEmailChange)과
   * 순서가 섞이지 않게 하기 위해서다. (비밀번호 재설정과 이메일 변경 확인은 목적과 관계없이 쓰지 않은 링크를 모두 무효로 하고,
   * 비밀번호 변경·설정은 재설정 링크까지 함께 무효로 한다 → cancelLinksOnPasswordChange)
   *
   * [이메일 변경 세대 번호도 올린다]
   *   지금 DB에 있는 링크만 무효로 하면, 첫 발송이 실패해 큐에서 다시 시도를 기다리는 작업이 이 뒤에 링크를 새로 만든다
   *   (요청한 기기가 아직 로그인돼 있고 tokenVersion도 그대로라서). 번호를 올리면 그 작업은 요청 때의 번호와 달라 보내지 않는다
   *   (deliverChangeEmail [세대 번호가 필요한 이유]). tokenVersion은 올리지 않는다: 올리면 남겨 둘 기기까지 로그아웃된다.
   */
  async cancelEmailChange(db: Db, userId: bigint): Promise<void> {
    await db.emailToken.updateMany({
      where: { userId, purpose: 'CHANGE_EMAIL', usedAt: null },
      data: { usedAt: new Date() },
    });
    await this.bumpEmailChangeSeq(db, userId);
  }

  /**
   * 이메일 변경 세대 번호(users.email_change_seq)를 1 올린다 → 큐에서 기다리거나 다시 시도하는 이전 요청의 확인 메일 작업은
   * 링크를 만들지 않는다 (deliverChangeEmail). 사용자 행을 잠근(lockUser) 트랜잭션 안에서 부른다. 이미 잠근 행을 바꾸므로
   * 새 잠금이 생기지 않는다. (비밀번호 재설정·이메일 변경 확인·탈퇴는 사용자 행을 바꾸는 쿼리에 같은 증가를 함께 넣는다)
   */
  private async bumpEmailChangeSeq(db: Db, userId: bigint): Promise<void> {
    await db.user.update({ where: { id: userId }, data: { emailChangeSeq: { increment: 1 } } });
  }

  /**
   * 비밀번호를 바꾸거나 처음 정할 때(user.service.ts의 changePassword·setPassword), 쓰지 않은 비밀번호 재설정 링크와
   * 이메일 변경 확인 링크를 모두 무효로 한다. 사용자 행을 잠근(lockUser) 같은 트랜잭션 안에서 부른다.
   *
   * [재설정 링크도 무효로 하는 이유]
   *   재설정 링크는 "현재 비밀번호 없이 비밀번호를 새로 정할 수 있는" 수단이라, 비밀번호와 같은 무게의 로그인 수단이다.
   *   비밀번호를 바꾸는 이유는 대개 "지금 비밀번호(또는 계정에 들어갈 수단)가 다른 사람 손에 갔을 수 있어서"다.
   *   그 전에 만들어진 재설정 링크가 살아 있으면, 그 링크를 가진 사람은 비밀번호 변경·다른 기기 로그아웃이 끝난 뒤에도
   *   비밀번호를 다시 정해 계정에 들어올 수 있다. 재설정(resetPassword)은 링크의 사용·만료만 확인하고 tokenVersion은 보지 않으므로
   *   (메일 링크는 로그인 세션과 관계없이 만들어지므로), tokenVersion을 올리는 것만으로는 막히지 않는다. 그래서 여기서 직접 무효로 한다.
   *   계정 주인이 다시 재설정해야 하면 비밀번호 찾기로 새 링크를 받으면 된다 (새 링크는 지금 이메일 주소로만 나간다).
   * [이메일 인증 링크(VERIFY_EMAIL)는 남기는 이유]
   *   인증 링크는 "이 이메일을 받는 사람이 맞다"는 것만 확인하고, 그것만으로 로그인 수단을 만들거나 바꾸지 않는다
   *   (verifyEmail은 로그인 세션을 만들지 않고, 미인증 계정이었다면 오히려 그동안의 연결·세션을 정리한다).
   *   비밀번호 변경은 이메일 주소를 바꾸지 않으므로 링크를 받는 사람도 그대로다. 무효로 하면 다시 받아야 하는 번거로움만 생긴다.
   *
   * [메일 링크 무효화 기준] (이 파일 상단 [이메일 토큰]의 정리 규칙을 한곳에 모은 것)
   *   비밀번호 재설정·이메일 변경 확인 : 쓰지 않은 링크 모두 (이메일 소유가 새로 확인되거나 로그인 아이디가 바뀜)
   *   비밀번호 변경·설정                : 재설정 + 이메일 변경 링크 (이 함수)
   *   기기 로그아웃                      : 이메일 변경 링크만 (cancelEmailChange. 변경은 로그인한 기기에서 요청한 것이라 기기 정리와 묶는다.
   *                                       재설정 링크는 기기가 아니라 메일함으로 받은 것이고, 비밀번호는 그대로이므로 남긴다)
   *   회원 탈퇴                          : 모두 삭제 (user.service.ts withdrawInTx)
   */
  async cancelLinksOnPasswordChange(db: Db, userId: bigint): Promise<void> {
    await db.emailToken.updateMany({
      where: { userId, purpose: { in: ['RESET_PASSWORD', 'CHANGE_EMAIL'] }, usedAt: null },
      data: { usedAt: new Date() },
    });
    // 이메일 변경을 취소하는 다른 정리와 같이 세대 번호도 올린다 (cancelEmailChange [이메일 변경 세대 번호도 올린다]).
    // 비밀번호 변경·설정은 tokenVersion도 올려 이전 작업이 이미 걸러지지만, 취소 기준을 한 가지(세대 번호)로 맞춰 둔다
    await this.bumpEmailChangeSeq(db, userId);
  }

  /**
   * 이메일 주소 변경 확인: 새 주소로 간 링크의 token으로 실제로 바꾼다.
   * 실패: 400 INVALID_TOKEN (없음·만료·이미 사용·계정 상태 변경), 409 EMAIL_ALREADY_EXISTS (그 사이 다른 계정이 그 주소를 씀)
   *
   * [한 트랜잭션에서, 사용자 행을 잠근 뒤 처리]
   *   토큰 사용 처리 → 중복 재확인 → 변경을 같은 트랜잭션에서 한다. 중간에 실패하면(409 등) 토큰도 사용되지 않은 상태로 돌아간다.
   *   요청 시점에 확인한 "새 주소를 아무도 안 씀"은 링크를 누를 때쯤엔 바뀌었을 수 있어서 여기서 다시 확인한다.
   *   그 사이 같은 주소로 가입이 동시에 일어나도 users.email의 unique 제약이 한쪽을 막는다 (P2002 → 409).
   * [바뀐 뒤 처리]
   *   - emailVerifiedAt: 새 주소의 링크를 눌렀다는 것이 새 주소 소유 증명이므로 지금 시각으로 바꾼다.
   *   - 아직 쓰지 않은 다른 메일 링크(비밀번호 재설정·인증·다른 변경 요청)는 모두 무효로 한다.
   *     이전 주소로 나간 재설정 링크가 살아 있으면, 이전 주소를 쓰게 된 다른 사람(예: 퇴사한 회사의 메일 관리자)이 비밀번호를 바꿀 수 있다.
   *   - 모든 기기 로그아웃 + tokenVersion 증가: 로그인 아이디가 바뀌었으므로 모든 기기에서 새 주소로 다시 로그인하게 한다.
   *     계정 소유가 바뀌는 다른 작업(비밀번호 재설정)과 같은 규칙이다. 링크는 로그인하지 않은 기기(메일 앱)에서도 누를 수 있어서
   *     "지금 기기"를 알 수 없으므로 비밀번호 변경처럼 지금 기기만 남기지는 않는다.
   *   - 이전 주소로 변경 알림을 보낸다 (새 주소는 일부 가림, security-notice.ts).
   * [구글 연결과의 관계]
   *   연결된 구글 계정은 구글 쪽 고유 ID로 연결돼 있어 이메일이 바뀌어도 그대로 로그인된다 (oauth.service.ts 1)).
   *   "같은 인증 이메일이면 자동 연결" 규칙은 로그인 시점의 우리 이메일을 기준으로 하므로, 이후로는 새 주소가 기준이 된다.
   *   새 주소는 이 링크로 소유가 확인됐으므로 그 주소를 인증한 구글 계정이 자동 연결되어도 같은 사람이다.
   *   확인 전(요청만 한 상태)에는 users.email이 바뀌지 않으므로 새 주소로 자동 연결되지 않는다.
   */
  async confirmEmailChange(token: string): Promise<void> {
    const found = await this.findEmailToken(token, 'CHANGE_EMAIL');
    if (!found.newEmail) throw invalidToken();
    const newEmail = found.newEmail;
    // [이미 쓴 링크를 다시 보낸 경우: 계정 이메일이 이미 그 주소면 204]
    //   메일 앱이 링크를 두 번 열거나 응답이 늦어 다시 누르면, 첫 요청이 이미 주소를 바꾼 뒤 같은 링크가 다시 온다.
    //   이 링크의 목적(로그인 이메일 = 링크의 새 주소)이 이미 이루어져 있으면 아무것도 바꾸지 않고 성공(204)으로 답한다.
    //   (인증 링크 verifyEmail과 같은 규칙. 상태를 바꾸지 않으므로 로그아웃·알림 메일도 다시 하지 않는다)
    //   계정 이메일이 그 주소가 아니면(다른 정리로 무효가 된 링크, 그 뒤 다시 다른 주소로 바꿈 등) 지금처럼 400이다.
    if (found.usedAt) {
      if (await this.hasActiveEmail(found.userId, newEmail)) return;
      throw invalidToken();
    }
    if (found.expiresAt <= new Date()) throw invalidToken();

    const { previous, updated } = await this.prisma.$transaction(async (tx) => {
      // 진행 중인 로그인·토큰 회전이 끝나기를 기다린 뒤 바꾼다 (token.service.ts의 lockUser)
      await this.tokens.lockUser(tx, found.userId);
      const now = new Date();
      // 검사와 사용 처리를 한 쿼리로 (consumeEmailToken). 같은 링크를 동시에 눌러도 한 번만 통과한다
      const consumed = await this.consumeEmailToken(tx, found.id, 'CHANGE_EMAIL');

      const user = await tx.user.findUniqueOrThrow({ where: { id: found.userId } });
      // 요청 뒤에 정지·탈퇴된 계정
      if (user.status !== 'ACTIVE' || user.deletedAt) throw invalidToken();
      if (!consumed) {
        // 위에서 읽은 뒤 잠금을 기다리는 사이 같은 링크가 먼저 사용 처리됨 (같은 링크를 거의 동시에 두 번 보냄).
        // 잠근 뒤에 읽은 값이라 앞 요청이 바꾼 주소가 보인다. 위 [이미 쓴 링크를 다시 보낸 경우]와 같은 기준으로 답한다
        if (user.email === newEmail && (await this.emailTokenUsed(tx, found.id))) {
          return { previous: null, updated: user };
        }
        throw invalidToken();
      }
      const owner = await tx.user.findUnique({ where: { email: newEmail }, select: { id: true } });
      if (owner && owner.id !== user.id) throw emailTaken();
      // 이미 바뀐 상태(같은 주소로 두 번 요청해 두 링크가 모두 살아 있던 경우 등)면 할 일이 없다
      if (owner) return { previous: null, updated: user };

      let changed: User;
      try {
        changed = await tx.user.update({
          where: { id: user.id },
          // 다른 변경 요청의 링크도 아래에서 모두 무효로 하므로, 큐에 남은 그 요청들의 확인 메일도 보내지 않게 세대 번호를 올린다
          data: {
            email: newEmail,
            emailVerifiedAt: now,
            tokenVersion: { increment: 1 },
            emailChangeSeq: { increment: 1 },
          },
        });
      } catch (e) {
        // 그 사이 같은 주소로 가입이 먼저 끝남 (unique 제약 위반)
        if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
          throw emailTaken();
        }
        throw e;
      }
      await tx.emailToken.updateMany({
        where: { userId: user.id, usedAt: null },
        data: { usedAt: now },
      });
      // 나에게 온 대기 중 UID 초대는 옛 주소에 묶여 있어 더는 수락할 수 없다 (invitation-rules.ts isInvitationRecipient).
      // 쓸 수 없는 초대가 알림에 남지 않게 취소한다. 초대한 쪽은 다시 UID로 초대하면 새 주소로 보낼 수 있다
      // 만료된 초대는 EXPIRED 이력을 그대로 두고, 취소한 초대마다 활동 기록을 남긴다 (invitation-cleanup.service.ts revokeReceivedBy)
      await this.invitationCleanup.revokeReceivedBy(tx, {
        inviteeId: user.id,
        reason: 'invitee_email_changed',
      });
      await this.tokens.revokeAllForUser(user.id, tx);
      return { previous: user.email, updated: changed };
    }, SESSION_TX_OPTIONS);
    if (previous) this.notify(updated, 'EMAIL_CHANGED', { previousEmail: previous });
  }

  /**
   * 보안 알림 메일 요청. 원래 작업이 끝난(커밋된) 뒤에 부른다.
   * 큐에 넣는 것을 기다리지 않고, 실패해도 로그만 남긴다. (알림 때문에 원래 요청이 실패·지연되지 않게)
   * 받는 주소·문구는 워커가 정한다 (deliverAccountMail, security-notice.ts).
   */
  notify(
    user: Pick<User, 'publicId'>,
    notice: SecurityNoticeKind,
    detail: NoticeDetail = {},
  ): void {
    const { client, previousEmail } = detail;
    this.enqueue({
      kind: 'SECURITY_NOTICE',
      notice,
      userId: user.publicId,
      occurredAt: new Date().toISOString(),
      device: client ? describeDevice(client.userAgent) : undefined,
      ip: client?.ip,
      previousEmail,
    }).catch((e: unknown) =>
      this.logger.error(`보안 알림 메일(${notice})을 큐에 넣지 못했습니다: ${String(e)}`),
    );
  }

  // ---------- 내부 함수 ----------

  /** Access Token을 만들어 로그인 결과 모양으로 묶는다. Access Token에는 이 refresh의 세션 ID(sid)를 담는다 */
  private async issue(user: User, refresh: IssuedRefresh): Promise<AuthResult> {
    return {
      accessToken: await this.tokens.signAccess(user, refresh.familyId),
      user: toPublicUser(user),
      refresh,
    };
  }

  /** 정상(ACTIVE) 상태이고 탈퇴하지 않은 사용자만 찾는다 */
  private findActiveByEmail(email: string): Promise<User | null> {
    return this.prisma.user.findFirst({ where: { email, status: 'ACTIVE', deletedAt: null } });
  }

  /** 정상 상태의 사용자를 공개 ID로 찾는다 (메일 작업에는 내부 PK 대신 공개 ID를 담는다) */
  private findActiveByPublicId(publicId: string): Promise<User | null> {
    return this.prisma.user.findFirst({ where: { publicId, status: 'ACTIVE', deletedAt: null } });
  }

  /** 계정 메일 작업을 큐에 넣는다. 실제 발송은 워커가 한다 (core/infra/queue/queues.ts의 AUTH_MAIL_QUEUE) */
  private async enqueue(data: AuthMailJobData): Promise<void> {
    await this.mailQueue.add(data.kind, data, AUTH_MAIL_JOB_OPTIONS);
  }

  /**
   * 이메일 토큰 발급. 같은 목적으로 전에 보낸 링크는 무효화한다.
   * (재발송을 여러 번 눌러도 마지막 메일의 링크만 동작)
   * tx: 사용자 행을 잠근 호출한 쪽의 트랜잭션 (deliverAccountMail, deliverChangeEmail).
   *     두 쿼리가 같은 트랜잭션에서 실행돼, 하나라도 실패하면 둘 다 취소된다.
   *
   * [격리 수준: 호출하는 쪽 트랜잭션을 READ COMMITTED(SESSION_TX_OPTIONS)로 연다]
   *   MySQL 기본 격리 수준(REPEATABLE READ)에서는 아래 "user_id = ? AND purpose = ? 인 행 무효화"가 (user_id, purpose) 인덱스를
   *   범위로 훑으면서, 찾은 행뿐 아니라 그 범위 바로 다음의 빈 구간(gap)까지 잠근다. 메일 토큰이 아직 없는 사용자(갓 가입한 계정)면
   *   찾은 행이 없어 "인덱스 끝 쪽 빈 구간"만 잠그는데, 비슷한 때 가입한 다른 사용자들은 사용자 ID가 이어져 있어 같은 빈 구간을 잠근다.
   *   빈 구간 잠금끼리는 서로 막지 않지만, 이어지는 INSERT(새 토큰)는 그 빈 구간에 끼워 넣기 잠금을 얻어야 해서
   *   상대가 잡은 빈 구간 잠금을 기다린다. 두 가입의 인증 메일 작업이 동시에 처리되면 서로 상대를 기다리게 되어 DB가 한쪽을
   *   교착(deadlock)으로 취소한다. (워커가 다시 시도해 결국 보내지지만, 메일이 늦어지고 경고 로그가 남는다)
   *   READ COMMITTED에서는 범위 검색이 빈 구간을 잠그지 않고 찾은 행만 잠근다. 같은 사용자의 메일 토큰 변경끼리의 순서는
   *   모든 경로가 먼저 잡는 사용자 행 잠금(lockUser)이 정하므로 빈 구간 잠금이 없어도 결과가 섞이지 않는다.
   *   (refresh_tokens에서 같은 이유로 세션 트랜잭션을 READ COMMITTED로 연 것과 같다: token.service.ts SESSION_TX_OPTIONS)
   *   email_tokens를 쓰는 다른 트랜잭션(인증·재설정·이메일 변경 확인, 비밀번호 변경·설정, 기기 로그아웃의 이메일 변경 취소,
   *   기록 정리 pruneEmailTokens)도 모두 같은 옵션으로 연다.
   */
  private async issueEmailToken(
    userId: bigint,
    purpose: EmailTokenPurpose,
    ttlMs: number,
    newEmail: string | undefined, // CHANGE_EMAIL만: 확인되면 바꿀 주소
    tx: Prisma.TransactionClient,
  ): Promise<string> {
    const token = randomToken();
    await tx.emailToken.updateMany({
      where: { userId, purpose, usedAt: null },
      data: { usedAt: new Date() },
    });
    await tx.emailToken.create({
      data: {
        userId,
        purpose,
        tokenHash: sha256(token),
        newEmail,
        expiresAt: new Date(Date.now() + ttlMs),
      },
    });
    return token; // 원문은 메일 링크로만 나간다
  }

  /**
   * 이메일 토큰을 찾는다 (아직 사용 처리하지 않음). 없거나 목적이 다르면 400 INVALID_TOKEN.
   * 이미 썼는지(usedAt)·만료됐는지(expiresAt)는 호출하는 쪽이 본다. 이미 쓴 링크를 다시 보냈을 때의 응답이 목적마다 다르기 때문이다
   * (인증·이메일 변경 확인: 목적이 이미 이루어졌으면 204, 비밀번호 재설정: 400에 다른 안내 문구).
   * 여기서의 확인은 잠금 밖에서 읽은 값이라 "명백히 무효인 링크를 빨리 거르는" 용도다.
   * 실제 사용 처리는 사용자 행을 잠근 트랜잭션 안에서 consumeEmailToken으로 한다.
   */
  private async findEmailToken(
    token: string,
    purpose: EmailTokenPurpose,
  ): Promise<{
    id: bigint;
    userId: bigint;
    newEmail: string | null;
    usedAt: Date | null;
    expiresAt: Date;
  }> {
    const found = await this.prisma.emailToken.findUnique({
      where: { tokenHash: sha256(token) },
      select: {
        id: true,
        userId: true,
        purpose: true,
        newEmail: true,
        usedAt: true,
        expiresAt: true,
      },
    });
    if (!found || found.purpose !== purpose) throw invalidToken();
    return found;
  }

  /**
   * 사용 처리(consumeEmailToken)에 실패한 링크가 "이미 사용 처리된" 것인지 (아니면 만료). 사용자 행을 잠근 tx 안에서 부른다.
   * 잠근 뒤에 읽으므로, 잠금을 기다리는 사이 같은 링크를 먼저 쓴 요청의 결과가 보인다.
   */
  private async emailTokenUsed(tx: Db, tokenId: bigint): Promise<boolean> {
    const row = await tx.emailToken.findUnique({
      where: { id: tokenId },
      select: { usedAt: true },
    });
    return !!row?.usedAt;
  }

  /** 이미 쓴 인증 링크를 다시 보냈을 때: 그 계정이 정상 상태이고 이메일 인증을 마쳤는지 (verifyEmail) */
  private async isVerifiedActive(userId: bigint): Promise<boolean> {
    const user = await this.prisma.user.findFirst({
      where: { id: userId, status: 'ACTIVE', deletedAt: null, emailVerifiedAt: { not: null } },
      select: { id: true },
    });
    return user !== null;
  }

  /** 이미 쓴 이메일 변경 링크를 다시 보냈을 때: 그 계정이 정상 상태이고 로그인 이메일이 이미 그 주소인지 (confirmEmailChange) */
  private async hasActiveEmail(userId: bigint, email: string): Promise<boolean> {
    const user = await this.prisma.user.findFirst({
      where: { id: userId, status: 'ACTIVE', deletedAt: null, email },
      select: { id: true },
    });
    return user !== null;
  }

  /**
   * 이메일 토큰을 "사용 처리"한다. 1회용. 사용자 행을 잠근(lockUser) 트랜잭션 안에서 부른다.
   *
   * [잠근 뒤에 사용 처리하는 이유]
   *   이메일 변경 확인(confirmEmailChange)과 비밀번호 재설정도 같은 사용자 잠금 안에서 "쓰지 않은 링크를 모두 무효"로 한다.
   *   사용 처리를 잠금 밖에서 먼저 끝내 두면, 그 직후 이메일 변경이 커밋돼도 이 링크는 이미 "사용됨"이라 무효화 대상에서 빠지고,
   *   이전 주소로 받은 링크가 바뀐 계정을 계속 바꾸게 된다. 잠근 뒤에 사용 처리하면 둘 중 먼저 잠근 쪽만 반영된다.
   *   (중간에 실패해 롤백되면 링크도 사용되지 않은 상태로 돌아간다)
   * 조건(목적·미사용·미만료)을 update의 where에 넣어서, 검사와 사용 처리를 한 쿼리로 끝낸다.
   * 같은 링크를 동시에 두 번 눌러도 count=1은 한 번만 나오므로 두 번 쓰이지 않는다.
   * 반환: 이번에 사용 처리했으면 true. 이미 썼거나(무효 포함) 만료됐으면 false — 어떻게 답할지는 목적마다 달라서
   *   호출하는 쪽이 정한다 (verifyEmail·confirmEmailChange는 목적이 이미 이루어졌으면 204, resetPassword는 400).
   */
  private async consumeEmailToken(
    tx: Db,
    tokenId: bigint,
    purpose: EmailTokenPurpose,
  ): Promise<boolean> {
    const now = new Date();
    const { count } = await tx.emailToken.updateMany({
      where: { id: tokenId, purpose, usedAt: null, expiresAt: { gt: now } },
      data: { usedAt: now },
    });
    return count > 0;
  }

  /**
   * 같은 목적의 메일을 너무 최근에·너무 많이 보냈는지 (deliverAccountMail의 발송 간격). 사용자 행을 잠근 tx 안에서 부른다.
   *   - 아직 쓰지 않은 링크를 ACCOUNT_MAIL_MIN_INTERVAL_MS(1분) 안에 보냄 → true
   *     (쓰지 않은 것만 보는 이유: 재설정을 마쳤거나 이메일 변경 등으로 무효가 된 링크는 새로 받을 이유가 있다)
   *   - ACCOUNT_MAIL_WINDOW_MS(1시간) 안에 ACCOUNT_MAIL_MAX_PER_WINDOW(5)통 이상 보냄 → true
   * 발송 기록은 email_tokens 행이다. 토큰 하나 = 메일 한 통 (발급 직후 그 토큰으로 보내고, 발송에 실패하면 지운다).
   */
  private async recentlySent(
    tx: Prisma.TransactionClient,
    userId: bigint,
    purpose: EmailTokenPurpose,
    now = Date.now(),
  ): Promise<boolean> {
    const recent = await tx.emailToken.findMany({
      where: { userId, purpose, createdAt: { gt: new Date(now - ACCOUNT_MAIL_WINDOW_MS) } },
      select: { createdAt: true, usedAt: true },
      orderBy: { createdAt: 'desc' },
      take: ACCOUNT_MAIL_MAX_PER_WINDOW,
    });
    if (recent.length >= ACCOUNT_MAIL_MAX_PER_WINDOW) return true;
    return recent.some(
      (t) => !t.usedAt && now - t.createdAt.getTime() < ACCOUNT_MAIL_MIN_INTERVAL_MS,
    );
  }

  /**
   * 만료된 지 EMAIL_TOKEN_RETENTION_MS(7일)가 지난 메일 토큰을 지운다. 반환: 지운 행 수
   * 주기 점검(auth-token-sweeper.ts)이 부른다. 만료된 링크는 다시 쓸 수 없으므로 남겨 둘 이유가 없다.
   * 사용자별로 사용자 행을 잠근 뒤 지운다. 토큰 발급·사용·무효화가 모두 같은 잠금 안에서 email_tokens 행을 바꾸므로,
   * 같은 순서(사용자 행 → email_tokens 행)로 잠가 서로 기다리는 일이 없게 한다. (token.service.ts pruneHistory와 같은 방식)
   * 지우는 조건(user_id = ? AND expires_at < ?)이 인덱스 범위 검색이라, 토큰 발급과 같은 이유로 READ COMMITTED로 연다
   * (issueEmailToken의 [격리 수준]). 그래야 다른 사용자의 새 토큰 INSERT와 빈 구간 잠금으로 서로 막지 않는다.
   */
  async pruneEmailTokens(now = new Date()): Promise<number> {
    const cutoff = new Date(now.getTime() - EMAIL_TOKEN_RETENTION_MS);
    let deleted = 0;
    let after = 0n;
    for (;;) {
      const users = await this.prisma.emailToken.groupBy({
        by: ['userId'],
        where: { expiresAt: { lt: cutoff }, userId: { gt: after } },
        orderBy: { userId: 'asc' },
        take: PRUNE_USER_BATCH,
      });
      for (const { userId } of users) {
        deleted += await this.prisma.$transaction(async (tx) => {
          await this.tokens.lockUser(tx, userId);
          const { count } = await tx.emailToken.deleteMany({
            where: { userId, expiresAt: { lt: cutoff } },
          });
          return count;
        }, SESSION_TX_OPTIONS);
        after = userId;
      }
      if (users.length < PRUNE_USER_BATCH) return deleted;
    }
  }

  /** 프론트 페이지 주소 + ?token=... 예: http://localhost:5173/verify-email?token=abc */
  private webUrl(path: string, token: string): string {
    return webUrl(this.config.get('APP_WEB_URL', { infer: true }), path, { token });
  }
}

const invalidToken = () => new AppException('INVALID_TOKEN', '링크가 만료됐거나 이미 쓴 링크예요.');
// 비밀번호 재설정 링크가 있고 이미 사용 처리된 경우의 문구 (resetPassword [이미 쓴 링크를 다시 보낸 경우]).
// 코드는 같은 INVALID_TOKEN이라 프론트의 분기는 그대로이고, 보여 줄 안내만 다르다
const linkAlreadyUsed = () =>
  new AppException(
    'INVALID_TOKEN',
    '이미 쓴 링크예요. 비밀번호를 바꿨다면 새 비밀번호로 로그인해 주세요.',
  );
const emailTaken = () =>
  new AppException('EMAIL_ALREADY_EXISTS', '다른 계정이 쓰고 있는 이메일이에요.');
