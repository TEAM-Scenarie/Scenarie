import { escapeLike } from './like-pattern';

describe('escapeLike', () => {
  it('%와 _ 는 글자 그대로 찾도록 백슬래시를 붙인다', () => {
    expect(escapeLike('%')).toBe('\\%');
    expect(escapeLike('_')).toBe('\\_');
    expect(escapeLike('50%_할인')).toBe('50\\%\\_할인');
  });

  it('백슬래시도 글자 그대로 남도록 두 번 쓴다', () => {
    expect(escapeLike('a\\b')).toBe('a\\\\b');
  });

  it('특수 문자가 없는 검색어는 바꾸지 않는다', () => {
    expect(escapeLike('핸드메이드 캔들')).toBe('핸드메이드 캔들');
  });
});
