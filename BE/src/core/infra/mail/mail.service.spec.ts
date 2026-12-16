import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { once } from 'node:events';
import { AddressInfo, createServer, Server, Socket } from 'node:net';
import { MailService, SMTP_TIMEOUTS } from './mail.service';

/**
 * STARTTLS를 지원하지 않는 최소한의 가짜 SMTP 서버.
 * 본문(DATA)까지 받았는지 기록해서, 메일이 평문으로 나갔는지 확인한다.
 */
async function plainSmtpServer(): Promise<{
  server: Server;
  port: number;
  received: () => string;
}> {
  let body = '';
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.write('220 test ESMTP\r\n');
    let buffer = '';
    let inData = false;
    socket.on('data', (chunk) => {
      buffer += chunk.toString();
      let pos: number;
      while ((pos = buffer.indexOf('\r\n')) >= 0) {
        const line = buffer.slice(0, pos);
        buffer = buffer.slice(pos + 2);
        if (inData) {
          if (line === '.') {
            inData = false;
            socket.write('250 ok\r\n');
          } else body += `${line}\n`;
        } else if (line === 'DATA') {
          inData = true;
          socket.write('354 go\r\n');
        } else if (line === 'QUIT') {
          socket.end('221 bye\r\n');
        } else if (line === 'STARTTLS') {
          socket.write('502 5.5.1 not supported\r\n'); // TLS를 지원하지 않는 서버의 응답
        } else {
          socket.write('250 ok\r\n'); // EHLO 응답에 STARTTLS를 넣지 않는다
        }
      }
    });
  });
  server.on('close', () => sockets.forEach((s) => s.destroy()));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { server, port: (server.address() as AddressInfo).port, received: () => body };
}

describe('MailService (smtp)', () => {
  const services: MailService[] = [];
  // 접속 확인(verify)용 연결이 남지 않도록 테스트마다 닫는다
  afterEach(() => services.splice(0).forEach((s) => s['transporter']?.close()));

  const make = (port: number, extra: Record<string, unknown> = {}) => {
    const service = new MailService(
      new ConfigService({
        MAIL_DRIVER: 'smtp',
        SMTP_HOST: '127.0.0.1',
        SMTP_PORT: port,
        SMTP_ALLOW_INSECURE: false,
        MAIL_FROM: 'test@example.com',
        APP_WEB_URL: 'https://scenarie.xyz',
        ...extra,
      }),
    );
    // 접속 확인 경고·발송 로그 숨김
    jest.spyOn(service['logger'], 'warn').mockImplementation(() => undefined);
    jest.spyOn(service['logger'], 'log').mockImplementation(() => undefined);
    service.onModuleInit();
    services.push(service);
    return service;
  };

  it('STARTTLS를 지원하지 않는 메일 서버로는 본문을 보내지 않는다', async () => {
    const smtp = await plainSmtpServer();
    try {
      await expect(
        make(smtp.port).send({ to: 'a@example.com', subject: 's', text: 'TOKEN-MARKER' }),
      ).rejects.toThrow();
      expect(smtp.received()).not.toContain('TOKEN-MARKER');
    } finally {
      smtp.server.close();
    }
  });

  it('SMTP_ALLOW_INSECURE=true면 평문 릴레이로 보낸다 (같은 서버 안의 릴레이용)', async () => {
    const smtp = await plainSmtpServer();
    try {
      await make(smtp.port, { SMTP_ALLOW_INSECURE: true }).send({
        to: 'a@example.com',
        subject: 's',
        text: 'RELAY-MARKER',
      });
      expect(smtp.received()).toContain('RELAY-MARKER');
    } finally {
      smtp.server.close();
    }
  });

  it('접속만 받고 응답하지 않는 메일 서버는 기다리지 않고 정해 둔 시간 안에 실패로 끝낸다', async () => {
    // 인사말(220)을 보내지 않고 멈춘 서버
    const sockets = new Set<Socket>();
    const server = createServer((socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    // 테스트 시간을 줄이려고 대기 시간만 짧게 바꾼다 (실제 값은 10초·30초)
    const restore = Object.keys(SMTP_TIMEOUTS).map((k) =>
      jest.replaceProperty(SMTP_TIMEOUTS, k as keyof typeof SMTP_TIMEOUTS, 300),
    );
    try {
      const started = Date.now();
      await expect(
        make((server.address() as AddressInfo).port).send({
          to: 'a@example.com',
          subject: 's',
          text: 'x',
        }),
      ).rejects.toThrow();
      expect(Date.now() - started).toBeLessThan(3_000);
    } finally {
      restore.forEach((r) => r.restore());
      sockets.forEach((s) => s.destroy());
      server.close();
    }
  });

  it('발송 로그에는 받는 사람 주소를 가려서 남긴다', async () => {
    const smtp = await plainSmtpServer();
    try {
      const service = make(smtp.port, { SMTP_ALLOW_INSECURE: true });
      const log = jest.spyOn(service['logger'], 'log');
      await service.send({ to: 'hong.gildong@example.com', subject: 's', text: 'x' });
      const lines = log.mock.calls.map((c) => String(c[0])).join(' ');
      expect(lines).toContain('ho**********@example.com');
      expect(lines).not.toContain('hong.gildong@example.com');
    } finally {
      smtp.server.close();
    }
  });

  it('앱을 닫으면(app.close) SMTP 연결 풀도 닫는다', async () => {
    const smtp = await plainSmtpServer();
    const config = new ConfigService({
      MAIL_DRIVER: 'smtp',
      SMTP_HOST: '127.0.0.1',
      SMTP_PORT: smtp.port,
      SMTP_ALLOW_INSECURE: true,
      MAIL_FROM: 'test@example.com',
      APP_WEB_URL: 'https://scenarie.xyz',
    });
    const moduleRef = await Test.createTestingModule({
      providers: [MailService, { provide: ConfigService, useValue: config }],
    }).compile();
    const service = moduleRef.get(MailService);
    jest.spyOn(service['logger'], 'warn').mockImplementation(() => undefined);
    jest.spyOn(service['logger'], 'log').mockImplementation(() => undefined);
    try {
      await moduleRef.init();
      services.push(service); // 실패해도 afterEach가 풀을 닫는다
      const transporter = service['transporter']!;
      const close = jest.spyOn(transporter, 'close');
      // 실제로 한 통 보내 풀에 연결이 생긴 상태에서 닫는다
      await service.send({ to: 'a@example.com', subject: 's', text: 'x' });
      await moduleRef.close();
      expect(close).toHaveBeenCalledTimes(1);
      // 닫힌 뒤의 발송은 본문을 로그로 흘리지 않고 실패한다 (console 드라이버로 바뀌지 않는다)
      await expect(
        service.send({ to: 'a@example.com', subject: 's', text: 'x' }),
      ).rejects.toThrow();
    } finally {
      smtp.server.close();
    }
  });

  it('console 드라이버는 닫을 연결이 없어 종료 시 아무 일도 하지 않는다', () => {
    const service = new MailService(new ConfigService({ MAIL_DRIVER: 'console' }));
    service.onModuleInit();
    expect(() => service.onApplicationShutdown()).not.toThrow();
  });

  it('SMTP 대기 시간은 연결·인사·DNS 10초, 데이터 30초다', () => {
    expect(SMTP_TIMEOUTS).toEqual({
      connectionTimeout: 10_000,
      greetingTimeout: 10_000,
      dnsTimeout: 10_000,
      socketTimeout: 30_000,
    });
  });
});
