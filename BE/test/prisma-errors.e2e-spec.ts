// Prisma 7 + mariadb 드라이버 어댑터에서 DB 오류가 우리가 기대는 모양으로 오는지 (테스트 DB에서 실제로 일으킨다)
//   - 교착(MySQL 1213): isRetryableTxError가 true여야 탈퇴·초대 수락 등이 다시 시도한다 (core/common/utils/retryable-tx.ts)
//   - UNIQUE 위반: P2002여야 코드 등록·멱등성 처리가 409로 바꾼다
// 어댑터는 직접 쓴 SQL의 오류를 따로 바꿔 넘기므로(예전 엔진과 다를 수 있다), 업그레이드 때마다 여기서 확인한다
import { PrismaClient } from '../src/generated/prisma/client';
import { prismaAdapter } from '../src/core/infra/prisma/prisma.service';
import { isRetryableTxError, uniqueIndexOf } from '../src/core/common/utils/retryable-tx';

const run = Date.now();

describe('DB 오류 모양 (Prisma 7 어댑터)', () => {
  let a: PrismaClient;
  let b: PrismaClient;
  const ids: bigint[] = [];

  beforeAll(async () => {
    a = new PrismaClient({ adapter: prismaAdapter() });
    b = new PrismaClient({ adapter: prismaAdapter() });
    for (const n of [1, 2]) {
      const u = await a.user.create({
        data: {
          publicId: `01PER${String(run).slice(-12)}00000000${n}`,
          email: `per-${n}.${run}@example.com`,
          name: `per${n}`,
        },
      });
      ids.push(u.id);
    }
  });

  afterAll(async () => {
    await a.user.deleteMany({ where: { id: { in: ids } } });
    await a.$disconnect();
    await b.$disconnect();
  });

  it('두 트랜잭션이 행을 반대 순서로 잠가 교착이 나면 isRetryableTxError가 true', async () => {
    const [x, y] = ids;
    const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const lock = (db: PrismaClient, first: bigint, second: bigint) =>
      db.$transaction(
        async (tx) => {
          await tx.$queryRaw`SELECT id FROM users WHERE id = ${first} FOR UPDATE`;
          await wait(300); // 상대가 첫 행을 잡을 때까지
          await tx.$queryRaw`SELECT id FROM users WHERE id = ${second} FOR UPDATE`;
        },
        { timeout: 10_000 },
      );
    const results = await Promise.allSettled([lock(a, x, y), lock(b, y, x)]);
    const failed = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(failed).toHaveLength(1); // 하나는 교착으로 취소되고 하나는 끝난다
    expect(isRetryableTxError(failed[0].reason)).toBe(true);
  });

  it('UNIQUE 위반은 P2002', async () => {
    const dup = a.user.create({
      data: {
        publicId: `01PER${String(run).slice(-12)}000000099`,
        email: `per-1.${run}@example.com`,
        name: 'dup',
      },
    });
    const e = (await dup.catch((x: unknown) => x)) as {
      code?: string;
      meta?: { target?: unknown };
    };
    expect(e.code).toBe('P2002');
    // 어느 UNIQUE가 걸렸는지 meta.target으로 가린다 (oauth.service.ts 이메일, users/uid.ts uid)
    expect(uniqueIndexOf(e as never)).toContain('email');
  });
});
