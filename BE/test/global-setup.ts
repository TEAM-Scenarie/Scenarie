// e2e 테스트 전체가 시작되기 전에 한 번 실행된다. (jest-e2e.json의 globalSetup)
//   1) 테스트 DB에 마이그레이션 적용 (DB가 없으면 Prisma가 만든다)
//   2) 테스트 DB의 모든 테이블을 비운다 → 매번 깨끗한 상태에서 시작
//   3) 테스트용 Redis DB와 파일 폴더도 비운다
// 개발 DB·개발 Redis(0번)·uploads 폴더는 건드리지 않는다. (e2e-env.ts 참고)
import { PrismaClient } from '../src/generated/prisma/client';
import { prismaAdapter } from '../src/core/infra/prisma/prisma.service';
import { execSync } from 'node:child_process';
import { rm } from 'node:fs/promises';
import { Redis } from 'ioredis';
import { loadDotEnv, testEnv } from './e2e-env';

export default async function globalSetup(): Promise<void> {
  loadDotEnv();
  const env = testEnv();

  // 성공했을 때의 출력은 테스트 로그를 어지럽히기만 하므로 보이지 않게 모아 두되('pipe'),
  // 실패했을 때는 Prisma가 알려 준 원인(실패한 마이그레이션 기록, DB 연결 실패, 권한 부족 등)을 오류에 붙여 다시 던진다.
  // stdio를 'ignore'로 두면 오류 메시지가 "Command failed" 한 줄뿐이라 원인을 알 수 없다.
  // (CI의 migrate 단계는 개발용 DB 이름에 적용되므로, 테스트 DB(_test)의 문제는 여기서만 드러난다)
  try {
    execSync('npx prisma migrate deploy', {
      env: { ...process.env, DATABASE_URL: env.DATABASE_URL },
      stdio: 'pipe',
    });
  } catch (e) {
    const err = e as Error & { stdout?: Buffer | null; stderr?: Buffer | null };
    const output = [err.stdout, err.stderr]
      .map((b) => b?.toString().trim())
      .filter(Boolean)
      .join('\n');
    throw new Error(`테스트 DB 마이그레이션에 실패했어요.\n${output || err.message}`, {
      cause: e,
    });
  }

  const prisma = new PrismaClient({ adapter: prismaAdapter(env.DATABASE_URL) });
  try {
    const tables = await prisma.$queryRaw<{ name: string }[]>`
      SELECT table_name AS name FROM information_schema.tables
      WHERE table_schema = DATABASE() AND table_name <> '_prisma_migrations'`;
    // 외래 키 순서와 관계없이 비우려고 검사를 잠시 끈다 (같은 연결에서만 적용되도록 트랜잭션 안에서)
    await prisma.$transaction(
      async (tx) => {
        await tx.$executeRawUnsafe('SET FOREIGN_KEY_CHECKS = 0');
        // 테이블 이름은 information_schema에서 읽은 값이라 외부 입력이 섞이지 않는다
        for (const { name } of tables) await tx.$executeRawUnsafe(`TRUNCATE TABLE \`${name}\``);
        await tx.$executeRawUnsafe('SET FOREIGN_KEY_CHECKS = 1');
        // 표가 80개 가까이 늘어 TRUNCATE 전체가 기본 5초를 넘기는 때가 있었다(Windows Docker) → 넉넉히
      },
      { timeout: 120_000, maxWait: 30_000 },
    );
  } finally {
    await prisma.$disconnect();
  }

  const redis = new Redis(env.REDIS_URL, { lazyConnect: true });
  try {
    await redis.connect();
    await redis.flushdb(); // 테스트용 번호의 DB만 비운다
  } finally {
    redis.disconnect();
  }

  await rm(env.STORAGE_LOCAL_ROOT, { recursive: true, force: true });
}
