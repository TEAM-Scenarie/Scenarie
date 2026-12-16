// 소셜 로그인 제공자(구글) 서버와 통신하는 서비스. (기능 명세 A-5)
//
// [OAuth 2.0 인가 코드 흐름]
//   1) 우리 서버 → 브라우저를 제공자 로그인 페이지로 보낸다 (authorizeUrl)
//   2) 사용자가 로그인·동의하면 제공자가 브라우저를 우리 콜백 주소로 돌려보낸다 (?code=...&state=...)
//   3) 우리 서버가 code를 제공자에게 보내 access_token으로 바꾼다 (exchangeCode)
//   4) access_token으로 사용자 정보를 받는다 (fetchProfile)
//   이 파일은 제공자의 주소·응답 모양을 OAuthProfile 하나로 맞춰주는 역할만 한다.
//   계정 찾기·연결·생성은 domains/auth/oauth.service.ts가 한다.
//
// [지원 제공자: 구글만]
//   카카오·네이버는 쓰지 않기로 했다. URL은 /auth/oauth/:provider 모양을 유지해서,
//   나중에 제공자를 추가할 때 아래 ENDPOINTS·normalize와 AuthProviderType(schema.prisma)에만 더하면 된다.
//
// [켜고 끄기]
//   .env의 GOOGLE_CLIENT_ID·GOOGLE_CLIENT_SECRET과 OAUTH_CALLBACK_BASE_URL이 있어야 켜진다.
//   콜백 주소 = {OAUTH_CALLBACK_BASE_URL}/google/callback
//   → 구글 클라우드 콘솔의 "승인된 리디렉션 URI"에 이 주소를 똑같이 등록해야 한다.
//
// [이메일 인증 여부]
//   "같은 인증 이메일이면 기존 계정에 연결"하려면 제공자가 이메일 소유를 확인했는지가 중요하다.
//   (확인 안 된 이메일로 연결해 주면, 남의 이메일로 만든 소셜 계정이 그 사람 계정에 붙을 수 있다)
//   구글은 email_verified 값으로 알려준다. 대부분 true지만, 구글 계정에 다른 회사 메일을 등록하고
//   확인을 안 한 경우 false일 수 있어서 그대로 따른다.
import { Injectable, Logger } from '@nestjs/common';
import { createHash, createHmac } from 'node:crypto';
import { ConfigService } from '@nestjs/config';
import { AuthProviderType } from '../../generated/prisma/client';
import { canonicalEmail, isAccountEmail } from '../../core/common/utils/account-email';
import { Env } from '../../core/config/env.validation';

/** URL에 쓰는 제공자 이름 (소문자) */
export type OAuthProviderName = Lowercase<AuthProviderType>;
export const OAUTH_PROVIDERS: OAuthProviderName[] = ['google'];

// 제공자 서버가 응답하지 않을 때 콜백 요청이 무한정 붙잡혀 있지 않도록 (넘으면 OAUTH_FAILED로 처리)
const FETCH_TIMEOUT_MS = 10_000;

/**
 * 제공자가 준 이메일을 우리 계정 이메일과 같은 규칙으로 맞춘다 (core/common/utils/account-email.ts).
 * 가입·로그인과 같은 규칙이어야 "같은 이메일의 계정"을 같은 기준으로 찾는다 (oauth.service.ts 2)).
 * 맞춘 값이 우리 계정 이메일로 받을 수 없는 주소(@ 앞부분에 ASCII가 아닌 글자 등)면 이메일을 받지 못한 것으로 본다.
 * 그런 주소로는 기존 계정에 연결하지도, 새 계정을 만들지도 않는다 (→ EMAIL_REQUIRED).
 */
export function profileEmail(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const email = canonicalEmail(raw);
  return isAccountEmail(email) ? email : null;
}

/** 제공자의 사용자 정보를 우리 쪽에서 쓰는 모양으로 맞춘 것 */
export interface OAuthProfile {
  provider: AuthProviderType;
  providerUserId: string; // 제공자 안에서의 사용자 고유 ID (이메일은 바뀔 수 있어서 이 값으로 연결한다)
  email: string | null; // 소문자로 정리됨. 이메일을 받지 못하면 null
  emailVerified: boolean;
  name: string | null;
}

/**
 * 제공자 통신 실패. 이 파일 안에서만 던진다.
 * 컨트롤러(oauth.controller.ts)는 이 클래스를 따로 구분하지 않고, 예상 못한 오류와 함께 일반 오류 처리로 받아
 * 원인은 로그에만 남기고 프론트로 ?error=OAUTH_FAILED 를 붙여 돌려보낸다.
 */
class OAuthProviderError extends Error {}

interface ProviderEndpoints {
  authorize: string;
  token: string;
  profile: string;
  scope: string;
}

const ENDPOINTS: Record<OAuthProviderName, ProviderEndpoints> = {
  google: {
    authorize: 'https://accounts.google.com/o/oauth2/v2/auth',
    token: 'https://oauth2.googleapis.com/token',
    profile: 'https://openidconnect.googleapis.com/v1/userinfo',
    // 기본 로그인 범위만 쓴다. 민감 범위가 아니라서 구글 검수 없이 운영할 수 있다
    scope: 'openid email profile',
  },
};

