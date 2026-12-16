#!/usr/bin/env bash
# 끊김 없는 BE 배포 (서버의 /srv/scenarie/BE에서 실행). 코드를 올린 뒤 예전 `up -d --build` 대신 쓴다.
#
# [순서]  1) 이미지 빌드  2) 마이그레이션  3) 새 이미지로 예비 API(3001)를 띄워 healthy까지 기다림
#         4) 본 API(3000)를 새 이미지로 다시 만듦: 내려간 몇 초 동안 nginx·Caddy가 예비로 넘긴다
#         5) 나머지(워커·관리자) 갱신  6) 예비 API를 내림
# [전제]  web 컨테이너의 nginx(FE2/docker/nginx.conf)가 3000을 쓰고 3001을 backup으로 둔다.
#         web(화면)은 마지막 단계에서 새 이미지로 바뀐다: 그 1~2초는 서버 nginx가 502를 낼 수 있다 (화면 파일만 바뀌는 순간).
#         서버 폴더: /srv/scenarie/BE(여기)와 /srv/scenarie/FE2 (web 빌드 컨텍스트, compose.server.yml)
#         마이그레이션은 본 API가 바뀌기 전에 돈다: 옛 코드가 잠깐 새 스키마로 돈다 (예전 배포와 같음).
#         그래서 칸 지우기·이름 바꾸기 같은 마이그레이션은 두 번에 나눠 낸다.
set -euo pipefail
cd "$(dirname "$0")/.."
# 관리자 화면 ZeroTier 입구용 사설 인증서 (없을 때만, 10년). 브라우저에서 처음 한 번 '위험 감수하고 계속'을 누른다
TLS=/srv/scenarie/admin-tls
if [ ! -f "$TLS/cert.pem" ]; then
  mkdir -p "$TLS"
  ZT_IP=$(ip -4 -br addr | awk '/^zt/{split($3,a,"/"); print a[1]; exit}')
  openssl req -x509 -newkey rsa:2048 -nodes -days 3650 -subj "/CN=scenarie-admin" \
    -addext "subjectAltName=IP:${ZT_IP:-127.0.0.1},IP:127.0.0.1" -keyout "$TLS/key.pem" -out "$TLS/cert.pem" 2>/dev/null
  chmod 644 "$TLS/key.pem" # 컨테이너 안 app 사용자가 읽는다 (폴더는 서버 계정만 들어갈 수 있다)
  chmod 711 "$TLS"
fi
C=(docker compose -f docker/compose.yml -f docker/compose.server.yml --env-file .env)

"${C[@]}" --profile app build
"${C[@]}" --profile app up -d --wait mysql redis
"${C[@]}" --profile app run --rm --no-deps migrate
"${C[@]}" --profile standby up -d --no-deps --force-recreate --wait api-standby
# 예비가 실제로 응답하는지 한 번 더 본다 (healthcheck는 컨테이너 안에서만 확인한다)
curl -fsS -o /dev/null http://127.0.0.1:3001/api/health
"${C[@]}" --profile app up -d --no-deps --wait api
"${C[@]}" --profile app up -d --wait
"${C[@]}" --profile standby rm -sf api-standby
echo "배포 끝: $(curl -fsS -o /dev/null -w '%{http_code}' http://127.0.0.1:3000/api/health)"
