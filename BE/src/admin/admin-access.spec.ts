import { ExecutionContext } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NetworkInterfaceInfo } from 'node:os';
import { Env } from '../core/config/env.validation';
import { AppException } from '../core/errors';
import {
  AccessGuard,
  adminNetwork,
  inCidr,
  isLoopback,
  remoteAllowed,
  tokenMatches,
  zerotierNets,
} from './admin-access';

const ctxFrom = (remoteAddress: string | undefined) =>
  ({
    switchToHttp: () => ({
      // X-Forwarded-For가 127.0.0.1이어도 소켓 주소만 본다
      getRequest: () => ({
        socket: { remoteAddress },
        headers: { 'x-forwarded-for': '127.0.0.1' },
      }),
    }),
  }) as unknown as ExecutionContext;

// 이 컴퓨터에는 ZeroTier가 없어서, os.networkInterfaces()가 돌려주는 모양을 흉내 낸 가짜 카드로 본다
const v4 = (address: string, cidr: string | null, internal = false): NetworkInterfaceInfo => ({
  address,
  netmask: '255.255.255.0',
  family: 'IPv4',
  mac: '00:00:00:00:00:00',
  internal,
  cidr,
});
const v6 = (address: string): NetworkInterfaceInfo => ({
  address,
  netmask: 'ffff:ffff:ffff:ffff::',
  family: 'IPv6',
  mac: '00:00:00:00:00:00',
  internal: false,
  cidr: `${address}/64`,
  scopeid: 0,
});
const FAKE_IFACES = {
  'Loopback Pseudo-Interface 1': [v4('127.0.0.1', '127.0.0.1/8', true)],
  이더넷: [v4('192.168.0.10', '192.168.0.10/24'), v6('fe80::1')],
  'ZeroTier One [8056c2e21c000001]': [v4('10.147.17.5', '10.147.17.5/24'), v6('fd80::5')],
  ztabcdef12: [v4('172.27.0.9', '172.27.0.9/16')],
  ztbroken: [v4('172.28.0.1', null)], // 넷마스크를 읽지 못한 카드는 대역을 모르니 뺀다
};

