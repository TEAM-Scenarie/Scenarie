// 소셜 로그인으로 받은 사용자 정보(OAuthProfile)로 우리 계정을 찾거나·연결하거나·새로 만든다. (기능 명세 A-5)
// 제공자 서버와의 통신은 oauth-provider.service.ts, 세션(토큰) 발급은 auth.service.ts가 한다.
//
// [계정을 고르는 순서]
//   1) 이 소셜 계정이 이미 연결되어 있음 (auth_providers에 provider + providerUserId)
//        → 그 계정으로 로그인
//   2) 제공자가 "인증된" 이메일을 줬고, 같은 이메일의 계정이 있음
//        → 그 계정에 소셜 계정을 연결하고 로그인 (명세: 동일 인증 이메일이면 계정 연결)
//        → 그 계정이 미인증이었다면 기존 비밀번호·소셜 연결·세션을 지우고 연결한다 (아래 2) 주석 참고)
//        → 인증된 계정에 같은 제공자의 다른 소셜 계정이 이미 연결돼 있으면 연결하지 않고 PROVIDER_ALREADY_LINKED
//          (제공자마다 한 계정만 연결한다. 로그인 중 연결로 이메일이 다른 구글 계정이 연결돼 있을 수 있다)
//        → 인증된 계정에 비밀번호가 있으면 연결하지 않고 EMAIL_ALREADY_EXISTS (아래 [비밀번호가 있는 인증된 계정...])
//   3) 같은 이메일의 계정이 있는데 제공자 이메일이 미인증
//        → 연결하지 않고 EMAIL_ALREADY_EXISTS (이메일로 로그인한 뒤 쓰라고 안내)
//   4) 이메일을 받지 못함 → EMAIL_REQUIRED (제공자 동의 화면에서 이메일 제공에 동의해야 함)
//   5) 그 외 → 바로 만들지 않고 가입 동의 단계로 보낸다 (아래 [가입 동의 단계])
//   2)처럼 기존 계정에 새로 연결되면 계정 주인에게 보안 알림 메일을 보낸다 (auth.service.ts의 notify).
//
// [가입 동의 단계 (5) → 동의 화면 → completeSignup)]
//   이메일 가입은 약관·개인정보 동의를 받아야 계정이 생긴다 (terms.ts). 구글로 처음 온 사람도 같아야 하므로,
//   콜백에서 계정을 만들지 않고 "대기 가입 토큰"(JWT, 10분)을 서명해 HttpOnly 쿠키(oauth_signup)에 담은 뒤
//   프론트 /oauth/callback?mode=signup&provider=google 로 보낸다. 프론트가 동의 화면을 보여 주고
//   POST /auth/oauth/complete-signup { agreeTerms, agreePrivacy } 를 보내면 그때 계정을 만들고 로그인시킨다.
//   - 토큰에는 계정을 만드는 데 필요한 구글 정보(제공자·제공자 사용자 ID·이메일·인증 여부·이름)만 담는다.
//     구글 화면을 통과했다는 증거이므로, 서명을 바꾸거나 남의 정보를 넣으면 검증에서 거부된다.
//   - URL이 아니라 쿠키로 주고받는 이유: 이 토큰은 10분 동안 "그 구글 계정으로 가입·로그인"할 수 있는 열쇠다.
//     URL은 브라우저 기록·서버 로그·Referer에 남는다 (oauth.controller.ts 상단의 accessToken을 URL에 싣지 않는 이유와 같다).
//   - 대상(audience)이 로그인 토큰·연결 티켓과 달라서 같은 비밀키로 서명했어도 서로 바꿔 쓸 수 없다.
//
// [로그인 상태에서 직접 연결 (startLink → 콜백 → link)]
//   위 2)는 이메일이 같을 때만 자동으로 연결된다. 이메일이 다른 구글 계정을 연결하거나, 해제했던 것을 다시 연결하려면
//   로그인한 상태에서 POST /me/providers/google로 시작한다 (users/me.controller.ts).
//   1) startLink : 본인 확인(비밀번호 계정은 현재 비밀번호, 없는 계정은 최근 로그인)을 거친 뒤,
//                  지금 사용자·토큰 버전·세션을 담은 연결 티켓(JWT, 10분)을 서명해 state 쿠키에 담고, 구글 로그인 주소를 돌려준다
//   2) 콜백      : 로그인과 같은 콜백 주소로 돌아온다. 쿠키에 티켓이 있으면 연결 흐름으로 처리한다 (oauth.controller.ts)
//   3) link      : 티켓의 사용자에게 그 구글 계정을 연결한다. 로그인 세션은 새로 만들지 않는다.
//   이메일 일치는 따지지 않는다. 로그인한 본인이 그 구글 계정에도 직접 로그인해 동의한 것이 소유 확인이기 때문이다.
import { uniqueIndexOf } from '../../core/common/utils/retryable-tx';
import { Injectable } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Prisma, User } from '../../generated/prisma/client';
import { newPublicId, randomToken } from '../../core/common/utils/crypto';
import { truncateCodePoints } from '../../core/common/utils/max-code-points';
import { AppException } from '../../core/errors';
import { PrismaService } from '../../core/infra/prisma/prisma.service';
import { AuthResult, AuthService } from './auth.service';
import { OAuthProfile, OAuthProviderName, OAuthProviderService } from './oauth-provider.service';
import { formatOAuthState } from './oauth-state';
import { consentData } from './terms';
import { createWithUid } from '../users/uid';
import { ClientInfo, SESSION_TX_OPTIONS, TokenService } from './token.service';

