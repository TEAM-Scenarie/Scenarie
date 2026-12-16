# Scenarie_BE

Scenarié 백엔드 (NestJS · Prisma · MySQL · Redis/BullMQ).

```powershell
npm.cmd install
Copy-Item .env.example .env   # 값의 뜻은 .env.example 주석
npm.cmd run db:up             # MySQL 127.0.0.1:3307 + Redis 6379 (docker/compose.yml)
npm.cmd run prisma:migrate
npm.cmd run start:dev         # http://localhost:3000/api/v1
```

| 폴더 | 내용 |
| --- | --- |
| `src/` | 앱 코드 (`core/` 공용 기반, `domains/` 기능별, `admin/` 관리자 서버, `cli/` 운영자 명령) |
| `prisma/` | 데이터 모델·마이그레이션 |
| `test/` | e2e 테스트 |
| `docker/` | `compose.yml` · `Dockerfile` · MySQL 초기화 SQL |
| `.github/` | CI |

API 문서·실행·배포·코드 설명은 팀 문서 웹페이지(`Scenarie-문서/`의 `api.html` · `be-guide.html` · `code-be.html`)에 있습니다.

## 코드를 고칠 때 지킬 것

- **사진 칸은 기본으로 읽지 않습니다.** `users.avatar`·`banner`, `workspaces.icon`은 `PrismaService`의 `omit`으로 빠져 있습니다
  (`src/core/infra/prisma/prisma.service.ts`). 응답에 사진을 담는 쿼리는 `select: { avatar: true }` 또는
  `omit: { avatar: false }`(작업실은 `icon`)로 다시 읽어야 합니다. 빠뜨리면 `iconDataUrl`(`src/domains/workspaces/workspace-icon.ts`)이
  개발·테스트에서 바로 오류를 내고, 운영에서는 경고 로그를 한 번 남깁니다. 사진을 보여 주는 새 API를 만들면
  `test/photo-omit.e2e-spec.ts`에 확인을 한 줄 더해 주세요.
