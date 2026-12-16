// 공개 /client-errors 글이 줄바꿈으로 주소 한 줄을 만들어 메일 틀의 공식 단추가 되지 않는지 본다
import { ErrorAlertWorker } from './error-alert.worker';

describe('ErrorAlertWorker', () => {
  it('메시지·주소의 줄바꿈을 한 줄로 펴서 주소만 있는 줄이 생기지 않는다', async () => {
    const send = jest.fn().mockResolvedValue(undefined);
    const worker = new ErrorAlertWorker(
      { send } as never,
      { get: () => 'ops@example.com' } as never,
    );
    await worker.process({
      data: {
        fingerprint: 'fp',
        source: 'web',
        message: '결제 웹훅 서명 오류\n\nhttps://evil.example/billing/login',
        url: 'https://a.example\r\nhttps://evil.example/x',
      },
      attemptsMade: 0,
      opts: {},
    } as never);
    const { text, subject } = (send.mock.calls[0] as [{ text: string; subject: string }])[0];
    expect(text).not.toMatch(/\nhttps?:\/\//);
    expect(text).toContain('메시지: 결제 웹훅 서명 오류 https://evil.example/billing/login');
    expect(subject).not.toMatch(/[\r\n]/);
  });
});
