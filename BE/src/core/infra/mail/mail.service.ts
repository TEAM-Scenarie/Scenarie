// 메일 발송 서비스. MAIL_DRIVER 값으로 발송 방식을 고른다.
//
//   console : 실제로 보내지 않고 서버 로그에 내용을 찍는다. (개발 전용)
//             이메일 인증·비밀번호 재설정·초대 링크를 로그에서 복사해 테스트한다.
//   smtp    : 실제 메일 서버(SMTP)로 보낸다. 운영 환경은 반드시 이 값이어야 한다.
//
// [운영에서 console을 쓰지 않는 이유]
//   메일 본문에는 비밀번호 재설정 링크 같은 1회용 토큰이 들어 있어 로그에 남기지 않는다.
//   그래서 NODE_ENV=production + MAIL_DRIVER=console 이면 서버가 시작되지 않는다. (core/config/env.validation.ts)
//
// 호출하는 쪽(domains/auth/auth.service.ts 등)은 send()만 쓰므로 드라이버가 바뀌어도 고칠 필요가 없다.
import { Injectable, Logger, OnApplicationShutdown, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createTransport, Transporter } from 'nodemailer';
import { maskEmail } from '../../common/utils/mask-email';
import { Env } from '../../config/env.validation';
import { renderMailHtml } from './mail-layout';
import { MAIL_LOGO_PNG_BASE64 } from './mail-logo';

const LOGO = Buffer.from(MAIL_LOGO_PNG_BASE64, 'base64');

export interface Mail {
  to: string;
  subject: string;
  text: string; // 일반 텍스트 본문. HTML은 이 글에서 mail-layout.ts가 같은 틀로 만들어 함께 보낸다
}

/**
 * SMTP 연결·응답을 기다리는 최대 시간(ms).
 *
 * [왜 정해 두나?]
 *   nodemailer 기본값은 연결 2분·응답 없는 소켓 10분이다. 메일 서버가 패킷을 버리거나 접속만 받고 멈추면
 *   메일 1통마다 몇 분씩 기다리게 된다. 초대·주문·검토 요청 알림처럼 API 응답 전에 메일을 보내는 곳은
 *   그동안 요청이 붙잡혀 있고(받는 사람 수만큼 길어진다), 납품·리마인더·사용량 알림을 보내는 큐 워커도
 *   같은 시간만큼 작업 칸을 차지한다.
 *   DB 작업은 이미 끝났는데 프록시가 먼저 끊으면 사용자는 실패로 알고 다시 시도하게 된다.
 *   그래서 연결·인사·DNS는 10초, 데이터 주고받기는 30초 안에 끝나지 않으면 실패로 본다.
 *   (실패는 호출하는 쪽이 로그로 남기거나 큐가 다시 시도한다)
 */
export const SMTP_TIMEOUTS = {
  connectionTimeout: 10_000,
  greetingTimeout: 10_000,
  dnsTimeout: 10_000,
  socketTimeout: 30_000,
};
// 동시에 열어 두는 SMTP 연결 수. 연결을 재사용(pool)해서 메일마다 TLS·로그인을 새로 하지 않는다
const SMTP_MAX_CONNECTIONS = 3;

@Injectable()
export class MailService implements OnModuleInit, OnApplicationShutdown {
  private readonly logger = new Logger(MailService.name);
  private transporter?: Transporter; // smtp 드라이버일 때만 만들어진다

  constructor(private readonly config: ConfigService<Env, true>) {}

  onModuleInit(): void {
    if (this.config.get('MAIL_DRIVER', { infer: true }) !== 'smtp') return;

    const port = this.config.get('SMTP_PORT', { infer: true }) || 587;
    const user = this.config.get('SMTP_USER', { infer: true });
    const secure = port === 465;
    const allowInsecure = this.config.get('SMTP_ALLOW_INSECURE', { infer: true });
    this.transporter = createTransport({
      // 연결 재사용. 받는 사람이 여러 명인 알림도 메일마다 새로 접속·인증하지 않는다
      pool: true,
      maxConnections: SMTP_MAX_CONNECTIONS,
      ...SMTP_TIMEOUTS,
      host: this.config.get('SMTP_HOST', { infer: true }),
      port,
      // 465는 처음부터 TLS로 연결하는 포트, 587은 평문으로 연결한 뒤 STARTTLS로 암호화를 올리는 포트
      secure,
      // [STARTTLS 필수]
      //   nodemailer 기본값은 메일 서버가 STARTTLS를 광고할 때만 암호화한다. 광고가 없거나 중간에서 지워지면
      //   토큰 링크가 든 본문이 평문으로 나간다. requireTLS면 암호화를 못 할 때 보내지 않고 실패한다.
      requireTLS: !secure && !allowInsecure,
      // 인증서 검증은 끄지 않는다 (nodemailer 기본값). 오래된 TLS 버전은 거부한다
      tls: { minVersion: 'TLSv1.2' },
      auth: user ? { user, pass: this.config.get('SMTP_PASS', { infer: true }) } : undefined,
    });
    if (allowInsecure)
      this.logger.warn('SMTP_ALLOW_INSECURE=true: TLS 없이 메일을 보낼 수 있습니다.');
    // 접속 확인은 기다리지 않는다. 메일 서버가 잠깐 안 돼도 API 서버는 떠야 하므로 경고만 남긴다
    this.transporter
      .verify()
      .catch((e: Error) => this.logger.warn(`SMTP 연결 확인 실패: ${e.message}`));
  }

