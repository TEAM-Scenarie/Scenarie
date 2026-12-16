// 내 데이터 내보내기의 나눠 읽기(jsonArray): 몇 묶음으로 나눠 읽어도 JSON.stringify(전체, null, 2)와 글자까지 같은지
import { EXPORT_BATCH, jsonArray } from './data-export.service';

async function text(gen: AsyncIterable<Buffer>): Promise<string> {
  const parts: Buffer[] = [];
  for await (const b of gen) parts.push(b);
  return Buffer.concat(parts).toString('utf8');
}

describe('jsonArray', () => {
  const rows = (n: number) =>
    Array.from({ length: n }, (_, i) => ({
      id: BigInt(i + 1),
      body: `의견 ${i}\n둘째 줄`,
      meta: { tags: [i] },
    }));
  // 가짜 DB: id 조건(gt)과 EXPORT_BATCH를 그대로 따른다
  const reader = (all: ReturnType<typeof rows>) => {
    const calls: bigint[] = [];
    const read = (id: { gt: bigint }) => {
      calls.push(id.gt);
      return Promise.resolve(all.filter((r) => r.id > id.gt).slice(0, EXPORT_BATCH));
    };
    return { read, calls };
  };
  const map = (r: ReturnType<typeof rows>[number]) => ({
    id: String(r.id),
    body: r.body,
    meta: r.meta,
  });

  it.each([0, 1, EXPORT_BATCH, EXPORT_BATCH * 2 + 3])(
    '%i행도 한 번에 만든 JSON과 같다',
    async (n) => {
      const all = rows(n);
      const { read, calls } = reader(all);
      expect(await text(jsonArray(read, map))).toBe(JSON.stringify(all.map(map), null, 2));
      // 묶음 수만큼만 읽는다 (꽉 찬 묶음 뒤에는 빈 묶음 확인 한 번)
      expect(calls.length).toBe(Math.floor(n / EXPORT_BATCH) + 1);
    },
  );
});
