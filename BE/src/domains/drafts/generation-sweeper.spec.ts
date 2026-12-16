// 끝나지 않은 생성 작업 주기 점검(GenerationSweeper)이 큐에서 대기 중인 작업에 막히지 않는지.
// DB 조회(findUnfinishedBefore)는 같은 규칙((updatedAt, id) 순서, 이어 읽기)을 따르는 메모리 목록으로 대신한다.
import { Queue } from 'bullmq';
import { GenerationJobData } from '../../core/infra/queue/queues';
import { GenerationSweeper } from './generation-sweeper';
import { GenerationService, UnfinishedJobCursor } from './generation.service';

const NOW = new Date('2026-10-31T12:00:00Z');
const LONG_AGO = new Date(NOW.getTime() - 60 * 60_000);

function setup(jobs: UnfinishedJobCursor[], pending: Set<string>) {
  const ordered = [...jobs].sort(
    (a, b) => a.updatedAt.getTime() - b.updatedAt.getTime() || Number(a.id - b.id),
  );
  const generation = {
    findUnfinishedBefore: jest.fn(
      (before: Date, limit: number, after?: UnfinishedJobCursor): Promise<UnfinishedJobCursor[]> =>
        Promise.resolve(
          ordered
            .filter((j) => j.updatedAt < before)
            .filter(
              (j) =>
                !after ||
                j.updatedAt > after.updatedAt ||
                (j.updatedAt.getTime() === after.updatedAt.getTime() && j.id > after.id),
            )
            .slice(0, limit),
        ),
    ),
    failUnfinished: jest.fn().mockResolvedValue(true),
  };
  const queue = {
    getJob: jest.fn((publicId: string) =>
      Promise.resolve(
        pending.has(publicId) ? { getState: () => Promise.resolve('waiting') } : undefined,
      ),
    ),
  };
  const sweeper = new GenerationSweeper(
    generation as unknown as GenerationService,
    queue as unknown as Queue<GenerationJobData>,
  );
  return { sweeper, generation };
}

describe('GenerationSweeper.sweep', () => {
  it('큐에서 대기 중인 오래된 작업이 한 번에 읽는 수(100)보다 많아도, 그 뒤의 큐에서 사라진 작업을 정리한다', async () => {
    // 같은 시각에 바뀐 대기 작업 150개 (같은 ms여도 id 순서로 이어 읽는지 함께 본다) + 그보다 나중에 멈춘 작업 1개
    const waiting = Array.from({ length: 150 }, (_, i) => ({
      id: BigInt(i + 1),
      publicId: `waiting-${i + 1}`,
      updatedAt: LONG_AGO,
    }));
    const lost = { id: 1000n, publicId: 'lost', updatedAt: new Date(LONG_AGO.getTime() + 1000) };
    const { sweeper, generation } = setup(
      [...waiting, lost],
      new Set(waiting.map((j) => j.publicId)),
    );

    expect(await sweeper.sweep(NOW)).toBe(1);
    expect(generation.failUnfinished.mock.calls).toEqual([['lost']]);
    expect(generation.findUnfinishedBefore).toHaveBeenCalledTimes(2);
  });

  it('최근에 바뀐 작업은 보지 않고, 대상이 정확히 100개여도 빈 페이지를 읽고 끝난다', async () => {
    const lostJobs = Array.from({ length: 100 }, (_, i) => ({
      id: BigInt(i + 1),
      publicId: `lost-${i + 1}`,
      updatedAt: new Date(LONG_AGO.getTime() + i),
    }));
    const recent = { id: 500n, publicId: 'recent', updatedAt: new Date(NOW.getTime() - 60_000) };
    const { sweeper, generation } = setup([...lostJobs, recent], new Set());

    expect(await sweeper.sweep(NOW)).toBe(100);
    expect(generation.failUnfinished).not.toHaveBeenCalledWith('recent');
    expect(generation.findUnfinishedBefore).toHaveBeenCalledTimes(2);
  });
});
