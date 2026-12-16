# Node.js 버전은 정확히 고정한다. "24-alpine"처럼 두면 예전에 받아 둔 이미지로 빌드될 수 있어
# 보안 수정이 들어간 버전인지 보장되지 않는다. 올릴 때는 두 FROM 줄을 같이 바꾼다.
# 24: CI(.github/workflows/ci.yml)와 같은 런타임에서 돌게 (Nest 12 ESM 테스트가 24.9+를 요구해 CI가 먼저 24로 갔다, #26)
# ---- build ----
FROM node:24.22.3-alpine AS build
WORKDIR /app
COPY package*.json ./
RUN if [ -f package-lock.json ]; then npm ci; else npm install; fi
COPY prisma ./prisma
COPY prisma.config.ts ./
# Prisma 7: 클라이언트 코드를 src/generated/prisma에 만든다 (아래 COPY src는 파일을 더할 뿐 지우지 않는다)
RUN npx prisma generate
COPY tsconfig*.json nest-cli.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

# ---- runtime ----
FROM node:24.22.3-alpine
WORKDIR /app
ENV NODE_ENV=production
# libuv 스레드 풀(기본 4개)을 argon2(로그인 해시)·sharp(이미지)·파일 읽기쓰기·DNS가 나눠 쓴다.
# 4개면 로그인 4건이 동시에 들어올 때 업로드·다운로드가 멈췄다 (#17)
ENV UV_THREADPOOL_SIZE=16
RUN addgroup -S app && adduser -S app -G app
COPY --from=build --chown=app:app /app/node_modules ./node_modules
COPY --from=build --chown=app:app /app/dist ./dist
COPY --from=build --chown=app:app /app/prisma ./prisma
# 시작할 때 prisma migrate deploy가 DB 주소를 이 파일에서 읽는다 (Prisma 7). prisma CLI는 dependencies라 prune 뒤에도 남는다
COPY --from=build --chown=app:app /app/prisma.config.ts ./
COPY --chown=app:app package.json ./
RUN mkdir -p uploads && chown app:app uploads
USER app
EXPOSE 3000
# 시작할 때 마이그레이션을 돌리지 않는다 (#17): compose의 migrate 서비스가 한 번 돌리고 끝나면 api·worker가 뜬다.
# API를 다시 띄울 때마다 prisma CLI를 띄워 DB를 확인하던 몇 초가 사라진다. 워커는 command: node dist/worker
# node가 PID 1의 자식으로 신호(SIGTERM)를 직접 받는다 (init은 compose의 init: true = tini)
CMD ["node", "dist/main"]
