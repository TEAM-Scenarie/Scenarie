// Prisma CLI 설정 (Prisma 7부터 DB 주소는 schema.prisma가 아니라 여기서 읽는다).
// Prisma 7은 .env를 스스로 읽지 않는다: 로컬에서는 Node 내장 loadEnvFile로 읽고, 서버(Docker)는 환경 변수로 받으므로 파일이 없어도 된다
import { defineConfig } from 'prisma/config';

try {
  process.loadEnvFile();
} catch {
  // .env가 없으면(서버·CI) 이미 들어 있는 환경 변수를 쓴다
}

export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: { path: 'prisma/migrations' },
  datasource: {
    url: process.env.DATABASE_URL!,
    shadowDatabaseUrl: process.env.SHADOW_DATABASE_URL,
  },
});
