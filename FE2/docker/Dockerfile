# FE2 웹 컨테이너: 화면(dist)과 관리자 화면(dist-admin)을 빌드해 nginx 이미지에 굽는다.
#   개발서버: BE/docker/compose.server.yml의 web 서비스가 이 파일로 만든다 (빌드 컨텍스트 = FE2 폴더, 제외 목록 = 옆의 Dockerfile.dockerignore) (빌드 모드 = BUILD_MODE, 기본 devserver)
#   - 화면: nginx가 127.0.0.1:8080에서 보여 주고 /api/는 같은 서버의 API(127.0.0.1:3000)로 넘긴다 (docker/nginx.conf)
#   - 관리자 화면: 관리자 서버(BE admin 컨테이너)가 직접 보여 준다. 그래서 파일만 /opt/admin-web에 담아 두고,
#     web 컨테이너가 시작할 때 공유 볼륨(admin-web)으로 복사한다 (compose.server.yml web.command)
FROM node:24.22.3-alpine AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY . .
ARG BUILD_MODE=devserver
RUN npx vite build --mode "$BUILD_MODE" --outDir dist && npx vite build --mode admin --outDir dist-admin

FROM nginx:1.29-alpine
COPY docker/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/dist /usr/share/nginx/html
COPY --from=build /app/dist-admin /opt/admin-web
