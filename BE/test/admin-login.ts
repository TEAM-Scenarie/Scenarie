// 관리자 서버 e2e 테스트가 같이 쓰는 도우미: 관리자 계정 만들기, 이메일·비밀번호·2단계 인증 코드로 로그인, 테스트 파일끼리 차례로 돌기.
//
// [차례로 돌기 (adminLock)]
//   e2e 파일은 여러 프로세스에서 동시에 돌고 같은 테스트 DB를 쓴다. 관리자 계정 표(admin_users)는 "0명일 때만 첫 관리자 만들기"처럼
//   표 전체를 보는 규칙이 있어, 다른 파일이 그 사이에 관리자를 만들면 결과가 바뀐다. 그래서 관리자 서버 e2e 파일은 모두 MySQL의
//   이름 붙은 잠금(GET_LOCK)을 잡고 돈다 (관리자 파일끼리만 차례로, 다른 e2e 파일과는 그대로 동시에).
//   GET_LOCK은 연결에 묶이므로 연결 하나짜리(connection_limit=1) Prisma 클라이언트로 잡고 끝날 때 놓는다.
import { AdminRole, PrismaClient } from '../src/generated/prisma/client';
import { prismaAdapter } from '../src/core/infra/prisma/prisma.service';
import request from 'supertest';
import type { App } from 'supertest/types';
import { newPublicId } from '../src/core/common/utils/crypto';
import { hashPassword } from '../src/core/common/utils/password';
import { hotp, newTotpSecret, sealSecret, totpStep } from '../src/admin/totp';

// ConfigModule이 앱을 만들 때 읽으므로 테스트 파일이 이 파일을 불러오는 순간(앱을 만들기 전) 넣는다
export const SECRET_KEY = 'e2e-admin-secret-key-0123456789abcdefghijklmnop';
process.env.ADMIN_SECRET_KEY ??= SECRET_KEY;

/** 잠금을 기다릴 수 있는 시간. beforeAll의 시간 제한도 이만큼 준다 (jest 기본 30초로는 앞 파일을 기다리지 못한다) */
export const LOCK_WAIT_MS = 10 * 60 * 1000;

export async function adminLock(): Promise<() => Promise<void>> {
  const url = new URL(process.env.DATABASE_URL ?? '');
  url.searchParams.set('connection_limit', '1');
  const db = new PrismaClient({ adapter: prismaAdapter(url.toString()) });
  try {
    const [row] = await db.$queryRaw<{ ok: bigint | number | null }[]>`
      SELECT GET_LOCK('scenarie_admin_e2e', ${LOCK_WAIT_MS / 1000}) AS ok`;
    if (Number(row?.ok) !== 1) throw new Error('관리자 e2e 잠금을 잡지 못했어요');
  } catch (e) {
    await db.$disconnect(); // 잠금을 못 잡으면 놓을 함수도 돌려주지 않으므로 여기서 연결을 닫는다
    throw e;
  }
  return async () => {
    await db.$queryRaw`SELECT RELEASE_LOCK('scenarie_admin_e2e')`;
    await db.$disconnect();
  };
}

export interface TestAdmin {
  publicId: string;
  username: string;
  password: string;
  secret: Buffer;
}

type Db = Pick<PrismaClient, 'adminUser'>;

/** DB에 바로 관리자를 만든다 (기본: 2단계 인증을 켠 계정). 아이디는 실행마다 달라지게 tag + 시각 + 무작위 (32자 안) */
export async function createAdmin(
  db: Db,
  role: AdminRole,
  opts: { tag?: string; totp?: boolean; mustChangePassword?: boolean } = {},
): Promise<TestAdmin> {
  const username = `${(opts.tag ?? role.toLowerCase()).slice(0, 12)}.${Date.now()}.${Math.random().toString(36).slice(2, 7)}`;
  const password = 'e2e-admin-password-123';
  const secret = newTotpSecret();
  const totp = opts.totp ?? true;
  const a = await db.adminUser.create({
    data: {
      publicId: newPublicId(),
      username,
      name: `${role} 테스트`,
      role,
      passwordHash: await hashPassword(password),
      mustChangePassword: opts.mustChangePassword ?? false,
      totpSecret: totp ? sealSecret(secret, process.env.ADMIN_SECRET_KEY!) : null,
      totpEnabledAt: totp ? new Date() : null,
    },
  });
  return { publicId: a.publicId, username, password, secret };
}

/**
 * 아직 쓰지 않은 칸의 코드. 같은 코드는 두 번 받지 않으므로(totp_last_step) 같은 계정으로 30초 안에 두 번 로그인하면
 * 다음 칸(+1, 서버가 받는 범위 안)의 코드를 쓴다. 그 칸도 이미 썼으면 칸이 바뀔 때까지 기다린다.
 */
export async function freshCode(db: Db, a: TestAdmin): Promise<string> {
  for (;;) {
    const row = await db.adminUser.findUniqueOrThrow({ where: { publicId: a.publicId } });
    const now = totpStep(Date.now());
    const step = Math.max(now, (row.totpLastStep ?? -1) + 1);
    if (step <= now + 1) return hotp(a.secret, step);
    await new Promise((r) => setTimeout(r, 1000));
  }
}

export const XRW = { 'x-requested-with': 'scenarie-admin' };

/** 이메일·비밀번호 → (코드) → 세션 쿠키 'scn_admin=...' */
export async function login(http: App, db: Db, a: TestAdmin): Promise<string> {
  const first = await request(http)
    .post('/api/auth/login')
    .set(XRW)
    .send({ username: a.username, password: a.password })
    .expect(200);
  const body = first.body as { data: { needTotp: boolean; challenge?: string } };
  let res = first;
  if (body.data.needTotp) {
    res = await request(http)
      .post('/api/auth/totp')
      .set(XRW)
      .send({ challenge: body.data.challenge, code: await freshCode(db, a) })
      .expect(200);
  }
  return sessionCookie(res);
}

export function sessionCookie(res: request.Response): string {
  const raw = res.headers['set-cookie'] as unknown as string[] | undefined;
  const c = raw?.find((v) => v.startsWith('scn_admin='));
  if (!c) throw new Error('세션 쿠키가 없어요');
  return c.split(';')[0];
}

/** 로그인한 관리자로 부르는 요청 (쓰기에는 x-requested-with를 붙인다) */
export const as =
  (http: App, cookie: string) =>
  (method: 'get' | 'post' | 'patch' | 'put' | 'delete', path: string) => {
    const r = request(http)[method](path).set('Cookie', cookie);
    return method === 'get' ? r : r.set(XRW);
  };
