import { Logger } from '@nestjs/common';
import { Job } from 'bullmq';
import { AuthMailJobData } from '../../core/infra/queue/queues';
import { AuthMailWorker } from './auth-mail.worker';
import { AuthService } from './auth.service';

describe('AuthMailWorker', () => {
  it('발송 실패 로그에는 오류 문구 안의 받는 주소도 가려서 남긴다', async () => {
    const error = new Error('550 5.1.1 <hong.gildong@example.com>: Recipient address rejected');
    const auth = { deliverAccountMail: jest.fn().mockRejectedValue(error) };
    const worker = new AuthMailWorker(auth as unknown as AuthService);
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    const job = {
      data: { kind: 'VERIFY_EMAIL', email: 'hong.gildong@example.com' },
      attemptsMade: 0,
      opts: { attempts: 3 },
    } as unknown as Job<AuthMailJobData>;

    await expect(worker.process(job)).rejects.toBe(error);
    const line = String(warn.mock.calls[0][0]);
    expect(line).not.toContain('hong.gildong@example.com');
    expect(line).toContain('ho**********@example.com');
    warn.mockRestore();
  });
});