describe('관리자 접근 확인 (admin-access)', () => {
  it('루프백 주소만 받는다', () => {
    for (const a of ['127.0.0.1', '127.1.2.3', '::1', '::ffff:127.0.0.1'])
      expect(isLoopback(a)).toBe(true);
    for (const a of [
      '10.0.0.5',
      '192.168.0.2',
      '::ffff:10.0.0.1',
      'fe80::1',
      '0.0.0.0',
      '',
      undefined,
    ]) {
      expect(isLoopback(a)).toBe(false);
    }
  });

  it('대역 계산: 넷마스크 비트만 비교하고(호스트 자리 무시), IPv4로 감싼 IPv6도 읽는다', () => {
    expect(inCidr('10.147.17.200', '10.147.17.5/24')).toBe(true);
    expect(inCidr('::ffff:10.147.17.200', '10.147.17.0/24')).toBe(true);
    expect(inCidr('10.147.18.1', '10.147.17.0/24')).toBe(false);
    expect(inCidr('172.27.255.255', '172.27.0.9/16')).toBe(true);
    expect(inCidr('172.28.0.1', '172.27.0.9/16')).toBe(false);
    expect(inCidr('10.8.0.5', '10.8.0.5/32')).toBe(true);
    expect(inCidr('10.8.0.6', '10.8.0.5/32')).toBe(false);
    // 32비트 부호 문제: 128 이상으로 시작하는 주소
    expect(inCidr('200.1.2.3', '200.1.0.0/16')).toBe(true);
    expect(inCidr('255.255.255.255', '255.255.255.0/24')).toBe(true);
    for (const bad of ['10.0.0.0', '10.0.0.0/33', '10.0.0.0/x', '10.0.0.256/24', 'fe80::/64']) {
      expect(inCidr('10.0.0.1', bad)).toBe(false);
    }
    expect(inCidr(undefined, '10.0.0.0/8')).toBe(false);
    expect(inCidr('fe80::1', '10.0.0.0/8')).toBe(false);
  });

  it('ZeroTier 카드 찾기: 이름(Windows·Linux)으로 고르고 IPv4·대역을 아는 것만', () => {
    expect(zerotierNets(FAKE_IFACES)).toEqual([
      {
        name: 'ZeroTier One [8056c2e21c000001]',
        address: '10.147.17.5',
        cidr: '10.147.17.5/24',
      },
      { name: 'ztabcdef12', address: '172.27.0.9', cidr: '172.27.0.9/16' },
    ]);
    expect(zerotierNets({ 이더넷: FAKE_IFACES['이더넷'] })).toEqual([]);
  });

  it('열 주소·허용 대역: auto면 ZeroTier 주소를 더하고, off면 손으로 정한 것만. 0.0.0.0·루프백은 열 주소에서 뺀다', () => {
    const env = { ADMIN_ZEROTIER: 'auto' as const, ADMIN_ALLOW_CIDRS: [], ADMIN_BIND: [] };
    expect(adminNetwork(env, FAKE_IFACES)).toEqual({
      binds: ['10.147.17.5', '172.27.0.9'],
      allow: ['10.147.17.5/24', '172.27.0.9/16'],
    });
    expect(
      adminNetwork(
        {
          ADMIN_ZEROTIER: 'off',
          ADMIN_ALLOW_CIDRS: ['10.8.0.0/24'],
          ADMIN_BIND: ['10.8.0.1', '0.0.0.0', '127.0.0.1'],
        },
        FAKE_IFACES,
      ),
    ).toEqual({ binds: ['10.8.0.1'], allow: ['10.8.0.0/24'] });
    // ZeroTier가 없는 컴퓨터(지금 이 PC): 127.0.0.1만
    expect(adminNetwork(env, { 이더넷: FAKE_IFACES['이더넷'] })).toEqual({ binds: [], allow: [] });
  });

  it('접속 허용: 루프백 또는 허용 대역 안. 같은 컴퓨터의 다른 카드(LAN)는 거절', () => {
    const allow = ['10.147.17.5/24'];
    expect(remoteAllowed('127.0.0.1', allow)).toBe(true);
    expect(remoteAllowed('10.147.17.77', allow)).toBe(true);
    expect(remoteAllowed('192.168.0.10', allow)).toBe(false);
    expect(remoteAllowed('203.0.113.7', [])).toBe(false);
  });

  it('가드: 허용 대역 밖의 접속은 X-Forwarded-For와 관계없이 403', () => {
    const config = {
      get: (k: keyof Env) =>
        ({ ADMIN_ZEROTIER: 'off', ADMIN_ALLOW_CIDRS: ['10.147.17.0/24'], ADMIN_BIND: [] })[
          k as string
        ],
    } as unknown as ConfigService<Env, true>;
    const guard = new AccessGuard(config);
    expect(guard.canActivate(ctxFrom('127.0.0.1'))).toBe(true);
    expect(guard.canActivate(ctxFrom('10.147.17.9'))).toBe(true);
    expect(() => guard.canActivate(ctxFrom('203.0.113.7'))).toThrow(AppException);
    expect(() => guard.canActivate(ctxFrom(undefined))).toThrow(AppException);
  });

  it('토큰은 정확히 같을 때만 맞다 (빈 값·설정 없음·배열 헤더는 틀림)', () => {
    const t = 'a'.repeat(40);
    expect(tokenMatches(t, t)).toBe(true);
    expect(tokenMatches(`${t}x`, t)).toBe(false);
    expect(tokenMatches('', t)).toBe(false);
    expect(tokenMatches(t, undefined)).toBe(false);
    expect(tokenMatches([t], t)).toBe(false);
  });
});
