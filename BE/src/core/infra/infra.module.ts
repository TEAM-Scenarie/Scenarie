// 외부 시스템(DB, 메일, 파일 저장소, JWT, 작업 큐, AI 이미지 생성)과 연결하는 공용 객체를 한 번에 등록하는 모듈.
// (Flask의 extensions.py 역할: db, jwt 같은 확장 객체를 만들어 두고 앱 전체가 공유)
//
// [@Global()이란?]
//   보통 Nest에서는 다른 모듈의 서비스를 쓰려면 그 모듈을 imports에 넣어야 한다.
//   @Global()을 붙이면 app.module.ts에서 한 번만 import해도
//   모든 곳에서 PrismaService, MailService, StorageService, JwtService, 작업 큐, IMAGE_GENERATOR, PAYMENT_PROVIDER를 주입받을 수 있다.
//   DB·메일처럼 "어디서나 쓰는 인프라"에만 붙이고, 도메인 서비스에는 남용하지 않는다.
//
// [새 인프라 추가하는 법] 예: S3 저장소
//   1) infra/storage/에 구현 추가
//   2) 아래 providers와 exports에 등록
import { BullModule } from '@nestjs/bullmq';
import { Global, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtModule, JwtModuleOptions } from '@nestjs/jwt';
import { Env } from '../config/env.validation';
import { IMAGE_GENERATOR, ImageGenerator } from './ai/image-generator';
import { MockImageGenerator } from './ai/mock-image.generator';
import { OpenAIImageGenerator } from './ai/openai-image.generator';
import { MailService } from './mail/mail.service';
import { MockPaymentProvider } from './payments/mock-payment.provider';
import { PAYMENT_PROVIDER, PaymentProvider } from './payments/payment-provider';
import { TossPaymentsProvider } from './payments/toss-payments.provider';
import { PrismaService } from './prisma/prisma.service';
import { NoticeOutboxService } from './queue/notice-outbox.service';
import {
  AUTH_MAIL_QUEUE,
  BILLING_NOTICE_QUEUE,
  DELIVERY_NOTICE_QUEUE,
  DRAFT_REVIEW_NOTICE_QUEUE,
  ERROR_ALERT_QUEUE,
  GENERATION_QUEUE,
  INVITATION_MAIL_QUEUE,
  FailFastQueue,
  queueConnection,
  QueueWorker,
} from './queue/queues';
import { StorageService } from './storage/storage.service';

// Access Token(JWT) 서명 알고리즘과 발급자·대상. 바꾸면 이미 발급된 토큰은 모두 무효가 된다 (재로그인)
const JWT_ALGORITHM = 'HS256';
const JWT_ISSUER = 'scenarie';
const JWT_AUDIENCE = 'scenarie-api';

/** .env의 AI_PROVIDER에 맞는 이미지 생성기를 만든다 (core/infra/ai/image-generator.ts) */
const imageGeneratorProvider = {
  provide: IMAGE_GENERATOR,
  inject: [ConfigService],
  useFactory: (config: ConfigService<Env, true>): ImageGenerator => {
    if (config.get('AI_PROVIDER', { infer: true }) === 'openai') {
      // 주소·키·모델이 있는지는 env.validation.ts에서 이미 확인했다
      return new OpenAIImageGenerator(
        config.get('AI_BASE_URL', { infer: true }),
        config.get('AI_API_KEY', { infer: true }),
        config.get('AI_IMAGE_MODEL', { infer: true }),
        config.get('AI_TEXT_MODEL', { infer: true }) ?? null,
      );
    }
    return new MockImageGenerator(config.get('AI_MOCK_DELAY_MS', { infer: true }));
  },
};

/**
 * 자동결제 결제사 (core/infra/payments/payment-provider.ts). 토스 키가 있으면 토스, 없으면 개발·테스트는 가짜 결제.
 * 운영(production)인데 키가 없으면 null = 결제 꺼짐: 가짜 결제로 PRO를 공짜로 받는 길을 막는다 (구독 API 503 BILLING_UNAVAILABLE)
 */
const paymentProvider = {
  provide: PAYMENT_PROVIDER,
  inject: [ConfigService],
  useFactory: (config: ConfigService<Env, true>): PaymentProvider | null => {
    const secret = config.get('TOSS_SECRET_KEY', { infer: true });
    const client = config.get('TOSS_CLIENT_KEY', { infer: true });
    // 둘이 짝인지는 env.validation.ts가 이미 확인했다
    if (secret && client) return new TossPaymentsProvider(secret, client);
    if (config.get('NODE_ENV', { infer: true }) === 'production') return null;
    return new MockPaymentProvider();
  },
};

// @Processor 워커를 만들 때 쓸 클래스. @nestjs/bullmq는 워커에 큐의 연결 옵션(아래 queueConnection, Redis가 없으면 바로 실패)을
// 그대로 넘기므로, 워커만 끊긴 동안 기다리는 연결로 바꿔 만든다 (core/infra/queue/queues.ts QueueWorker).
// 워커는 이 모듈이 불러와진 뒤 앱 초기화(onModuleInit) 때 만들어지므로 여기서 한 번 지정하면 된다.
BullModule.workerClass = QueueWorker;
// 큐는 서버 시작 때부터 Redis가 없어도 요청을 붙들지 않게 한다 (같은 파일의 FailFastQueue)
BullModule.queueClass = FailFastQueue;

