import { changesOf, summarizeUserAgent } from './audit-context';

describe('summarizeUserAgent', () => {
  it('Chrome·Windows', () => {
    expect(
      summarizeUserAgent(
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      ),
    ).toBe('Chrome 131 · Windows');
  });
  it('Edge는 Chrome보다 먼저', () => {
    expect(
      summarizeUserAgent('Mozilla/5.0 (Windows NT 10.0) Chrome/131.0 Safari/537.36 Edg/131.0'),
    ).toBe('Edge 131 · Windows');
  });
  it('Firefox·macOS', () => {
    expect(
      summarizeUserAgent(
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 14.5; rv:132.0) Gecko/20100101 Firefox/132.0',
      ),
    ).toBe('Firefox 132 · macOS');
  });
  it('Safari·iOS', () => {
    expect(
      summarizeUserAgent(
        'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
      ),
    ).toBe('Safari 18 · iOS');
  });
  it('모르는 UA는 앞부분, 없으면 null', () => {
    expect(summarizeUserAgent('curl/8.7.1')).toBe('curl/8.7.1');
    expect(summarizeUserAgent(undefined)).toBeNull();
  });
});

describe('changesOf', () => {
  it('달라진 칸만', () => {
    expect(changesOf({ a: 1, b: 'x' }, { a: 2, b: 'x' })).toEqual({ a: { from: 1, to: 2 } });
  });
  it('보내지 않은 칸은 빼고, 없던 값은 null에서', () => {
    expect(changesOf(null, { a: 1 }, ['a', 'b'])).toEqual({ a: { from: null, to: 1 } });
  });
  it('배열은 내용으로 비교', () => {
    expect(changesOf({ e: ['PRO'] }, { e: ['PRO'] })).toEqual({});
    expect(changesOf({ e: ['PRO'] }, { e: ['PRO', 'MAX'] })).toEqual({
      e: { from: ['PRO'], to: ['PRO', 'MAX'] },
    });
  });
});
