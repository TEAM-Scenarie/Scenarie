// 로컬 관리자 서버 시작점. API 서버(src/main.ts)와 따로 띄운다.
//   개발: npm run admin:web:dev   운영: npm run build 후 npm run admin:web   → http://127.0.0.1:3100/ (ADMIN_PORT)
//   ZeroTier가 켜져 있으면 그 주소에도 같은 포트로 연다 (admin-access.ts [ZeroTier로 다른 컴퓨터에서 열기])
//
// [API 서버 안에서 같이 띄우지 않고 따로 두는 이유]
//   - API 서버는 운영에서 docker 컨테이너 안에 0.0.0.0으로 뜬다. 그 안에서 127.0.0.1에 연 포트는 서버 주인도 닿을 수 없고,
//     닿게 하려고 포트를 내보내면 "로컬 전용"이 깨진다. 따로 띄우면 운영자가 서버에 접속해 필요할 때만 켜고 끈다.
//   - 관리자 기능이 공개 API 프로세스에 아예 들어 있지 않으므로, API 서버 설정을 잘못 건드려도 관리자 API가 바깥에 열릴 일이 없다.
//   - 작업 큐 워커는 띄우지 않는다 (API 서버와 같이 돌면 같은 작업을 두 프로세스가 나눠 가져간다).
//
// [ADMIN_SECRET_KEY가 없으면]  안내 한 줄을 남기고 끝낸다. 2단계 인증 비밀값을 암호화할 키 없이 관리자 서버를 열지 않는다.
//   ADMIN_TOKEN은 첫 관리자 만들기에만 쓰므로 없어도 서버는 뜬다 (관리자가 0명이면 화면이 ADMIN_TOKEN을 정하라고 안내한다).
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createServer as createTlsServer } from 'node:https';
import { applyHttpTimeouts } from '../app.setup';
import { Env, validateEnv } from '../core/config/env.validation';
import { adminNetworkOf } from './admin-access';
import { AdminModule, setupAdminApp } from './admin.module';

async function bootstrap() {
  // 키는 Nest 앱을 만들기 전에 본다: 앱을 만들면 DB·Redis 연결부터 열리고, 연결 중에 닫으면 오류가 난다.
  // .env를 읽어 검증까지 해 두면(validateEnv) 설정이 틀린 경우도 API 서버와 같은 문장으로 알려 준다
  try {
    process.loadEnvFile(); // 이미 있는 환경변수는 덮어쓰지 않는다 (ConfigModule과 같은 우선순위)
  } catch {
    // .env 없음 → 환경변수만 쓴다
  }
  if (!validateEnv(process.env).ADMIN_SECRET_KEY) {
    Logger.warn(
      'ADMIN_SECRET_KEY가 비어 있어 관리자 서버를 시작하지 않습니다 (.env.example 참고, openssl rand -hex 32).',
      'Admin',
    );
    return;
  }
  // 이름이 비슷한 잘못된 변수(ADMIN_ALLOWED_CIDRS)는 읽지 않는다: 허용 대역이 조용히 비어 VPN 접속이 막히므로 알려 준다
  if (process.env.ADMIN_ALLOWED_CIDRS !== undefined) {
    Logger.warn(
      'ADMIN_ALLOWED_CIDRS는 쓰지 않는 이름이에요. 허용 대역은 ADMIN_ALLOW_CIDRS에 적어 주세요 (.env.example).',
      'Admin',
    );
  }
  // bodyParser: false → 본문 파서는 setupAdminApp이 정한다 (JSON만, 100KB). main.ts와 같은 이유
  const app = await NestFactory.create<NestExpressApplication>(AdminModule, { bodyParser: false });
  const config = app.get(ConfigService<Env, true>);
  setupAdminApp(app);
  app.enableShutdownHooks();
  const port = config.get('ADMIN_PORT', { infer: true });
  // 요청 하나를 다 받는 최대 시간은 API 서버와 같은 값을 쓴다 (app.setup.ts의 applyHttpTimeouts).
  // 아래에서 따로 여는 ZeroTier·ADMIN_BIND 서버에도 똑같이 걸어, 주소에 따라 느린 요청을 끊는 기준이 달라지지 않게 한다
  const requestTimeoutSec = config.get('HTTP_REQUEST_TIMEOUT_SEC', { infer: true });
  applyHttpTimeouts(app.getHttpServer(), requestTimeoutSec);
  // 127.0.0.1은 늘 연다: 같은 컴퓨터에서 접속 (요청마다 접속 주소를 다시 보는 것은 admin-access.ts)
  await app.listen(port, '127.0.0.1');
  Logger.log(`관리자 화면: http://127.0.0.1:${port}/`, 'Admin');
  // ZeroTier·ADMIN_BIND 주소에도 같은 앱으로 연다. 0.0.0.0(모든 카드)에는 열지 않는다: 인터넷 쪽 카드에도 열리기 때문
  // (설정 검증과 adminNetwork가 두 번 막는다). 한 주소가 실패해도(카드가 막 꺼짐 등) 127.0.0.1은 그대로 쓴다
  const { binds } = adminNetworkOf(config);
  const express = app.getHttpAdapter().getInstance() as Parameters<typeof createServer>[1];
  // 이 서버들은 Nest가 모르는 서버라, 앱을 닫을 때(종료 신호·app.close) 함께 닫아 준다.
  // 127.0.0.1 서버가 닫히면 그 'close'에 맞춰 닫는다. 그대로 두면 앱(DB 연결 등)이 닫힌 뒤에도 요청을 받아 오류를 내거나,
  // 열린 포트 때문에 프로세스가 끝나지 않는다
  const extra: { close(): unknown }[] = [];
  (app.getHttpServer() as ReturnType<typeof createServer>).once('close', () => {
    for (const s of extra) s.close();
  });
  const certPath = config.get('ADMIN_TLS_CERT', { infer: true });
  const keyPath = config.get('ADMIN_TLS_KEY', { infer: true });
  const tls =
    certPath && keyPath ? { cert: readFileSync(certPath), key: readFileSync(keyPath) } : null;
  const scheme = tls ? 'https' : 'http';
  for (const ip of binds) {
    const server = tls ? createTlsServer(tls, express) : createServer(express);
    applyHttpTimeouts(server, requestTimeoutSec);
    extra.push(server);
    server.once('error', (e) =>
      Logger.warn(`관리자 화면을 ${ip}:${port}에 열지 못했어요: ${e.message}`, 'Admin'),
    );
    server.listen(port, ip, () => Logger.log(`관리자 화면: ${scheme}://${ip}:${port}/`, 'Admin'));
  }
}

void bootstrap();
