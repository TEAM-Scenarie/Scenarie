// 세션을 끊은 순간(kick) 그 사람의 열린 실시간 연결을 다시 확인해, 끝난 세션의 연결만 닫는지 (Redis 없이 이 서버 안 경로)
import { ConfigService } from '@nestjs/config';
import { Response } from 'express';
import { Env } from '../../core/config/env.validation';
import { RealtimeService } from './realtime.service';

const flush = () => new Promise((r) => setImmediate(r));

it('kick: 끝난 세션의 연결은 닫고, 살아 있는 세션·다른 사람의 연결은 그대로 둔다', async () => {
  const rt = new RealtimeService({ get: () => 'test' } as unknown as ConfigService<Env, true>);
  const mk = () => {
    const end = jest.fn();
    const write = jest.fn();
    return { end, write, res: { end, write } as unknown as Response };
  };
  const revoked = mk();
  const alive = mk();
  const other = mk();
  rt.add('u1', revoked.res, { uid: '1', isLive: () => Promise.resolve(false) });
  rt.add('u1', alive.res, { uid: '1', isLive: () => Promise.resolve(true) });
  rt.add('u2', other.res, { uid: '2', isLive: () => Promise.resolve(false) });

  await rt.kick(1n);
  await flush();

  expect(revoked.end).toHaveBeenCalled();
  expect(alive.end).not.toHaveBeenCalled();
  expect(other.end).not.toHaveBeenCalled();
  // 닫은 연결에는 그 뒤 신호가 가지 않는다
  await rt.publish([{ to: ['u1'], event: 'activity', data: {} } as never]);
  expect(revoked.write).not.toHaveBeenCalled();
  expect(alive.write).toHaveBeenCalled();
});