// 연결 티켓(JWT)의 대상(audience). 로그인 토큰(scenarie-api, infra.module.ts)과 달라서
// 같은 비밀키로 서명했어도 서로 바꿔 쓸 수 없다 (로그인 가드는 scenarie-api만, 연결 검증은 이 값만 받는다)
const LINK_TICKET_AUDIENCE = 'scenarie-oauth-link';
// 연결 티켓 수명 = state 쿠키 수명 (auth-cookies.ts의 OAUTH_STATE_TTL_MS와 같은 10분)
const LINK_TICKET_TTL_SEC = 10 * 60;

// 대기 가입 토큰(JWT)의 대상. 로그인 토큰·연결 티켓과 바꿔 쓸 수 없게 따로 둔다 (파일 상단 [가입 동의 단계])
const PENDING_SIGNUP_AUDIENCE = 'scenarie-oauth-signup';
// 대기 가입 토큰 수명 = oauth_signup 쿠키 수명 (auth-cookies.ts, 10분). 동의 화면에서 약관을 읽을 시간은 넉넉히 준다
const PENDING_SIGNUP_TTL_SEC = 10 * 60;

/** 대기 가입 토큰에 담는 값: 구글이 알려 준 정보 그대로 (이메일이 있는 경우만 이 단계로 온다) */
type PendingSignupPayload = OAuthProfile & { email: string };

/** 연결 티켓에 담는 값 */
interface LinkTicketPayload {
  sub: string; // 연결을 시작한 사용자의 public_id
  ver: number; // 시작할 때의 tokenVersion. 그 사이 비밀번호 변경·재설정 등이 있으면 연결하지 않는다
  sid: string; // 시작한 로그인 세션. 그 사이 그 세션이 로그아웃됐으면 연결하지 않는다
  prv: OAuthProviderName;
  st: string; // state 값. 쿠키의 state와 같아야 한다
}

/** 콜백에서 확인이 끝난 "연결을 시작한 사람" */
export interface LinkOwner {
  publicId: string;
  tokenVersion: number;
  sessionId: string;
}

