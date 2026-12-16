import { accessAction, collectSubjects } from './admin-access-log.interceptor';

const U1 = '01M7CNBPY5BNRY7XV0VXE5FGPS';
const U2 = '01M7CPPAGSHDMTYESHS4G0TJSF';
const W1 = '01M7CDDHSXVW720ER061554DFQ';

describe('관리자 조회 기록: 처리한 정보주체 모으기', () => {
  it('사용자 목록·상세는 바깥 행의 id가 사용자다', () => {
    expect(collectSubjects('/api/users', { items: [{ id: U1 }, { id: U2 }], total: 2 })).toEqual([
      U1,
      U2,
    ]);
    expect(collectSubjects(`/api/users/${U1}`, { id: U1, workspaces: [{ id: W1 }] })).toEqual([U1]);
  });

  it('다른 화면은 userId 칸과 사람을 가리키는 칸(owner·account…)의 id만 모은다 (작업실 id는 아니다)', () => {
    const body = {
      items: [
        { id: W1, owner: { id: U1, email: 'a***@x.com' } },
        { id: W1, members: [{ userId: U2, role: 'MEMBER' }] },
        { id: W1, admin: { id: U2 } }, // 관리자 자신은 정보주체가 아니다
      ],
    };
    expect(collectSubjects(`/api/workspaces`, body).sort()).toEqual([U1, U2].sort());
  });

  it('ID 모양이 아닌 값·빈 응답은 무시한다', () => {
    expect(collectSubjects('/api/errors', { userId: 'not-an-id', account: { id: 42 } })).toEqual(
      [],
    );
    expect(collectSubjects('/api/users', null)).toEqual([]);
  });

  it('수행업무: 내려받기(.csv)·쓰기·조회', () => {
    expect(accessAction('GET', '/api/codes.csv')).toBe('download');
    expect(accessAction('POST', `/api/users/${U1}/suspend`)).toBe('write');
    expect(accessAction('GET', '/api/users')).toBe('read');
  });
});
