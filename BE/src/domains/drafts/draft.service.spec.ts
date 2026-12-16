// 시안 묶음 보관(archive): 진행 중인 생성을 멈춰 예약을 돌려주는지 (안 멈추면 워커가 끝내고 청구된다)
import { DraftService } from './draft.service';

describe('DraftService.archive', () => {
  it('QUEUED 버전의 마지막 작업을 취소하고 큐에서 지운다', async () => {
    const prisma = {
      $transaction: jest.fn().mockResolvedValue(undefined), // 보관 트랜잭션 내용은 이 테스트의 대상이 아니다
      draftVersion: { findMany: jest.fn().mockResolvedValue([{ id: 10n }]) },
      generationJob: { findFirst: jest.fn().mockResolvedValue({ id: 99n, publicId: 'J1' }) },
    };
    const generation = { cancel: jest.fn().mockResolvedValue(true) };
    const remove = jest.fn();
    const queue = { getJob: jest.fn().mockResolvedValue({ remove }) };
    const service = new DraftService(
      prisma as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      generation as never,
      queue as never,
      {} as never,
      {} as never, // AiModelService (보관 시험에는 쓰지 않는다)
      {} as never, // StorageService (문서 글 읽기, 보관 시험에는 쓰지 않는다)
    );
    const s = service as unknown as Record<string, unknown>;
    s.requireDraftForEdit = jest.fn().mockResolvedValue({ draft: { id: 1n }, project: {} });
    s.getDraft = jest.fn().mockResolvedValue('view');

    await expect(service.archive(7n, 'D1')).resolves.toBe('view');

    expect(prisma.draftVersion.findMany).toHaveBeenCalledWith({
      where: { draftId: 1n, status: { in: ['QUEUED', 'GENERATING'] } },
      select: { id: true },
    });
    expect(prisma.generationJob.findFirst).toHaveBeenCalledWith({
      where: { draftVersionId: 10n },
      orderBy: { id: 'desc' },
    });
    // generation.cancel이 작업·버전을 CANCELLED로 끝내고 usage.release로 예약을 돌려준다 (generation.service.ts cancel)
    expect(generation.cancel).toHaveBeenCalledWith(
      99n,
      expect.objectContaining({ errorCode: 'CANCELLED', actorId: 7n }),
    );
    expect(queue.getJob).toHaveBeenCalledWith('J1');
    expect(remove).toHaveBeenCalled();
  });
});