/** 프론트 콜백 페이지에 ?error= 로 전달되는 실패 이유 */
export type OAuthErrorCode =
  | 'OAUTH_CANCELLED' // 사용자가 제공자 동의 화면에서 취소
  | 'OAUTH_STATE_MISMATCH' // state 불일치 (10분 초과, 다른 탭에서 시작, 위조 요청)
  | 'OAUTH_FAILED' // 제공자 통신 실패 (code 만료 등)
  | 'EMAIL_REQUIRED' // 이메일 제공 동의 안 함
  | 'EMAIL_ALREADY_EXISTS' // 같은 이메일 계정이 있지만 제공자 이메일이 미인증이거나 그 계정에 비밀번호가 있음 → 이메일 로그인 안내
  | 'ACCOUNT_UNAVAILABLE' // 연결된 계정이 정지됨
  // (연결 흐름) 그 구글 계정이 다른 사용자에게 연결됨, 또는 내 계정에 이미 다른 구글 계정이 연결됨
  // (로그인 흐름) 같은 이메일의 계정에 이미 다른 구글 계정이 연결돼 있어 자동 연결하지 않음
  | 'PROVIDER_ALREADY_LINKED';

export class OAuthLoginError extends Error {
  constructor(readonly code: OAuthErrorCode) {
    super(code);
  }
}

