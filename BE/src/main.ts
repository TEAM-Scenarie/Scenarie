// 서버 시작점. `npm run start:dev` 하면 이 파일의 bootstrap()이 실행된다.
// (Flask의 run.py + create_app()의 앱 설정 부분)
//
// 공통 설정(보안 헤더, 쿠키, CORS, URL 접두사, 검증, 응답·오류 형식)은 app.setup.ts에 있다.
// 여기서는 실제 서버에만 필요한 것(종료 처리, Swagger 문서, 포트 열기)만 한다.
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { AppModule } from './app.module';
import { setupApp } from './app.setup';
import { Env } from './core/config/env.validation';

async function bootstrap() {
  // bodyParser: false → Nest가 기본 JSON·폼(urlencoded) 파서를 붙이지 않는다.
  // 본문 파서는 setupApp(app.setup.ts)이 직접 정한다 (JSON만, 100KB, 압축 본문 거절). 폼 파서는 쓰지 않는다
  const app = await NestFactory.create<NestExpressApplication>(AppModule, { bodyParser: false });
  const config = app.get(ConfigService<Env, true>);

  setupApp(app);
  app.enableShutdownHooks(); // 종료 신호 시 PrismaService.onModuleDestroy() 등 정리 작업 실행

  // Swagger 문서는 개발·테스트 환경에서만 노출 (운영에서 API 구조를 공개하지 않기 위함)
  if (config.get('NODE_ENV', { infer: true }) !== 'production') {
    const doc = new DocumentBuilder()
      .setTitle('Scenarié API')
      .setVersion('0.1.0')
      .addBearerAuth() // 문서 화면에서 Authorize 버튼으로 Access Token을 넣고 테스트할 수 있다
      .build();
    SwaggerModule.setup('api/docs', app, () => SwaggerModule.createDocument(app, doc));
  }

  const port = config.get('PORT', { infer: true });
  await app.listen(port, config.get('HOST', { infer: true }));
  Logger.log(`🚀 http://localhost:${port}/api  (docs: /api/docs)`, 'Bootstrap');
}

void bootstrap();