@Global()
@Module({
  imports: [
    // JWT 서명·검증 도구. registerAsync인 이유: 비밀키를 .env에서 읽어야 해서
    // ConfigService가 준비된 뒤에 설정값을 만들어야 하기 때문이다.
    // global: true → JwtService를 어느 모듈에서든 주입받을 수 있다 (JwtAuthGuard, TokenService)
    JwtModule.registerAsync({
      global: true,
      inject: [ConfigService],
      useFactory: (config: ConfigService<Env, true>): JwtModuleOptions => ({
        secret: config.get('JWT_ACCESS_SECRET', { infer: true }),
        signOptions: {
          // 초 단위 숫자 (env.validation.ts에서 "15m" → 900 으로 변환됨)
          expiresIn: config.get('JWT_ACCESS_EXPIRES_IN', { infer: true }),
          algorithm: JWT_ALGORITHM,
          issuer: JWT_ISSUER,
          audience: JWT_AUDIENCE,
        },
        // [검증 조건을 명시하는 이유]
        //   algorithms: 토큰 헤더의 alg 값을 믿지 않고 우리가 쓰는 알고리즘만 받는다.
        //   issuer·audience: 같은 비밀키로 서명된 다른 용도의 토큰이 생기더라도 로그인 토큰으로 쓰이지 않게 한다.
        verifyOptions: { algorithms: [JWT_ALGORITHM], issuer: JWT_ISSUER, audience: JWT_AUDIENCE },
      }),
    }),
    // 작업 큐(BullMQ) 연결. Redis 주소는 .env의 REDIS_URL (core/infra/queue/queues.ts 참고)
    // queueConnection: Redis가 내려가 있으면 queue.add 등이 기다리지 않고 바로 오류를 낸다.
    // 워커는 위의 QueueWorker가 끊긴 동안 기다리는 연결로 바꿔 쓴다
    BullModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService<Env, true>) => ({
        connection: queueConnection(config.get('REDIS_URL', { infer: true })),
        // 큐·워커 모두 이 값을 키 앞에 붙인다 (env.validation.ts의 QUEUE_PREFIX)
        prefix: config.get('QUEUE_PREFIX', { infer: true }),
      }),
    }),
    // 큐 등록. 서비스는 @InjectQueue(GENERATION_QUEUE)로 작업을 넣고, 워커(domains/drafts/generation.worker.ts)가 꺼내서 처리한다
    //   AUTH_MAIL_QUEUE: 이메일 인증·비밀번호 재설정·이메일 변경 메일, 보안 알림 (워커: domains/auth/auth-mail.worker.ts)
    //   DELIVERY_NOTICE_QUEUE: 납품·결정 알림, 수령 확인 리마인더·자동 수령 확정 안내 메일 (워커: domains/deliveries/delivery-notice.worker.ts)
    //   DRAFT_REVIEW_NOTICE_QUEUE: 시안 검토 요청 알림 메일 (워커: domains/drafts/draft-review-notice.worker.ts)
    //   위 두 큐는 알림 대기열(notice_outbox)을 거쳐 커밋 뒤에 넣는다 (NoticeOutboxService, queue/notice-outbox.service.ts)
    //   INVITATION_MAIL_QUEUE: 워크스페이스 멤버·광고주 초대 메일 (워커: domains/invitations/invitation-mail.worker.ts)
    //   BILLING_NOTICE_QUEUE: 요금제·결제 안내 메일, 알림 대기열을 거친다 (워커: domains/billing/billing-notice.worker.ts)
    //   ERROR_ALERT_QUEUE: 처음 보는 오류를 운영자에게 알리는 메일 (워커: domains/error-reports/error-alert.worker.ts)
    BullModule.registerQueue(
      { name: GENERATION_QUEUE },
      { name: AUTH_MAIL_QUEUE },
      { name: DELIVERY_NOTICE_QUEUE },
      { name: DRAFT_REVIEW_NOTICE_QUEUE },
      { name: INVITATION_MAIL_QUEUE },
      { name: ERROR_ALERT_QUEUE },
      { name: BILLING_NOTICE_QUEUE },
    ),
  ],
  // NoticeOutboxService: 알림 대기열에 쓰고 커밋 뒤 큐로 넘기기 (납품 알림·시안 검토 요청 알림이 함께 쓴다)
  providers: [
    PrismaService,
    MailService,
    StorageService,
    imageGeneratorProvider,
    paymentProvider,
    NoticeOutboxService,
  ],
  exports: [
    PrismaService,
    MailService,
    StorageService,
    IMAGE_GENERATOR,
    PAYMENT_PROVIDER,
    BullModule,
    NoticeOutboxService,
  ],
})
export class InfraModule {}