@Injectable()
export class OAuthService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auth: AuthService,
    private readonly tokens: TokenService,
    private readonly providers: OAuthProviderService,
    private readonly jwt: JwtService,
  ) {}

  /**
   * 로그인 상태에서 소셜 계정 연결 시작. (POST /me/providers/:provider)
   * 반환: url = 브라우저를 보낼 제공자 로그인 주소, stateCookie = oauth_state 쿠키에 넣을 값
   * 실패: 404 NOT_FOUND (꺼진 제공자), 403 EMAIL_NOT_VERIFIED, 409 PROVIDER_ALREADY_LINKED (이미 연결됨),
   *       그리고 confirmOwner의 실패 (400 INVALID_PASSWORD, 403 RECENT_LOGIN_REQUIRED, 429)
   *
   * [이메일 인증을 요구하는 이유]
   *   미인증 계정의 소셜 연결은 이메일 인증을 마칠 때 모두 정리된다 (auth.service.ts의 verifyEmail).
   *   미인증 상태에서 연결해 봐야 곧 지워지고, 인증 전 계정에 로그인 수단을 늘리지 않는 기존 규칙과도 맞춘다.
   * [본인 확인 (confirmOwner)]
   *   연결된 구글 계정은 그 뒤로 언제든 새 로그인 세션을 만들 수 있고, 비밀번호를 바꿔도 남는 로그인 수단이다.
   *   그래서 비밀번호 설정·이메일 변경처럼 로그인 상태만으로는 시작하지 못하게, 한 번 더 확인한다.
   *   확인 방법(현재 비밀번호 / 최근 로그인)은 users/user.service.ts의 confirmOwner가 정하고, 호출하는 쪽(me.controller.ts)이 넘긴다.
   *   (auth 도메인이 users 도메인 서비스를 직접 부르지 않게 하려고 함수로 받는다)
   *   이메일 인증·기존 연결 확인 뒤에 부르는 이유: 어차피 거절될 요청으로 비밀번호 실패 횟수를 쓰지 않게 하기 위해서다.
   *   콜백(link)에서는 시작 때의 tokenVersion·세션이 그대로인지 다시 확인한다. 그 사이 비밀번호가 바뀌었거나
   *   그 세션이 로그아웃됐으면, 여기서 한 확인은 낡은 것이므로 연결하지 않는다.
   */
  async startLink(
    userId: bigint,
    sessionId: string,
    provider: OAuthProviderName,
    confirmOwner: (user: User) => Promise<void>,
  ): Promise<{ url: string; stateCookie: string }> {
    if (!this.providers.isEnabled(provider)) {
      throw new AppException('NOT_FOUND', '지원하지 않는 로그인 방식이에요.');
    }
    const user = await this.prisma.user.findUniqueOrThrow({
      where: { id: userId },
      include: { authProviders: true },
    });
    if (!user.emailVerifiedAt) {
      throw new AppException('EMAIL_NOT_VERIFIED', '이메일 인증을 마친 뒤에 연결할 수 있어요.');
    }
    // 제공자마다 한 계정만 연결한다 (연결 해제 API도 제공자 이름으로 하나를 찾는다)
    if (user.authProviders.some((p) => p.provider === toProviderType(provider))) {
      throw alreadyLinked();
    }
    await confirmOwner(user);

    const state = randomToken(16);
    const ticket = await this.jwt.signAsync(
      {
        sub: user.publicId,
        ver: user.tokenVersion,
        sid: sessionId,
        prv: provider,
        st: state,
      } satisfies LinkTicketPayload,
      { audience: LINK_TICKET_AUDIENCE, expiresIn: LINK_TICKET_TTL_SEC },
    );
    return {
      // 연결할 때는 구글 계정 선택 화면을 꼭 보여준다. 브라우저에 로그인된 구글 계정이 자동으로 골라져
      // 의도하지 않은 계정이 연결되는 일을 막기 위해서다
      url: this.providers.authorizeUrl(provider, state, { selectAccount: true }),
      stateCookie: formatOAuthState(provider, state, ticket),
    };
  }

  /**
   * 콜백에서 연결 티켓 확인. 서명·대상·만료와, 티켓 안의 제공자·state가 이번 콜백과 같은지 본다.
   * 틀리면 OAUTH_STATE_MISMATCH (처음부터 다시 시작)
   */
  async verifyLinkTicket(
    ticket: string,
    provider: OAuthProviderName,
    state: string,
  ): Promise<LinkOwner> {
    let payload: LinkTicketPayload;
    try {
      payload = await this.jwt.verifyAsync<LinkTicketPayload>(ticket, {
        audience: LINK_TICKET_AUDIENCE,
      });
    } catch {
      throw new OAuthLoginError('OAUTH_STATE_MISMATCH');
    }
    if (payload.prv !== provider || payload.st !== state) {
      throw new OAuthLoginError('OAUTH_STATE_MISMATCH');
    }
    // 시작한 세션(sid)·tokenVersion이 없는 티켓은 startLink가 만든 것이 아니다. 받으면 link의 세션 확인이
    // 빈 조건이 되어 "그 세션이 로그아웃됐으면 연결하지 않는다"를 지킬 수 없으므로 같은 오류로 거부한다
    if (typeof payload.sid !== 'string' || !payload.sid || typeof payload.ver !== 'number') {
      throw new OAuthLoginError('OAUTH_STATE_MISMATCH');
    }
    return { publicId: payload.sub, tokenVersion: payload.ver, sessionId: payload.sid };
  }

  /**
   * 로그인 중 연결의 마지막 단계: 연결을 시작한 사용자에게 이 소셜 계정을 연결한다. 세션은 새로 만들지 않는다.
   * 실패(OAuthLoginError): ACCOUNT_UNAVAILABLE (정지·탈퇴), OAUTH_STATE_MISMATCH (시작한 뒤 비밀번호 변경·로그아웃 등으로 상황이 바뀜),
   *   PROVIDER_ALREADY_LINKED (그 구글 계정이 다른 사용자에게 연결됨, 또는 그 사이 내 계정에 다른 구글 계정이 연결됨)
   * 반환: 새로 연결했으면 true, 이미 내 계정에 연결돼 있던 같은 구글 계정이면 false
   *
   * [사용자 행을 잠근 뒤 다시 확인하는 이유]
   *   연결을 시작한 뒤 구글 화면에 머무는 사이 비밀번호 변경·재설정, 로그아웃, 다른 탭의 연결이 끝났을 수 있다.
   *   로그인·회전과 같은 잠금(lockUser) 안에서 tokenVersion·세션·기존 연결을 다시 확인하고 연결한다.
   *   같은 구글 계정을 두 사용자가 동시에 연결하려 하면 auth_providers의 unique 제약(제공자 + 제공자 사용자 ID)이 한쪽을 막는다.
   */
  async link(owner: LinkOwner, profile: OAuthProfile): Promise<boolean> {
    const found = await this.prisma.user.findUnique({
      where: { publicId: owner.publicId },
      select: { id: true },
    });
    if (!found) throw new OAuthLoginError('ACCOUNT_UNAVAILABLE');

    const user = await this.prisma.$transaction(async (tx) => {
      await this.tokens.lockUser(tx, found.id);
      const current = await tx.user.findUniqueOrThrow({
        where: { id: found.id },
        include: { authProviders: true },
      });
      this.assertActive(current);
      if (current.tokenVersion !== owner.tokenVersion) {
        throw new OAuthLoginError('OAUTH_STATE_MISMATCH');
      }
      if (!(await this.tokens.familyIsActive(owner.sessionId, new Date(), tx, current.id))) {
        throw new OAuthLoginError('OAUTH_STATE_MISMATCH');
      }

      const existing = await tx.authProvider.findUnique({
        where: {
          provider_providerUserId: {
            provider: profile.provider,
            providerUserId: profile.providerUserId,
          },
        },
        select: { userId: true },
      });
      if (existing) {
        if (existing.userId === current.id) return null; // 이미 내 계정에 연결된 같은 구글 계정 → 할 일 없음
        throw new OAuthLoginError('PROVIDER_ALREADY_LINKED');
      }
      if (current.authProviders.some((p) => p.provider === profile.provider)) {
        throw new OAuthLoginError('PROVIDER_ALREADY_LINKED');
      }
      try {
        await tx.authProvider.create({
          data: { userId: current.id, ...this.providerData(profile) },
        });
      } catch (e) {
        if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
          throw new OAuthLoginError('PROVIDER_ALREADY_LINKED');
        }
        throw e;
      }
      return current;
    });
    if (!user) return false;
    this.auth.notify(user, 'PROVIDER_LINKED');
    return true;
  }

  async login(
    profile: OAuthProfile,
    client: ClientInfo,
  ): Promise<{ result: AuthResult } | { pendingSignup: string }> {
    // 1) 이미 연결된 소셜 계정
    const link = await this.prisma.authProvider.findUnique({
      where: {
        provider_providerUserId: {
          provider: profile.provider,
          providerUserId: profile.providerUserId,
        },
      },
      include: { user: true },
    });
    if (link) {
      this.assertActive(link.user);
      return { result: await this.auth.startSession(link.user, client) };
    }

    if (profile.email) {
      const existing = await this.prisma.user.findUnique({ where: { email: profile.email } });
      // [이메일이 글자 그대로 같은 계정만 "같은 이메일의 계정"으로 본다]
      //   이메일 컬럼은 글자 그대로 비교하는 규칙(utf8mb4_0900_bin)이라 보통은 찾은 계정의 이메일이 항상 같다.
      //   DB 비교 규칙이 악센트·전각 문자·보이지 않는 글자를 무시하면 "user@gmáil.com" 같은 다른 주소의 계정이
      //   찾아지고, 이 구글 계정이 이메일이 다른 계정에 연결된다.
      //   그래서 비교 규칙과 관계없이 여기서 한 번 더 글자 그대로 비교한다. 다르면 연결하지도, 같은 주소로 새로 만들지도
      //   않고 EMAIL_ALREADY_EXISTS로 끝낸다 (DB가 같은 주소로 보는 행이 있어 새 계정은 unique 제약에 막힌다).
      if (existing && existing.email !== profile.email) {
        throw new OAuthLoginError('EMAIL_ALREADY_EXISTS');
      }
      if (existing) {
        // 3) 제공자가 인증하지 않은 이메일로는 기존 계정에 연결하지 않는다
        if (!profile.emailVerified) throw new OAuthLoginError('EMAIL_ALREADY_EXISTS');
        this.assertActive(existing);

        // 2) 인증된 같은 이메일 → 연결
        const linked = await this.prisma.$transaction(async (tx) => {
          // 진행 중인 로그인·토큰 회전과 순서를 맞춘다 (token.service.ts의 lockUser)
          await this.tokens.lockUser(tx, existing.id);
          // 잠근 뒤 다시 읽는다 (그 사이 이메일 인증·재설정·다른 연결이 끝났을 수 있다)
          const current = await tx.user.findUniqueOrThrow({
            where: { id: existing.id },
            include: { authProviders: true },
          });
          // [잠그기 전에 읽은 계정이 그대로인지 다시 확인한다]
          //   위의 계정 조회·상태 확인(assertActive)은 트랜잭션 밖에서 한 것이다. 잠금을 기다리는 사이 그 계정의 탈퇴나
          //   이메일 변경 확인이 먼저 끝났으면, 지금 계정은 "이 이메일의 활성 계정"이 아니다.
          //   그대로 연결하면 탈퇴한 계정이나 이메일이 바뀐 계정에 이 구글 계정이 붙어, 이후 이 구글 계정의 로그인이
          //   1)에서 그 계정으로 가게 된다 (탈퇴한 계정이면 다시 가입할 수도 없다).
          //   이 경우 아무것도 바꾸지 않고 처음부터 다시 판단한다(아래 null → login 재시도). 다시 하면 바뀐 상태를 기준으로
          //   연결·가입·거절이 정해지므로, 이 요청이 그 변경 뒤에 들어온 것과 같은 결과가 된다.
          //   이메일은 처음 읽은 값(existing.email)과 비교한다. DB 비교 규칙(대소문자 등)과 관계없이 "바뀌었는지"만 본다.
          if (
            current.status !== 'ACTIVE' ||
            current.deletedAt ||
            current.email !== existing.email
          ) {
            return null;
          }
          // [같은 구글 계정의 연결이 그 사이 이 계정에 먼저 생겼으면 연결하지 않고 다시 시작한다]
          //   같은 구글 계정으로 두 기기에서 거의 동시에 처음 로그인하면, 두 요청이 모두 1)에서 "연결 없음"을 보고 여기로 온다.
          //   먼저 잠금을 잡은 요청이 이 계정에 연결을 만들고(미인증 계정이었다면 인증 처리까지) 커밋한 뒤,
          //   잠금을 기다리던 이 요청이 다시 읽으면 같은 제공자·같은 제공자 사용자 ID의 연결이 이미 있다.
          //   이것은 "다른 구글 계정이 이미 연결됨"이 아니라 이 요청과 같은 구글 계정이므로, 아래 PROVIDER_ALREADY_LINKED로
          //   거절하지 않고 처음부터 다시 판단한다(아래 null → login 재시도 → 1)에서 그 계정으로 로그인).
          //   연결 알림은 먼저 연결한 요청이 이미 보냈으므로 여기서는 보내지 않는다.
          if (
            current.authProviders.some(
              (p) => p.provider === profile.provider && p.providerUserId === profile.providerUserId,
            )
          ) {
            return null;
          }
          const unverified = !current.emailVerifiedAt;
          // [인증된 계정에 같은 제공자의 연결이 이미 있으면 자동 연결하지 않는다]
          //   제공자마다 한 계정만 연결한다 (startLink·link와 같은 규칙. 연결 해제 API도 제공자 이름으로 찾는다).
          //   로그인 중 연결이나 이메일 변경 뒤에는 연결된 구글 계정의 이메일이 우리 계정 이메일과 다를 수 있어서,
          //   1)에서 걸리지 않은 "같은 이메일의 다른 구글 계정"이 여기까지 온다. 그대로 연결하면 한 계정에 구글이 둘 붙는다.
          //   이미 연결된 구글 계정으로 로그인하거나, 그 연결을 해제한 뒤 로그인 중 연결로 바꾸도록 안내한다.
          //   (미인증 계정은 아래에서 기존 연결을 모두 지우고 연결하므로 해당하지 않는다)
          if (!unverified && current.authProviders.some((p) => p.provider === profile.provider)) {
            throw new OAuthLoginError('PROVIDER_ALREADY_LINKED');
          }
          // [비밀번호가 있는 인증된 계정에는 자동 연결하지 않는다]
          //   이메일 가입 계정의 비밀번호는 이메일 인증보다 먼저 정해진다. 남이 피해자 주소로 가입해 비밀번호를 정해 두고,
          //   피해자가 인증 메일 링크를 누르면 그 비밀번호가 붙은 채 인증된 계정이 된다(선점 공격).
          //   여기서 구글을 자동 연결하면 피해자는 그 계정을 자기 계정으로 쓰고, 공격자는 그 비밀번호로 계속 들어온다.
          //   그래서 연결하지 않고 이메일 로그인으로 안내한다. 비밀번호를 모르는 주인은 비밀번호 재설정을 하게 되고,
          //   재설정은 기존 비밀번호와 모든 세션을 지운다(auth.service.ts resetPassword). 그 뒤 설정에서 구글을 연결하면 된다.
          //   비밀번호가 없는 인증된 계정(소셜 전용)은 이 위험이 없으므로 그대로 연결한다.
          if (!unverified && current.passwordHash) {
            throw new OAuthLoginError('EMAIL_ALREADY_EXISTS');
          }
          // [미인증 계정이면 기존 로그인 수단을 정리하고 연결한다]
          //   미인증 상태에서 만들어진 비밀번호·소셜 연결·세션은 이메일 주인이 만든 것인지 확인되지 않았다.
          //   제공자가 이메일 소유를 확인해 준 지금, 그것들을 정리하고 이 소셜 계정만 로그인 수단으로 남긴다.
          if (unverified) {
            await tx.authProvider.deleteMany({ where: { userId: existing.id } });
            await this.tokens.revokeAllForUser(existing.id, tx);
          }
          return tx.user.update({
            where: { id: existing.id },
            data: {
              // 제공자가 이메일 소유를 확인해 줬으므로, 우리 쪽에서 미인증이었다면 인증 처리한다
              emailVerifiedAt: current.emailVerifiedAt ?? new Date(),
              // 미인증 계정: 비밀번호 삭제 + 이미 발급된 Access Token 무효화
              ...(unverified && { passwordHash: null, tokenVersion: { increment: 1 } }),
              authProviders: { create: this.providerData(profile) },
            },
          });
        }, SESSION_TX_OPTIONS);
        // 잠근 뒤 보니 계정이 탈퇴했거나 이메일이 바뀜, 또는 같은 구글 계정이 그 사이 먼저 연결됨
        //   → 연결하지 않고 처음부터 다시 (위 [잠그기 전에 읽은 계정...]·[같은 구글 계정의 연결이...] 참고)
        if (!linked) return this.login(profile, client);
        // 계정 주인 모르게 로그인 수단이 늘어난 것이므로 알린다 (연결이 커밋된 뒤)
        this.auth.notify(linked, 'PROVIDER_LINKED');
        return { result: await this.auth.startSession(linked, client) };
      }
    }

    // 4) 우리 계정은 이메일이 필수(users.email NOT NULL)라서 이메일 없이는 만들 수 없다
    if (!profile.email) throw new OAuthLoginError('EMAIL_REQUIRED');

    // 5) 처음 보는 구글 계정 → 아직 만들지 않는다. 약관 동의를 받은 뒤 completeSignup에서 만든다 (파일 상단 [가입 동의 단계])
    const pending: PendingSignupPayload = {
      provider: profile.provider,
      providerUserId: profile.providerUserId,
      email: profile.email,
      emailVerified: profile.emailVerified,
      name: profile.name,
    };
    return {
      pendingSignup: await this.jwt.signAsync(pending, {
        audience: PENDING_SIGNUP_AUDIENCE,
        expiresIn: PENDING_SIGNUP_TTL_SEC,
      }),
    };
  }

  /**
   * 구글 가입 동의 단계의 마지막: 대기 가입 토큰(oauth_signup 쿠키)으로 새 소셜 전용 계정을 만들고 로그인 세션을 시작한다.
   * (POST /auth/oauth/complete-signup. 동의 두 개가 true인지는 DTO가 이미 확인했다)
   * 실패: 400 INVALID_TOKEN (쿠키 없음·만료·위조), 409 PROVIDER_ALREADY_LINKED (그 구글 계정으로 이미 가입함: 같은 토큰을 다시 씀),
   *       409 EMAIL_ALREADY_EXISTS (그 사이 같은 이메일로 다른 계정이 생김 → 구글로 다시 로그인하면 그 계정에 연결된다)
   *
   * [한 번만 쓰이게 하는 방법]
   *   토큰 자체를 DB에 적어 두지 않는다. 이 토큰으로 할 수 있는 일은 "그 구글 계정의 계정 만들기" 하나뿐이고,
   *   한 번 만들면 auth_providers의 unique(제공자 + 제공자 사용자 ID)가 두 번째를 막는다. 그래서 그 연결이 이미 있으면 409로 끝낸다.
   *   동시에 두 번 보내 둘 다 아래 확인을 지나도, 늦은 쪽은 unique 제약(P2002)에 막혀 같은 409가 된다.
   */
  async completeSignup(token: string | undefined, client: ClientInfo): Promise<AuthResult> {
    await this.auth.assertSignupOpen();
    const p = await this.verifyPendingSignup(token);
    const linked = await this.prisma.authProvider.findUnique({
      where: {
        provider_providerUserId: { provider: p.provider, providerUserId: p.providerUserId },
      },
      select: { userId: true },
    });
    if (linked) throw signupAlreadyDone();
    try {
      // UID가 겹치면 createWithUid가 다시 뽑는다. 그 밖의 P2002는 그대로 올라와 아래에서 처리한다
      const user = await createWithUid((uid) =>
        this.prisma.user.create({
          data: {
            publicId: newPublicId(),
            uid,
            email: p.email,
            // 이름은 10자까지 (가입·이름 바꾸기 상한과 같게). 코드 포인트 단위로 잘라 이모지가 반으로 갈리지 않게 한다 (max-code-points.ts)
            name: truncateCodePoints(p.name?.trim() || p.email.split('@')[0], 10),
            emailVerifiedAt: p.emailVerified ? new Date() : null,
            ...consentData(),
            authProviders: { create: this.providerData(p) },
          },
        }),
      );
      // 새 소셜 전용 계정 (비밀번호 없음 → /me의 hasPassword: false)
      return await this.auth.startSession(user, client);
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
        // users.email unique → 그 사이 같은 이메일 계정이 생김. 그 밖(auth_providers unique) → 동시에 보낸 같은 토큰이 먼저 만듦
        if (uniqueIndexOf(e).includes('email')) {
          throw new AppException(
            'EMAIL_ALREADY_EXISTS',
            '이미 가입한 이메일이에요. 구글로 다시 로그인해 주세요.',
          );
        }
        throw signupAlreadyDone();
      }
      throw e;
    }
  }

  /** 대기 가입 토큰 확인: 서명·대상(audience)·만료. 틀리면 400 INVALID_TOKEN (구글로 처음부터 다시) */
  private async verifyPendingSignup(token: string | undefined): Promise<PendingSignupPayload> {
    const expired = () =>
      new AppException('INVALID_TOKEN', '가입 확인 시간이 지났어요. 구글로 다시 시작해 주세요.');
    if (!token) throw expired();
    try {
      return await this.jwt.verifyAsync<PendingSignupPayload>(token, {
        audience: PENDING_SIGNUP_AUDIENCE,
      });
    } catch {
      throw expired();
    }
  }

  private providerData(profile: OAuthProfile) {
    return {
      provider: profile.provider,
      providerUserId: profile.providerUserId,
      email: profile.email,
    };
  }

  /** 정지·탈퇴 계정으로는 로그인할 수 없다 (탈퇴 시 소셜 연결은 삭제되므로 보통 정지 계정) */
  private assertActive(user: User): void {
    if (user.status !== 'ACTIVE' || user.deletedAt)
      throw new OAuthLoginError('ACCOUNT_UNAVAILABLE');
  }
}

/** URL용 제공자 이름(google) → DB enum(GOOGLE) */
const toProviderType = (name: OAuthProviderName) =>
  name.toUpperCase() as Uppercase<OAuthProviderName>;

/** 대기 가입 토큰을 다시 씀 (그 구글 계정으로 이미 가입을 마침) */
const signupAlreadyDone = () =>
  new AppException(
    'PROVIDER_ALREADY_LINKED',
    '이미 가입한 구글 계정이에요. 구글로 로그인해 주세요.',
  );

const alreadyLinked = () =>
  new AppException(
    'PROVIDER_ALREADY_LINKED',
    '이미 연결된 구글 계정이 있어요. 다른 계정을 연결하려면 먼저 연결을 끊어 주세요.',
  );
