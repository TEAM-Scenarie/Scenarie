import { allowedNextStatuses, canTransition, nextStatuses } from './project-status';

describe('project-status', () => {
  it('정방향은 한 단계씩만 이동할 수 있다', () => {
    expect(canTransition('DRAFT', 'BRIEFING')).toBe(true);
    expect(canTransition('DELIVERED', 'CLOSED')).toBe(true);
    expect(canTransition('DRAFT', 'DRAFTING')).toBe(false); // 건너뛰기 불가
  });

  it('역방향은 REVIEW → DRAFTING만 허용한다', () => {
    expect(canTransition('REVIEW', 'DRAFTING')).toBe(true);
    expect(canTransition('BRIEFING', 'DRAFT')).toBe(false);
    expect(canTransition('APPROVED', 'REVIEW')).toBe(false);
  });

  it('CLOSED에서는 어디로도 갈 수 없다', () => {
    expect(nextStatuses('CLOSED')).toEqual([]);
  });

  it('같은 상태로의 전이는 허용하지 않는다', () => {
    expect(canTransition('REVIEW', 'REVIEW')).toBe(false);
  });
});

describe('allowedNextStatuses (역할·납품 수정 요청에 따른 제한)', () => {
  it('APPROVED로의 수동 변경은 MANAGER 이상에게만 보인다', () => {
    expect(allowedNextStatuses('REVIEW', { canManage: true, revisionPending: false })).toEqual([
      'APPROVED',
      'DRAFTING',
    ]);
    expect(allowedNextStatuses('REVIEW', { canManage: false, revisionPending: false })).toEqual([
      'DRAFTING',
    ]);
  });

  it('납품 수정 요청이 남아 있으면 DELIVERED·CLOSED로 넘기지 않는다', () => {
    expect(allowedNextStatuses('PRODUCTION', { canManage: true, revisionPending: true })).toEqual(
      [],
    );
    expect(allowedNextStatuses('DELIVERED', { canManage: true, revisionPending: true })).toEqual(
      [],
    );
    expect(allowedNextStatuses('DELIVERED', { canManage: true, revisionPending: false })).toEqual([
      'CLOSED',
    ]);
  });
});
