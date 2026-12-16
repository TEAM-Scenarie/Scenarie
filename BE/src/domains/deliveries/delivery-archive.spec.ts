// 회차 ZIP 이어받기의 구간 자르기(sliceBytes) 단위 테스트. ZIP 응답 전체(206·416·ETag)는 test/delivery-order-rules.e2e-spec.ts
import { sliceBytes } from './delivery-archive.service';

async function* chunks(parts: string[]): AsyncGenerator<Buffer> {
  for (const p of parts) {
    await Promise.resolve(); // 저장소 읽기처럼 조각마다 비동기로 나온다
    yield Buffer.from(p);
  }
}
const collect = async (it: AsyncIterable<Buffer>) => {
  const out: Buffer[] = [];
  for await (const c of it) out.push(c);
  return Buffer.concat(out).toString();
};

describe('sliceBytes', () => {
  const parts = ['abcd', 'efg', 'hijklm', 'n'];
  const whole = parts.join('');

  it.each([
    [0, whole.length - 1],
    [0, 0],
    [3, 4], // 조각 경계를 걸침
    [4, 6], // 한 조각 전체
    [5, 11],
    [whole.length - 1, whole.length - 1],
  ])('[%i, %i] 구간만 내보낸다 (양 끝 포함)', async (start, end) => {
    expect(await collect(sliceBytes(chunks(parts), start, end))).toBe(whole.slice(start, end + 1));
  });

  it('구간을 다 내보내면 원본을 더 읽지 않고 닫는다 (뒤 파일을 열지 않음)', async () => {
    let read = 0;
    let closed = false;
    async function* source(): AsyncGenerator<Buffer> {
      try {
        for (const p of parts) {
          read++;
          await Promise.resolve();
          yield Buffer.from(p);
        }
      } finally {
        closed = true;
      }
    }
    expect(await collect(sliceBytes(source(), 1, 2))).toBe('bc');
    expect(read).toBe(1);
    expect(closed).toBe(true);
  });
});
