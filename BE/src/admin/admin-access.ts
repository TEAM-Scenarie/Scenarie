// 로컬 관리자 서버(src/admin)의 접근 확인. (05_admin_access.md: 관리자 기능은 서버 로컬·VPN에서만)
//
// [두 겹으로 막는 이유]
//   1) 루프백 또는 허용한 대역에서 온 접속만: 관리자 서버는 127.0.0.1(+ ZeroTier 주소, 아래)에만 열리므로(main.ts listen)
//      원래 다른 컴퓨터에서는 닿지 않는다. 그래도 누가 실수로 0.0.0.0으로 열거나, 같은 컴퓨터의 프록시가 바깥 요청을
//      넘겨주는 설정을 해도 막히도록 요청마다 "연결한 쪽의 주소"(소켓 주소)가 루프백이거나 허용 대역 안인지 다시 본다.
//      X-Forwarded-For는 보지 않는다: 아무나 보낼 수 있는 헤더라 믿으면 바깥 요청이 127.0.0.1인 척할 수 있다
//      (관리자 앱의 trust proxy는 기록용 req.ip에만 쓰고, 이 확인은 소켓 주소만 본다).
//   2) 관리자 계정 로그인(admin-auth.guard.ts): 같은 컴퓨터의 다른 프로그램·다른 사용자 계정도 루프백으로 접속할 수 있다.
//      그래서 사람마다 계정 + 2단계 인증으로 로그인한 세션(쿠키 scn_admin)이 있어야 API를 쓴다. 역할별로 쓸 수 있는 API가 다르다.
//   화면 파일(/api가 아닌 GET, admin-web.ts)은 1)만 본다. 화면 자체에는 데이터가 없고, 로그인한 뒤 API를 부를 때 2)를 거친다.
//
// [ZeroTier로 다른 컴퓨터에서 열기]  ADMIN_ZEROTIER=auto(기본)
//   운영자가 서버 앞에 앉지 않고 자기 노트북에서 관리자 화면을 쓰려면 사설망(VPN)이 필요하다. ZeroTier는 컴퓨터마다
//   가상 네트워크 카드(Windows 'ZeroTier One [네트워크 id]', Linux 'zt…')를 만들고, 같은 네트워크에 승인된 컴퓨터끼리만
//   그 카드의 주소(예: 10.147.17.0/24)로 통한다. 그래서 시작할 때 그 카드를 찾아
//     - 그 카드의 IPv4 주소에도 같은 포트로 연다 (인터넷 쪽 카드나 0.0.0.0에는 열지 않는다)
//     - 그 카드의 대역(주소 + 넷마스크) 안에서 온 접속을 허용한다
//   ZeroTier 네트워크에 들어오는 것 자체는 ZeroTier 관리 화면에서 운영자가 승인해야 하고, 들어와도 2) 로그인해야 API를 쓴다.
//   ZeroTier가 없거나 꺼져 있으면 찾는 카드가 없어 127.0.0.1만 열린다 (지금까지와 같음). 끄려면 ADMIN_ZEROTIER=off.
//   다른 VPN(WireGuard 등)이나 직접 정한 주소는 ADMIN_BIND(열 주소)와 ADMIN_ALLOW_CIDRS(허용 대역)로 손으로 정한다.
//   카드는 시작할 때 한 번만 찾는다: ZeroTier를 나중에 켰으면 관리자 서버를 다시 켠다.
import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Request } from 'express';
import { createHash, timingSafeEqual } from 'node:crypto';
import { networkInterfaces, NetworkInterfaceInfo } from 'node:os';
import { Env } from '../core/config/env.validation';
import { AppException } from '../core/errors';

type Interfaces = NodeJS.Dict<NetworkInterfaceInfo[]>;

/** 관리자 서버가 더 열 주소(127.0.0.1 말고)와 허용할 대역 */
export interface AdminNetwork {
  binds: string[]; // IPv4 주소. 127.0.0.1은 main.ts가 늘 연다
  allow: string[]; // 'a.b.c.d/n' (루프백은 따로 늘 허용)
}

/** 소켓 주소가 루프백인지 (127.0.0.0/8, ::1, IPv4가 섞인 IPv6 표기 ::ffff:127.x.x.x) */
export function isLoopback(address: string | undefined): boolean {
  if (!address) return false;
  const v4 = address.startsWith('::ffff:') ? address.slice('::ffff:'.length) : address;
  return v4 === '::1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(v4);
}