/** 구글 userinfo 응답 (필요한 필드만) */
interface GoogleUser {
  sub: string;
  email?: string;
  email_verified?: boolean;
  name?: string;
}

@Injectable()
export class OAuthProviderService {
  private readonly logger = new Logger(OAuthProviderService.name);

  constructor(private readonly config: ConfigService<Env, true>) {}

  /** 키가 설정되어 있어 사용할 수 있는 제공자인지 */
  isEnabled(provider: OAuthProviderName): boolean {
    const { clientId, clientSecret } = this.credentials(provider);
    return (
      !!clientId && !!clientSecret && !!this.config.get('OAUTH_CALLBACK_BASE_URL', { infer: true })
    );
  }

  /**
   * 1) 제공자 로그인 페이지 주소. state는 콜백에서 "우리가 시작한 요청이 맞는지" 확인하는 1회용 값
   * selectAccount: 구글 계정 선택 화면을 항상 보여준다 (로그인 중 계정 연결에서 사용, oauth.service.ts의 startLink)
   */
  authorizeUrl(
    provider: OAuthProviderName,
    state: string,
    options: { selectAccount?: boolean } = {},
  ): string {
    const ep = ENDPOINTS[provider];
    const url = new URL(ep.authorize);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('client_id', this.credentials(provider).clientId!);
    url.searchParams.set('redirect_uri', this.redirectUri(provider));
    url.searchParams.set('state', state);
    url.searchParams.set('scope', ep.scope);
    // PKCE(S256): 다른 곳에서 받은 인가 코드를 이 콜백에 끼워 넣어도 우리가 만든 verifier와 맞지 않아 토큰 교환이 실패한다 (RFC 9700 §2.1.1)
    url.searchParams.set('code_challenge', challengeOf(this.verifierOf(provider, state)));
    url.searchParams.set('code_challenge_method', 'S256');
    if (options.selectAccount) url.searchParams.set('prompt', 'select_account');
    return url.toString();
  }

  /** 3) + 4) code → access_token → 사용자 정보 */
  async fetchProfile(
    provider: OAuthProviderName,
    code: string,
    state: string,
  ): Promise<OAuthProfile> {
    const accessToken = await this.exchangeCode(provider, code, state);
    const raw = await this.getJson<GoogleUser>(ENDPOINTS[provider].profile, {
      Authorization: `Bearer ${accessToken}`,
    });
    if (!raw?.sub) throw new OAuthProviderError('profile response has no subject');
    const email = profileEmail(raw.email);
    return {
      provider: 'GOOGLE',
      providerUserId: raw.sub,
      email,
      emailVerified: !!(email && raw.email_verified),
      name: raw.name ?? null,
    };
  }

  // ---------- 내부 ----------

  /**
   * PKCE verifier = HMAC(클라이언트 비밀키, state). state마다 다르고, 비밀키가 없으면 만들 수 없다.
   * 따로 저장하지 않고 state로 다시 만든다: state는 이미 1회용 쿠키로 콜백까지 이어지고(oauth_state), 콜백이 쿠키와 맞는지 확인한다.
   * 32바이트 → base64url 43자 (RFC 7636이 요구하는 43~128자)
   */
  private verifierOf(provider: OAuthProviderName, state: string): string {
    return createHmac('sha256', this.credentials(provider).clientSecret!)
      .update(`pkce:${state}`)
      .digest('base64url');
  }

  private async exchangeCode(provider: OAuthProviderName, code: string, state: string) {
    const { clientId, clientSecret } = this.credentials(provider);
    const res = await fetch(ENDPOINTS[provider].token, {
      method: 'POST',
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=utf-8' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: clientId!,
        client_secret: clientSecret!,
        redirect_uri: this.redirectUri(provider),
        code,
        code_verifier: this.verifierOf(provider, state),
      }),
    });
    const json = (await res.json().catch(() => ({}))) as { access_token?: string; error?: string };
    if (!res.ok || !json.access_token) {
      // code 만료(보통 10분)·재사용·redirect_uri 불일치가 흔한 원인. 응답 원문은 서버 로그에만 남긴다
      this.logger.warn(`${provider} 토큰 교환 실패: ${res.status} ${JSON.stringify(json)}`);
      throw new OAuthProviderError(`${provider} token exchange failed`);
    }
    return json.access_token;
  }

  private async getJson<T>(url: string, headers: Record<string, string>): Promise<T> {
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    if (!res.ok) {
      this.logger.warn(`사용자 정보 조회 실패: ${url} ${res.status}`);
      throw new OAuthProviderError(`profile request failed: ${res.status}`);
    }
    return (await res.json()) as T;
  }

  private redirectUri(provider: OAuthProviderName): string {
    const base = this.config.get('OAUTH_CALLBACK_BASE_URL', { infer: true })!;
    return `${base.replace(/\/$/, '')}/${provider}/callback`;
  }

  private credentials(provider: OAuthProviderName) {
    const key = provider.toUpperCase() as 'GOOGLE';
    return {
      clientId: this.config.get(`${key}_CLIENT_ID`, { infer: true }) || undefined,
      clientSecret: this.config.get(`${key}_CLIENT_SECRET`, { infer: true }) || undefined,
    };
  }
}

/** PKCE S256 challenge = base64url(sha256(verifier)) */
export const challengeOf = (verifier: string): string =>
  createHash('sha256').update(verifier).digest('base64url');
