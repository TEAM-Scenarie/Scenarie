// 같은 생성 작업의 실행 둘이 겹칠 때, 결과를 반영한 실행의 이미지만 버전에 남는지 (GenerationService.run).
// 큐가 같은 작업을 다시 넘겨주면(처리가 오래 걸려 멈춘 것으로 판정 등) 실행 A·B가 함께 돌 수 있다.
// 실제 run()을 두 번 띄우고, 가짜 생성기·파일 저장·이전 이미지 정리 사이에서 실행 순서를 정해 확인한다.
// DB·저장소·파일 서비스는 메모리 가짜로 대신한다. 가짜 DB는 run()·cancel()이 쓰는 조회 모양
// (작업 행 조건부 update, 작업 행 FOR UPDATE, 파일 id in/notIn·버전 조건)만 흉내 낸다.
// 실제 MySQL의 잠금·순서는 test/draft-generation.e2e-spec.ts가 확인한다.
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '../../generated/prisma/client';
import { Env } from '../../core/config/env.validation';
import { ImageGenerationError, ImageGenerator } from '../../core/infra/ai/image-generator';
import { PrismaService } from '../../core/infra/prisma/prisma.service';
import { StorageService } from '../../core/infra/storage/storage.service';
import { ActivityLogService } from '../activities/activity-log.service';
import { thumbnailKeyOf } from '../files/file.model';
import { FileService } from '../files/file.service';
import { UsageService } from '../usage/usage.service';
import { GenerationService } from './generation.service';

const JOB_ID = 1n;
const VERSION_ID = 2n;

interface FakeFile {
  id: bigint;
  label: string; // 어느 실행의 몇 번째 이미지인지 (A0, B1 ...)
  draftVersionId: bigint;
  sortOrder: number;
  storageKey: string;
  deletedAt: Date | null;
}

interface FileWhere {
  id?: { in?: bigint[]; notIn?: bigint[] };
  draftVersionId?: bigint;
  deletedAt?: null;
}

type SaveParams = Parameters<FileService['saveDraftImage']>[0];

