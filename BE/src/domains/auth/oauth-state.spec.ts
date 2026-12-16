import { formatOAuthState, parseOAuthState } from './oauth-state';

describe('oauth_state 쿠키 값', () => {
  const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl';

  it('로그인 흐름: 제공자.state', () => {
    const value = formatOAuthState('google', 'abc_-1');
    expect(value).toBe('google.abc_-1');
    expect(parseOAuthState(value)).toEqual({ provider: 'google', state: 'abc_-1' });
  });

  it('연결 흐름: 제공자.state.연결티켓(JWT)', () => {
    const value = formatOAuthState('google', 'abc', jwt);
    expect(parseOAuthState(value)).toEqual({ provider: 'google', state: 'abc', linkTicket: jwt });
  });

  it('모양이 맞지 않으면 null', () => {
    expect(parseOAuthState(undefined)).toBeNull();
    expect(parseOAuthState('')).toBeNull();
    expect(parseOAuthState('google')).toBeNull();
    expect(parseOAuthState('google..')).toBeNull();
    expect(parseOAuthState('google.abc.x')).toBeNull(); // 티켓이 JWT 모양(점 3부분)이 아님
    expect(parseOAuthState('google.abc.a.b')).toBeNull();
  });
});