  /**
   * 앱 종료 시 SMTP 연결 풀을 닫는다. (서버: 종료 신호 → enableShutdownHooks, 운영자 명령(cli/admin.ts): app.close())
   *
   * [왜 닫나?]
   *   pool: true라서 메일을 보낸 뒤에도 연결을 재사용하려고 SMTP 소켓을 열어 둔다. 닫지 않으면 app.close() 뒤에도
   *   그 소켓이 남아, 견적 알림처럼 메일을 보내는 운영자 명령이 바로 끝나지 않고 메일 서버나 socketTimeout(30초)이
   *   연결을 끊을 때까지 기다린다. 테스트처럼 앱을 여러 번 띄우고 닫는 경우에도 연결이 그때그때 반환되지 않는다.
   *
   * [왜 onModuleDestroy가 아니라 onApplicationShutdown인가?]
   *   Nest는 모든 모듈의 onModuleDestroy를 먼저 부르고, 큐 워커는 그 뒤 onApplicationShutdown 단계에서
   *   "처리 중인 작업이 끝날 때까지" 기다리며 닫힌다 (@nestjs/bullmq BullExplorer). onModuleDestroy에서 풀을 닫으면
   *   그 사이 마저 처리되는 메일 작업(초대·납품·사용량 알림 등)이 "닫힌 풀"로 실패해 재시도로 넘어간다.
   *   onApplicationShutdown은 모듈 순서의 역순으로 불려 워커(BullModule)가 이 모듈(InfraModule)보다 먼저 닫히므로,
   *   처리 중인 작업이 끝난 다음 풀을 닫게 된다.
   *
   * close()는 보내는 중인 메일은 마저 보낸 뒤 그 연결을 닫고, 쉬고 있는 연결은 바로 닫는다.
   * transporter를 비우지(undefined) 않는다: 비우면 그 뒤의 send()가 console 드라이버처럼 본문(토큰 포함)을
   * 로그에 찍게 된다. 닫힌 풀로 보내면 오류가 나고, 호출한 쪽이 로그를 남기거나 큐가 다시 시도한다.
   */
  onApplicationShutdown(): void {
    this.transporter?.close();
  }

  async send(mail: Mail): Promise<void> {
    if (!this.transporter) {
      // console 드라이버 (개발 전용). 본문 전체를 찍는다 — 운영에서는 env 검증이 이 경로를 막는다
      this.logger.log(`to=${mail.to} subject=${mail.subject}\n${mail.text}`);
      return;
    }
    await this.transporter.sendMail({
      from: this.config.get('MAIL_FROM', { infer: true }),
      to: mail.to,
      subject: mail.subject,
      text: mail.text,
      html: renderMailHtml(
        mail.subject,
        mail.text,
        this.config.get('APP_WEB_URL', { infer: true }),
      ),
      // HTML의 <img src="cid:logo">가 가리키는 첨부. 메일 앱이 바깥 이미지를 막아도 로고는 보인다
      attachments: [
        { filename: 'scenarie.png', content: LOGO, contentType: 'image/png', cid: 'logo' },
      ],
    });
    // 받는 사람(일부를 가린 주소)과 제목만 남긴다. 본문(토큰 포함)은 절대 로그에 남기지 않는다.
    // 주소 전체는 개인정보라 남기지 않는다 (메일 워커들의 "받는 사람 주소는 남기지 않는다"와 같은 방침)
    this.logger.log(`메일 발송: to=${maskEmail(mail.to)} subject=${mail.subject}`);
  }
}
