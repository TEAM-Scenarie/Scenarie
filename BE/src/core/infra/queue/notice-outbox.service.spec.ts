// 알림 대기열(notice-outbox.service.ts) 단위 테스트.
// DB·큐는 가짜로 두고, "커밋된 행만 큐로, 행이 남아 있을 때만 보내기, 끝나면 행 지우기"를 본다.
// 실제 DB·Redis로 이어지는 흐름(롤백된 시도·Redis 장애·메일 재시도)은 test/delivery-share-orders.e2e-spec.ts, test/drafts.e2e-spec.ts.
import { Job, Queue } from 'bullmq';
import { NoticeOutboxService, OutboxRecord, RELAY_GRACE_MS } from './notice-outbox.service';
import { OutboxJobRef } from './queues';

type Data = { kind: string } & OutboxJobRef;

function setup() {
  const rows = new Map<string, { id: bigint }>();
  const prisma = {
    noticeOutbox: {
      findUnique: jest.fn(({ where }: { where: { publicId: string } }) =>
        Promise.resolve(rows.get(where.publicId) ?? null),
      ),
      deleteMany: jest.fn(({ where }: { where: { publicId: string } }) => {
        rows.delete(where.publicId);
        return Promise.resolve({ count: 1 });
      }),
      findMany: jest.fn().mockResolvedValue([]),
    },
  };
  const queue = () => ({ addBulk: jest.fn().mockResolvedValue([]) });
  const delivery = queue();
  const review = queue();
  const service = new NoticeOutboxService(
    prisma as never,
    delivery as unknown as Queue,
    review as unknown as Queue,
    { addBulk: jest.fn() } as unknown as Queue, // 요금제·결제 안내 큐 (이 테스트는 넣지 않는다)
  );
  return { service, prisma, rows, delivery, review };
}

const job = (data: Data, attemptsMade = 0, attempts = 10) =>
  ({ data, attemptsMade, opts: { attempts } }) as unknown as Job<Data>;

