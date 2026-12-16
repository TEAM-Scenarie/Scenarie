import { displayName, parseContacts, readContacts } from './profile';

describe('프로필 규칙 (profile.ts)', () => {
  it('보이는 이름: 작업실 별명 → 계정 별명 → 이름', () => {
    expect(displayName({ name: '남지호', nickname: null })).toBe('남지호');
    expect(displayName({ name: '남지호', nickname: '지호' })).toBe('지호');
    expect(displayName({ name: '남지호', nickname: '지호' }, '촬영팀 지호')).toBe('촬영팀 지호');
    expect(displayName({ name: '남지호', nickname: null }, null)).toBe('남지호');
  });

  it('연락처를 저장할 모양으로 맞추고 같은 값은 하나만 남긴다', () => {
    expect(
      parseContacts([
        { kind: 'email', label: ' 업무용 ', value: ' Me@Studio.KR ' },
        { kind: 'email', value: 'me@studio.kr' },
        { kind: 'phone', label: '사무실', value: '(02) 123-4567' },
      ]),
    ).toEqual([
      { kind: 'email', label: '업무용', value: 'me@studio.kr' },
      { kind: 'phone', label: '사무실', value: '02-123-4567' },
    ]);
  });

  it('잘못된 연락처는 이유를 돌려준다', () => {
    for (const bad of [
      'x',
      [null],
      [{ kind: 'fax', value: '1' }],
      [{ kind: 'email', value: 'not-mail' }],
      [{ kind: 'phone', value: '123' }],
      [{ kind: 'email', value: 'a@b.kr', extra: 1 }],
      [{ kind: 'email', label: '가'.repeat(21), value: 'a@b.kr' }],
      Array.from({ length: 6 }, (_, i) => ({ kind: 'email', value: `a${i}@b.kr` })),
      // 중복을 지우기 전 길이가 상한(50)을 넘으면 훑지 않고 거절한다
      Array.from({ length: 51 }, () => ({ kind: 'email', value: 'a@b.kr' })),
    ])
      expect(typeof parseContacts(bad)).toBe('string');
  });

  it('상한 안의 중복은 지금처럼 하나로 합친다', () => {
    expect(
      parseContacts(Array.from({ length: 50 }, () => ({ kind: 'email', value: 'a@b.kr' }))),
    ).toEqual([{ kind: 'email', label: '', value: 'a@b.kr' }]);
  });

  it('저장된 값이 깨졌으면 빈 목록', () => {
    expect(readContacts(null)).toEqual([]);
    expect(readContacts({ broken: true })).toEqual([]);
  });
});
