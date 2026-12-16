// 앱의 최상위 모듈. core와 domains의 모듈을 조립하고 전역 가드를 등록한다.
// (Flask의 app/__init__.py create_app()에서 확장 연결 + Blueprint 등록하던 부분)
//
// [폴더 구조]
//   core/     모든 도메인이 같이 쓰는 기반: 설정(config)·오류(errors)·외부 연결(infra)·공통(common)
//   domains/  기능 단위 폴더. 한 도메인의 컨트롤러·서비스·요청 DTO(schema)·응답 모양(model)이 한 폴더에 있다
//             예) domains/auth/ = auth.controller.ts · auth.service.ts · auth.schema.ts ...
//
// [조립 순서]
//   ConfigModule    .env 읽기 + 검증 (core/config/env.validation.ts). 값이 틀리면 서버가 아예 안 뜬다
//   ThrottlerModule rate limit 기본값
//   InfraModule     DB·메일·JWT·작업 큐·AI (core/infra/)
//   ServicesModule  모든 도메인의 서비스 (domains/services.module.ts)
//   ApiModule       모든 도메인의 컨트롤러 = URL (domains/api.module.ts)
//
// 새 도메인을 추가할 때 이 파일은 고칠 필요가 없다.
// domains/services.module.ts와 domains/api.module.ts에만 한 줄씩 추가한다.
import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import { ApiModule } from './domains/api.module';
import { JwtAuthGuard } from './core/common/guards/jwt-auth.guard';
import { validateEnv, type Env } from './core/config/env.validation';
import { queueConnection } from './core/infra/queue/queues';
import { RedisThrottlerStorage } from './core/infra/redis-throttler.storage';
import Redis from 'ioredis';
import { InfraModule } from './core/infra/infra.module';
import { ServicesModule } from './domains/services.module';
import { WorkersModule } from './workers.module';

@Module({
  imports: [
    // isGlobal: 어디서든 ConfigService 주입 가능 / cache: 한 번 읽은 값은 메모리에 보관
    ConfigModule.forRoot({ isGlobal: true, cache: true, validate: validateEnv }),
    // 기본 rate limit: 같은 IP에서 API별 분당 120회. 로그인 등은 컨트롤러에서 @Throttle로 더 좁힌다
    // 기록은 Redis에 둔다 (재시작·여러 대에서도 같은 한도, core/infra/redis-throttler.storage.ts).
    // 테스트는 메모리 저장소: 테스트 파일들이 같은 Redis를 나눠 쓰면 서로의 횟수가 섞여 429가 들쭉날쭉 난다
    ThrottlerModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService<Env, true>) => ({
        throttlers: [{ ttl: 60_000, limit: 120 }],
        storage:
          config.get('NODE_ENV', { infer: true }) === 'test'
            ? undefined
            : new RedisThrottlerStorage(
                new Redis(queueConnection(config.get('REDIS_URL', { infer: true }))),
              ),
      }),
    }),
    InfraModule,
    ServicesModule,
    ApiModule,
    // 작업 큐 워커·주기 정리·시작 시 채우기 (AI 시안 생성, 메일 발송 …). PROCESS_ROLE=api인 API 컨테이너에서는 빼고
    // 워커 컨테이너(dist/worker.js)에서만 돈다 (#17): API 재시작이 백필·정리 시작을 기다리지 않고, 정리가 한 곳에서만 돈다.
    // 개발·테스트(all)는 지금처럼 한 프로세스에서 둘 다 돈다
    ...(process.env.PROCESS_ROLE === 'api' ? [] : [WorkersModule]),
  ],
  providers: [
    // APP_GUARD로 등록하면 모든 API에 자동 적용된다. 배열 순서대로 실행된다.
    // 1) rate limit 먼저 → 토큰 검사(DB 조회)까지 가기 전에 과도한 요청을 걸러낸다
    { provide: APP_GUARD, useClass: ThrottlerGuard },
    // 2) 로그인 검사. @Public()이 붙은 API만 통과시킨다 (core/common/guards/jwt-auth.guard.ts)
    { provide: APP_GUARD, useClass: JwtAuthGuard },
  ],
})
export class AppModule {}
