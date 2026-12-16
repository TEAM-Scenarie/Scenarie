import {
  parseThreadCursor,
  threadCursor,
  cleanBody,
  overSendLimit,
  pairOf,
  previewOf,
  requestStateOf,
  SEND_LIMIT_PER_DAY,
  SEND_LIMIT_PER_MINUTE,
} from './message.rules';

describe('message.rules', () => {
  it('두 사람 묶음 키는 순서와 관계없이 같다', () => {
    expect(pairOf(5n, 2n)).toEqual({ userAId: 2n, userBId: 5n });
    expect(pairOf(2n, 5n)).toEqual({ userAId: 2n, userBId: 5n });
  });

  it('본문: 빈 값·너무 긴 값은 거절, 앞뒤 공백은 자른다', () => {
    expect(cleanBody('  안녕  ')).toEqual({ body: '안녕' });
    expect(cleanBody('   ')).toHaveProperty('error');
    expect(cleanBody(123)).toHaveProperty('error');
    expect(cleanBody('가'.repeat(2000))).toEqual({ body: '가'.repeat(2000) });
    expect(cleanBody('가'.repeat(2001))).toHaveProperty('error');
  });

  it('보내기 횟수 제한', () => {
    expect(overSendLimit(0, 0)).toBeNull();
    expect(overSendLimit(SEND_LIMIT_PER_MINUTE, 0)).toMatch('너무 빨리');
    expect(overSendLimit(0, SEND_LIMIT_PER_DAY)).toMatch('오늘');
  });

  it('미리 보기는 한 줄로 줄이고 80자에서 자른다', () => {
    expect(previewOf('가\n\n나')).toBe('가 나');
    expect(previewOf('a'.repeat(81))).toBe(`${'a'.repeat(80)}…`);
  });

  it('요청 상태: 받는 사람이면 incoming, 보낸 사람이면 outgoing, 보통 묶음이면 null', () => {
    expect(requestStateOf(1n, { requestTo: 1n })).toBe('incoming');
    expect(requestStateOf(2n, { requestTo: 1n })).toBe('outgoing');
    expect(requestStateOf(1n, { requestTo: null })).toBeNull();
  });

  it('threadCursor ↔ parseThreadCursor: 시각(ms)과 묶음 id를 그대로 되돌리고, 틀린 모양은 null', () => {
    const at = new Date('2026-11-21T01:02:03.456Z');
    const id = '01JABCDEFGHJKMNPQRSTVWXYZ0';
    const c = parseThreadCursor(threadCursor(at, id));
    expect(c?.at.getTime()).toBe(at.getTime());
    expect(c?.publicId).toBe(id);
    expect(parseThreadCursor('bad')).toBeNull();
    expect(parseThreadCursor(`123_${id}x`)).toBeNull();
  });
});