/** 'a.b.c.d' → 32비트 부호 없는 정수. IPv4가 아니면 null (::ffff:로 감싼 IPv4는 벗겨서 읽는다) */
function ipv4(address: string): number | null {
  const m = /^(?:::ffff:)?(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/i.exec(address);
  if (!m) return null;
  const parts = m.slice(1).map(Number);
  if (parts.some((n) => n > 255)) return null;
  return parts.reduce((acc, n) => acc * 256 + n, 0);
}

/**
 * 주소가 IPv4 대역('10.147.17.0/24') 안인지. 대역의 호스트 자리(10.147.17.5/24의 .5)는 무시한다:
 * ZeroTier 카드의 cidr 값은 '내 주소/24' 모양이라 그대로 넘겨도 대역으로 읽히게.
 * 비트 연산(>>>)은 32비트라 /0도 바르게 계산한다 (mask 0 → 모든 주소). 다만 /8보다 넓은 대역은 설정 검증이 막는다.
 */
export function inCidr(address: string | undefined, cidr: string): boolean {
  const [net, bits, ...rest] = cidr.split('/');
  const prefix = Number(bits);
  const a = address ? ipv4(address) : null;
  const n = ipv4(net);
  if (
    a === null ||
    n === null ||
    rest.length ||
    !Number.isInteger(prefix) ||
    prefix < 0 ||
    prefix > 32
  ) {
    return false;
  }
  const mask = prefix === 0 ? 0 : (~0 << (32 - prefix)) >>> 0;
  return (a & mask) >>> 0 === (n & mask) >>> 0;
}

/** 그 접속을 받아도 되는지: 루프백이거나 허용 대역 안 (위 1). X-Forwarded-For는 보지 않는다 */
export function remoteAllowed(address: string | undefined, allow: string[]): boolean {
  return isLoopback(address) || allow.some((c) => inCidr(address, c));
}

/** ZeroTier 가상 카드 이름인지 (Windows 'ZeroTier One [8056c2e21c000001]', Linux 'ztabcdef12') */
const isZeroTier = (name: string) => /zerotier/i.test(name) || /^zt[0-9a-z]+$/i.test(name);

/**
 * ZeroTier 카드의 IPv4 주소와 대역. 내부(루프백) 주소와 IPv6는 뺀다 (IPv6까지 열 필요가 없고, 대역 계산을 IPv4로만 두려고).
 * cidr가 null인 항목(넷마스크를 읽지 못함)은 대역을 알 수 없어 뺀다.
 */
export function zerotierNets(
  ifaces: Interfaces,
): { name: string; address: string; cidr: string }[] {
  const out: { name: string; address: string; cidr: string }[] = [];
  for (const [name, list] of Object.entries(ifaces)) {
    if (!isZeroTier(name)) continue;
    for (const i of list ?? []) {
      if (i.family === 'IPv4' && !i.internal && i.cidr) {
        out.push({ name, address: i.address, cidr: i.cidr });
      }
    }
  }
  return out;
}

/**
 * .env 설정 + 지금 컴퓨터의 네트워크 카드 → 더 열 주소와 허용 대역 (main.ts·AccessGuard·admin.module이 같이 쓴다).
 * 0.0.0.0(모든 카드)은 설정 검증이 막고, 여기서도 한 번 더 빼서 어떤 경로로도 모든 카드에 열리지 않게 한다.
 */
export function adminNetwork(
  env: Pick<Env, 'ADMIN_ZEROTIER' | 'ADMIN_ALLOW_CIDRS' | 'ADMIN_BIND'>,
  ifaces: Interfaces = networkInterfaces(),
): AdminNetwork {
  const zt = env.ADMIN_ZEROTIER === 'auto' ? zerotierNets(ifaces) : [];
  const binds = [...new Set([...zt.map((z) => z.address), ...env.ADMIN_BIND])].filter(
    (a) => a !== '0.0.0.0' && !isLoopback(a),
  );
  const allow = [...new Set([...zt.map((z) => z.cidr), ...env.ADMIN_ALLOW_CIDRS])];
  return { binds, allow };
}

/** ConfigService의 세 값으로 adminNetwork (세 곳이 같은 값을 읽게 한곳에 둔다) */
export const adminNetworkOf = (config: ConfigService<Env, true>): AdminNetwork =>
  adminNetwork({
    ADMIN_ZEROTIER: config.get('ADMIN_ZEROTIER', { infer: true }),
    ADMIN_ALLOW_CIDRS: config.get('ADMIN_ALLOW_CIDRS', { infer: true }),
    ADMIN_BIND: config.get('ADMIN_BIND', { infer: true }),
  });

/**
 * 받은 토큰이 설정값과 같은지 일정한 시간에 비교한다. 첫 관리자 만들기(ADMIN_TOKEN 확인)에만 쓴다 (admin-auth.service.ts bootstrap).
 * 문자열 ===는 처음 다른 글자에서 멈춰, 응답 시간 차이로 앞 글자부터 하나씩 맞혀 볼 수 있다.
 * timingSafeEqual은 길이가 같아야 하므로 양쪽을 SHA-256(32바이트)으로 바꿔 비교한다 (길이도 새지 않는다).
 */
export function tokenMatches(given: unknown, expected: string | undefined): boolean {
  if (typeof given !== 'string' || !given || !expected) return false;
  const a = createHash('sha256').update(given).digest();
  const b = createHash('sha256').update(expected).digest();
  return timingSafeEqual(a, b);
}

export const NOT_ALLOWED_MESSAGE = '이 컴퓨터나 허용한 사설망(ZeroTier 등)에서만 쓸 수 있어요.';

/** 모든 관리자 요청: 루프백 또는 허용 대역에서 온 접속만 (위 1). 허용 대역은 서버를 만들 때 한 번 정한다 */
@Injectable()
export class AccessGuard implements CanActivate {
  private readonly allow: string[];

  constructor(config: ConfigService<Env, true>) {
    this.allow = adminNetworkOf(config).allow;
  }

  canActivate(ctx: ExecutionContext): boolean {
    const req = ctx.switchToHttp().getRequest<Request>();
    if (!remoteAllowed(req.socket.remoteAddress, this.allow)) {
      throw new AppException('FORBIDDEN', NOT_ALLOWED_MESSAGE);
    }
    return true;
  }
}