describe('NoticeOutboxService', () => {
  it('record는 넘겨받은 트랜잭션으로 행을 쓰고, 행마다 다른 ID를 돌려준다', async () => {
    const { service } = setup();
    const tx = { noticeOutbox: { createMany: jest.fn().mockResolvedValue({ count: 2 }) } };
    const records = await service.record(tx as never, [
      { queue: 'delivery-notice', name: 'delivery-sent', data: { kind: 'SENT', userId: 'A' } },
      { queue: 'delivery-notice', name: 'delivery-sent', data: { kind: 'SENT', userId: 'B' } },
    ]);
    expect(records).toHaveLength(2);
    expect(records[0].id).not.toBe(records[1].id);
    const written = (
      tx.noticeOutbox.createMany.mock.calls[0] as [{ data: { publicId: string }[] }]
    )[0].data;
    expect(written.map((w) => w.publicId)).toEqual(records.map((r) => r.id));
    // 빈 목록이면 DB에 가지 않는다
    await expect(service.record(tx as never, [])).resolves.toEqual([]);
    expect(tx.noticeOutbox.createMany).toHaveBeenCalledTimes(1);
  });

  it('relay는 큐별로 행 ID를 작업 ID로 넣고(지연 없음), 실패해도 던지지 않는다', async () => {
    const { service, delivery, review } = setup();
    const records: OutboxRecord[] = [
      { id: 'R1', queue: 'delivery-notice', name: 'delivery-sent', data: { kind: 'SENT' } },
      {
        id: 'R2',
        queue: 'draft-review-notice',
        name: 'draft-review-requested',
        data: { kind: 'X' },
      },
    ];
    await service.relay(records);
    expect(delivery.addBulk).toHaveBeenCalledWith([
      expect.objectContaining({
        name: 'delivery-sent',
        data: { kind: 'SENT', outboxId: 'R1' },
        opts: expect.objectContaining({ jobId: 'notice-R1', attempts: 10 }) as object,
      }),
    ]);
    const opts = (delivery.addBulk.mock.calls[0] as [{ opts: { delay?: number } }[]])[0][0].opts;
    expect(opts.delay).toBeUndefined();
    expect(review.addBulk).toHaveBeenCalledWith([
      expect.objectContaining({ data: { kind: 'X', outboxId: 'R2' } }),
    ]);

    delivery.addBulk.mockRejectedValueOnce(new Error('redis unavailable'));
    await expect(service.relay(records)).resolves.toBeUndefined();
  });

  it('sweep은 커밋된 지 RELAY_GRACE_MS가 지난 행만 다시 넣는다', async () => {
    const { service, prisma, delivery } = setup();
    const now = new Date('2026-11-01T00:10:00Z');
    prisma.noticeOutbox.findMany.mockResolvedValueOnce([
      {
        id: 5n,
        publicId: 'R5',
        queue: 'delivery-notice',
        jobName: 'delivery-reminder',
        payload: { kind: 'REMINDER' },
        createdAt: new Date(now.getTime() - RELAY_GRACE_MS - 1),
      },
    ]);
    await expect(service.sweep(now)).resolves.toBe(1);
    const where = (prisma.noticeOutbox.findMany.mock.calls[0] as [{ where: object }])[0].where;
    expect(where).toEqual({
      createdAt: { lte: new Date(now.getTime() - RELAY_GRACE_MS) },
      id: { gt: 0n },
    });
    expect(delivery.addBulk).toHaveBeenCalledWith([
      expect.objectContaining({
        data: { kind: 'REMINDER', outboxId: 'R5' },
        opts: expect.objectContaining({ jobId: 'notice-R5' }) as object,
      }),
    ]);
  });

  it('sweep은 한 번에 다 못 보면 다음 점검에서 이어 본다 (앞쪽 2000건만 계속 보지 않는다)', async () => {
    const { service, prisma } = setup();
    const now = new Date('2026-11-01T00:10:00Z');
    const row = (id: bigint) => ({
      id,
      publicId: `R${id}`,
      queue: 'delivery-notice',
      jobName: 'delivery-reminder',
      payload: { kind: 'REMINDER' },
      createdAt: new Date(0),
    });
    const full = (start: number) => Array.from({ length: 200 }, (_, i) => row(BigInt(start + i)));
    for (let p = 0; p < 10; p++)
      prisma.noticeOutbox.findMany.mockResolvedValueOnce(full(1 + p * 200));
    await service.sweep(now); // 2000건을 보고 멈춤 (마지막 id 2000)
    prisma.noticeOutbox.findMany.mockResolvedValueOnce([row(2001n)]);
    await service.sweep(now);
    const calls = prisma.noticeOutbox.findMany.mock.calls as [{ where: { id: { gt: bigint } } }][];
    expect(calls[10][0].where.id.gt).toBe(2000n); // 이어 본다
    prisma.noticeOutbox.findMany.mockResolvedValueOnce([]);
    await service.sweep(now);
    expect(calls[11][0].where.id.gt).toBe(0n); // 끝까지 봤으니 처음부터
  });

  it('handle: 행이 남아 있으면 보내고 행을 지운다. 이미 지워진 행의 작업은 아무것도 하지 않는다', async () => {
    const { service, rows } = setup();
    rows.set('R1', { id: 1n });
    const deliver = jest.fn().mockResolvedValue(undefined);
    await service.handle(job({ kind: 'SENT', outboxId: 'R1' }), deliver);
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(rows.has('R1')).toBe(false);
    // 점검이 다시 넣은 같은 알림 → 행이 없으므로 보내지 않는다
    await service.handle(job({ kind: 'SENT', outboxId: 'R1' }), deliver);
    expect(deliver).toHaveBeenCalledTimes(1);
  });

  it('handle: 발송이 실패하면 다시 시도하도록 던지고, 마지막 시도였을 때만 행을 지운다', async () => {
    const { service, rows } = setup();
    rows.set('R1', { id: 1n });
    const deliver = jest.fn().mockRejectedValue(new Error('smtp unavailable'));
    await expect(service.handle(job({ kind: 'SENT', outboxId: 'R1' }, 3), deliver)).rejects.toThrow(
      'smtp unavailable',
    );
    expect(rows.has('R1')).toBe(true); // 다시 시도할 알림이 남아 있다
    await expect(service.handle(job({ kind: 'SENT', outboxId: 'R1' }, 9), deliver)).rejects.toThrow(
      'smtp unavailable',
    );
    expect(rows.has('R1')).toBe(false); // 다시 시도 정책이 끝났으므로 점검이 다시 넣지 않게 지운다
  });
});