/** 실행 순서를 정하는 지점. 이미지 라벨(A0 ...)마다 저장 직전·직후에 부른다 */
interface Hooks {
  beforeSave?: (label: string) => Promise<void>;
  afterSave?: (label: string) => Promise<void>;
  /** 이전 이미지 정리(clearPreviousImagesIfRunning)를 감싼다. n은 몇 번째 정리인지(1부터) */
  aroundClear?: (n: number, clear: () => Promise<boolean>) => Promise<boolean>;
  /** 있으면 생성기가 이미지를 만들지 않고 이 오류로 실패한다 */
  generateError?: () => Error;
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

const storageKeyOf = (label: string) => `projects/PROJECT/drafts/${label}.png`;

function setup(imageCount: number, hooks: Hooks) {
  const state = { job: 'QUEUED', version: 'QUEUED' };
  const files: FakeFile[] = [];
  const stored = new Set<string>(); // 저장소에 있는 key (원본·썸네일)
  let nextFileId = 100n;

  const version = {
    id: VERSION_ID,
    draftId: 3n,
    version: 1,
    imageCount,
    referenceFileIds: [],
    briefVersion: null,
    prompt: 'prompt',
    draft: {
      publicId: 'DRAFT',
      project: { id: 4n, publicId: 'PROJECT', workspaceId: 5n, title: 'title' },
    },
  };
  const jobRow = () => ({
    id: JOB_ID,
    status: state.job,
    startedAt: null,
    requestedById: 6n,
    draftVersion: version,
  });
  const statusMatches = (cond: unknown) =>
    cond === undefined ||
    (typeof cond === 'string'
      ? state.job === cond
      : (cond as { in: string[] }).in.includes(state.job));
  const fileMatches = (f: FakeFile, w: FileWhere) =>
    (w.id?.in === undefined || w.id.in.includes(f.id)) &&
    (w.id?.notIn === undefined || !w.id.notIn.includes(f.id)) &&
    (w.draftVersionId === undefined || f.draftVersionId === w.draftVersionId) &&
    (w.deletedAt !== null || f.deletedAt === null);

  const db = {
    generationJob: {
      findUnique: () => Promise.resolve(jobRow()),
      findUniqueOrThrow: () => Promise.resolve(jobRow()),
      updateMany: ({ where, data }: { where: { status?: unknown }; data: { status?: string } }) => {
        if (!statusMatches(where.status)) return Promise.resolve({ count: 0 });
        if (data.status) state.job = data.status;
        return Promise.resolve({ count: 1 });
      },
      count: () => Promise.resolve(0), // 더 나중에 만든 작업은 없다
      // 취소된 작업의 원가 기록(keepCancelledCost)은 이 테스트에서 보지 않는다
    },
    draftVersion: {
      update: ({ data }: { data: { status: string } }) => {
        state.version = data.status;
        return Promise.resolve({});
      },
      updateMany: ({
        where,
        data,
      }: {
        where: { status: { in: string[] } };
        data: { status: string };
      }) => {
        if (!where.status.in.includes(state.version)) return Promise.resolve({ count: 0 });
        state.version = data.status;
        return Promise.resolve({ count: 1 });
      },
    },
    project: { count: () => Promise.resolve(1) },
    brief: { findUnique: () => Promise.resolve(null) },
    file: {
      count: ({ where }: { where: FileWhere }) =>
        Promise.resolve(files.filter((f) => fileMatches(f, where)).length),
      findMany: ({ where }: { where: FileWhere }) =>
        Promise.resolve(files.filter((f) => fileMatches(f, where)).map((f) => ({ ...f }))),
      updateMany: ({ where, data }: { where: FileWhere; data: { deletedAt: Date } }) => {
        const hit = files.filter((f) => fileMatches(f, where));
        for (const f of hit) f.deletedAt = data.deletedAt;
        return Promise.resolve({ count: hit.length });
      },
    },
    // 작업 행 FOR UPDATE (RUNNING 조건이 있으면 그 조건까지), 버전 행 FOR UPDATE
    $queryRaw: (strings: TemplateStringsArray) => {
      const sql = strings.join('?');
      if (!sql.includes('generation_jobs')) return Promise.resolve([{ id: VERSION_ID }]);
      if (sql.includes("status = 'RUNNING'"))
        return Promise.resolve(state.job === 'RUNNING' ? [{ id: JOB_ID }] : []);
      return Promise.resolve([{ status: state.job }]);
    },
    // 오류로 끝나면 되돌린다 (결과 반영이 SupersededRun으로 되돌려지는 경우 등).
    // 테스트의 순서 제어 때문에 되돌릴 트랜잭션과 다른 실행의 쓰기가 섞이지 않는다
    $transaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => {
      const before = { ...state, count: files.length, deleted: files.map((f) => f.deletedAt) };
      try {
        return await fn(db);
      } catch (e) {
        Object.assign(state, { job: before.job, version: before.version });
        files.splice(before.count);
        files.forEach((f, i) => (f.deletedAt = before.deleted[i]));
        throw e;
      }
    },
  };

  // 실제 saveDraftImage와 같은 계약: 저장소에 올린 뒤, 같은 트랜잭션에서 beforeInsert → 행 INSERT.
  // beforeInsert(또는 그 전 단계)가 실패하면 저장소에 올린 원본·썸네일을 지우고 오류를 다시 던진다
  const saveDraftImage = async (p: SaveParams): Promise<bigint> => {
    const label = p.buffer.toString();
    await hooks.beforeSave?.(label);
    const key = storageKeyOf(label);
    stored.add(key);
    stored.add(thumbnailKeyOf(key));
    try {
      const id = await db.$transaction(async (tx) => {
        await p.beforeInsert?.(tx as Prisma.TransactionClient);
        const f: FakeFile = {
          id: ++nextFileId,
          label,
          draftVersionId: p.draftVersionId,
          sortOrder: p.index,
          storageKey: key,
          deletedAt: null,
        };
        files.push(f);
        return f.id;
      });
      await hooks.afterSave?.(label);
      return id;
    } catch (e) {
      stored.delete(key);
      stored.delete(thumbnailKeyOf(key));
      throw e;
    }
  };

  // 먼저 generate를 부른 실행이 A, 다음이 B
  let calls = 0;
  const generator: ImageGenerator = {
    usesReferences: false,
    generate: ({ count }) => {
      if (hooks.generateError) return Promise.reject(hooks.generateError());
      const run = ['A', 'B', 'C'][calls++];
      return Promise.resolve({
        images: Array.from({ length: count }, (_, i) => Buffer.from(`${run}${i}`)),
        model: 'mock',
      });
    },
  } as ImageGenerator;

  const usage = { settle: jest.fn().mockResolvedValue(undefined), release: jest.fn() };
  usage.release.mockResolvedValue(undefined);
  const storage = {
    remove: (key: string) => {
      stored.delete(key);
      return Promise.resolve();
    },
  };
  // keepCancelledCost가 쓰는 updateMany는 작업 상태를 바꾸지 않는 조건부 update라 위의 updateMany로 충분하다
  const service = new GenerationService(
    db as unknown as PrismaService,
    storage as unknown as StorageService,
    {
      saveDraftImage,
      // 준비 단계는 가짜에서 하는 일이 없다: 저장소 기록·정리는 위 saveDraftImage가 행 넣기와 함께 흉내 낸다
      prepareDraftImage: () => Promise.resolve({}),
      discardPreparedDraftImage: () => Promise.resolve(),
    } as unknown as FileService,
    { record: jest.fn().mockResolvedValue(undefined) } as unknown as ActivityLogService,
    usage as unknown as UsageService,
    new ConfigService({ AI_IMAGE_SIZE: '1024x1024' }) as unknown as ConfigService<Env, true>,
    generator,
  );

  // 이전 이미지 정리는 실제 메서드를 그대로 부르되, 앞뒤에서 순서를 정할 수 있게 감싼다
  const internals = service as unknown as {
    clearPreviousImagesIfRunning: (jobId: bigint, versionId: bigint) => Promise<boolean>;
  };
  const realClear = internals.clearPreviousImagesIfRunning.bind(service);
  let clears = 0;
  internals.clearPreviousImagesIfRunning = (jobId, versionId) => {
    const clear = () => realClear(jobId, versionId);
    return hooks.aroundClear ? hooks.aroundClear(++clears, clear) : clear();
  };

  const alive = () =>
    files
      .filter((f) => f.deletedAt === null)
      .sort((a, b) => a.sortOrder - b.sortOrder)
      .map((f) => ({ label: f.label, sortOrder: f.sortOrder }));
  /** 저장소에 원본·썸네일이 남아 있는 이미지 라벨 */
  const inStorage = () =>
    [...new Set(files.map((f) => f.label))].filter(
      (label) => stored.has(storageKeyOf(label)) || stored.has(thumbnailKeyOf(storageKeyOf(label))),
    );
  return { service, state, files, stored, usage, alive, inStorage };
}

/** 두 실행 모두 이전 이미지 정리를 마친 뒤에야 저장을 시작하게 한다 (서로의 이미지를 지우지 않은 채 둘 다 저장) */
function bothClearFirst(): Hooks['aroundClear'] {
  const bothCleared = deferred();
  let done = 0;
  return async (_n, clear) => {
    const ok = await clear();
    if (++done === 2) bothCleared.resolve();
    await bothCleared.promise;
    return ok;
  };
}

describe('GenerationService.run: 같은 작업의 실행이 겹칠 때', () => {
  it('진 실행이 한 장 저장한 뒤 다음 저장에서 실패해도, 이긴 실행의 이미지만 요청 장수대로 남는다', async () => {
    // 순서: A·B 모두 이전 이미지 정리 → B가 B0 저장 → A가 A0·A1 저장 후 결과 반영 → B의 B1 저장이 저장소 오류로 실패
    const bSaved = deferred();
    const aDone = deferred();
    const t = setup(2, {
      aroundClear: bothClearFirst(),
      beforeSave: async (label) => {
        if (label === 'A0') await bSaved.promise;
        if (label === 'B1') {
          await aDone.promise;
          throw new Error('저장소 오류');
        }
      },
      afterSave: (label) => {
        if (label === 'B0') bSaved.resolve();
        return Promise.resolve();
      },
    });

    const a = t.service.run('JOB', 1, 3).then(aDone.resolve);
    const b = t.service.run('JOB', 1, 3); // 재시도가 남았지만 작업이 이미 끝나 정상 반환한다
    await Promise.all([a, b]);

    expect(t.state).toEqual({ job: 'SUCCEEDED', version: 'READY' });
    // 요청한 2장만, 모두 결과를 반영한 A의 이미지이고 순서가 겹치지 않는다
    expect(t.alive()).toEqual([
      { label: 'A0', sortOrder: 0 },
      { label: 'A1', sortOrder: 1 },
    ]);
    expect(t.files.find((f) => f.label === 'B0')?.deletedAt).toBeInstanceOf(Date);
    // B가 저장한 이미지는 저장소에서도 지워진다 (실패한 B1은 애초에 저장소에서 정리됨)
    expect(t.inStorage()).toEqual(['A0', 'A1']);
    expect(t.usage.settle).toHaveBeenCalledTimes(1);
    expect(t.usage.settle).toHaveBeenCalledWith(expect.anything(), JOB_ID, 2, null, 0); // 마지막 0 = 자료 프롬프트 변환 AI 금액 (글 모델을 안 쓴 생성)
  });

  it('이긴 실행이 결과를 반영한 뒤에는 진 실행이 이미지를 더 넣지 못하고, 이미 저장한 이미지도 지워진다', async () => {
    // 순서: A·B 모두 정리 → B가 B0 저장 → A가 A0·A1 저장 후 결과 반영 → B가 B1 저장을 시도
    const bSaved = deferred();
    const aDone = deferred();
    const t = setup(2, {
      aroundClear: bothClearFirst(),
      beforeSave: async (label) => {
        if (label === 'A0') await bSaved.promise;
        if (label === 'B1') await aDone.promise;
      },
      afterSave: (label) => {
        if (label === 'B0') bSaved.resolve();
        return Promise.resolve();
      },
    });

    const a = t.service.run('JOB', 1, 3).then(aDone.resolve);
    const b = t.service.run('JOB', 1, 3);
    await Promise.all([a, b]);

    expect(t.state).toEqual({ job: 'SUCCEEDED', version: 'READY' });
    expect(t.alive()).toEqual([
      { label: 'A0', sortOrder: 0 },
      { label: 'A1', sortOrder: 1 },
    ]);
    // B1은 작업이 끝난 뒤라 행이 생기지 않는다
    expect(t.files.map((f) => f.label).sort()).toEqual(['A0', 'A1', 'B0']);
    expect(t.inStorage()).toEqual(['A0', 'A1']);
    expect([...t.stored].some((k) => k.includes('/B1.'))).toBe(false);
    expect(t.usage.settle).toHaveBeenCalledTimes(1);
  });

  it('다른 실행의 정리로 이미지가 지워져 결과 반영에서 밀린 실행은 저장소의 이미지도 지운다', async () => {
    // 순서: A가 A0 저장 → B가 이전 이미지 정리(A0 삭제) → A가 결과 반영 시도(밀림) → B가 B0 저장·반영
    const aSaved = deferred();
    const bCleared = deferred();
    const aDone = deferred();
    const t = setup(1, {
      aroundClear: async (n, clear) => {
        if (n === 2) await aSaved.promise; // B의 정리는 A가 저장한 뒤에
        const ok = await clear();
        if (n === 2) bCleared.resolve();
        return ok;
      },
      beforeSave: async (label) => {
        if (label === 'B0') await aDone.promise;
      },
      afterSave: async (label) => {
        if (label === 'A0') {
          aSaved.resolve();
          await bCleared.promise;
        }
      },
    });

    const a = t.service.run('JOB', 1, 3).then(aDone.resolve);
    const b = t.service.run('JOB', 1, 3);
    await Promise.all([a, b]);

    expect(t.state).toEqual({ job: 'SUCCEEDED', version: 'READY' });
    expect(t.alive()).toEqual([{ label: 'B0', sortOrder: 0 }]);
    expect(t.inStorage()).toEqual(['B0']);
    expect(t.usage.settle).toHaveBeenCalledTimes(1);
  });

  it('저장 도중 취소되면 남은 이미지를 넣지 않고, 이미 저장한 이미지는 DB·저장소에서 모두 지운다', async () => {
    const t: ReturnType<typeof setup> = setup(2, {
      afterSave: async (label) => {
        // 첫 장을 저장한 직후 사용자가 생성을 취소한다
        if (label === 'A0')
          await t.service.cancel(JOB_ID, { errorCode: 'CANCELLED', errorMessage: '취소' });
      },
    });

    await t.service.run('JOB', 1, 3);

    expect(t.state).toEqual({ job: 'CANCELLED', version: 'CANCELLED' });
    expect(t.alive()).toEqual([]);
    expect(t.files.map((f) => f.label)).toEqual(['A0']); // A1은 행이 생기지 않는다
    expect(t.stored.size).toBe(0);
    expect(t.usage.settle).not.toHaveBeenCalled();
    expect(t.usage.release).toHaveBeenCalledTimes(1);
  });
});

describe('GenerationService.run: 실패 로그', () => {
  afterEach(() => jest.restoreAllMocks());

  // Nest Logger.warn(message, ...rest)는 뒤의 인자를 한 줄씩 따로 찍는다. 값이 없는 인자(undefined)를 넘기면
  // "WARN [GenerationService] undefined"라는 뜻 없는 줄이 남으므로, 실패 한 건은 메시지 하나로만 남아야 한다
  it('공급사 오류(stack을 남기지 않는 오류)는 메시지 하나로만 남기고 undefined를 넘기지 않는다', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const t = setup(1, {
      generateError: () => new ImageGenerationError('MOCK_REJECTED', 'mock: 거부', false),
    });
    await t.service.run('JOB', 1, 3).catch(() => undefined);
    const failures = warn.mock.calls.filter(([m]) => String(m).startsWith('생성 실패'));
    expect(failures).toHaveLength(1);
    expect(failures[0]).toEqual([expect.stringContaining('MOCK_REJECTED mock: 거부')]);
    for (const args of warn.mock.calls) {
      expect(args.every((a) => a !== undefined)).toBe(true);
    }
  });

  it('알 수 없는 오류는 호출 위치(stack)를 같은 메시지에 이어 붙인다', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const t = setup(1, { generateError: () => new Error('disk full') });
    await t.service.run('JOB', 1, 1).catch(() => undefined);
    const failures = warn.mock.calls.filter(([m]) => String(m).startsWith('생성 실패'));
    expect(failures).toHaveLength(1);
    expect(failures[0]).toHaveLength(1);
    expect(failures[0][0]).toContain('INTERNAL disk full\nError: disk full');
  });
});
