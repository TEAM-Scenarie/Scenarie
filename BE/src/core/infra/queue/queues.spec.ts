import { FailFastQueue } from './queues';

describe('FailFastQueue', () => {
  it('서버 시작 때부터 Redis에 연결하지 못하면 작업 추가가 기다리지 않고 실패한다', async () => {
    // 1번 포트에는 Redis가 없다
    const queue = new FailFastQueue('fail-fast-test', {
      connection: {
        host: '127.0.0.1',
        port: 1,
        enableOfflineQueue: false,
        maxRetriesPerRequest: 1,
      },
    });
    queue.on('error', () => undefined); // 연결 실패 이벤트가 처리되지 않은 오류로 번지지 않게 한다
    try {
      await expect(queue.add('job', {})).rejects.toThrow('Redis');
      await expect(queue.getJob('id')).rejects.toThrow('Redis');
    } finally {
      await queue.close();
    }
  });
});
