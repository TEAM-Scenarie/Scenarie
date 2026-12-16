import {
  createLimitError,
  monthlyPriceError,
  planSourceLabel,
  resolveSetting,
  upgradeHint,
} from './plan.rules';

describe('resolveSetting (작업실 설정 ?? 요금제 기본값 ?? 서버 기본값)', () => {
  it('작업실 설정이 있으면 판 값이 있어도 작업실 설정', () => {
    expect(resolveSetting(30, 100, 0)).toEqual({ value: 30, source: 'ACCOUNT' });
  });
  it('작업실 설정이 없으면 요금제 기본값', () => {
    expect(resolveSetting(null, 100, 0)).toEqual({ value: 100, source: 'EDITION' });
  });
  it('둘 다 없으면 서버 기본값', () => {
    expect(resolveSetting<number>(null, null, 50)).toEqual({ value: 50, source: 'DEFAULT' });
  });
  it('0도 값이다 (한도 0 = 제한 없음을 작업실·판이 정할 수 있다). NULL만 "정하지 않음"', () => {
    expect(resolveSetting(0, 100, 50)).toEqual({ value: 0, source: 'ACCOUNT' });
    expect(resolveSetting(null, 0, 50)).toEqual({ value: 0, source: 'EDITION' });
  });
});

describe('planSourceLabel', () => {
  it('출처 문구', () => {
    expect(planSourceLabel('ACCOUNT', 'PRO')).toBe('계정 설정');
    expect(planSourceLabel('EDITION', 'PRO')).toBe('요금제 기본값(PRO)');
    expect(planSourceLabel('EDITION', 'FREE')).toBe('요금제 기본값(FREE)');
    expect(planSourceLabel('DEFAULT', 'MAX')).toBe('서버 기본값');
  });
});

describe('monthlyPriceError (월 구독 가격)', () => {
  it('PRO만, 100원~1천만 원 정수', () => {
    expect(monthlyPriceError('PRO', 19000)).toBeNull();
    expect(monthlyPriceError('PRO', 100)).toBeNull();
    expect(monthlyPriceError('PRO', 99)).toMatch(/사이의 정수/);
    expect(monthlyPriceError('PRO', 10_000_001)).toMatch(/사이의 정수/);
    expect(monthlyPriceError('PRO', 1000.5)).toMatch(/사이의 정수/);
    expect(monthlyPriceError('ENTERPRISE', 1000)).toMatch(/월 구독 가격을 설정할 수 없어요/);
    expect(monthlyPriceError('MAX', 29000)).toBeNull(); // MAX도 카드 구독 (PRO의 윗판)
    expect(monthlyPriceError('FREE', 1000)).toMatch(/월 구독 가격을 설정할 수 없어요/);
  });
});

describe('upgradeHint (무료 계정이 크레딧에 막혔을 때 PRO 안내)', () => {
  const free = { edition: 'FREE' as const };
  const pro = { monthlyPriceKrw: 19_000 };
  it('무료이고 PRO를 팔면 PRO 가격을 그대로', () => {
    expect(upgradeHint(free, pro)).toEqual({ edition: 'PRO', monthlyPriceKrw: 19_000 });
  });
  it('이미 유료 판이면 null (유료 판은 크레딧을 다 써도 청구로 계속 만든다)', () => {
    expect(upgradeHint({ edition: 'PRO' }, pro)).toBeNull();
    expect(upgradeHint({ edition: 'MAX' }, pro)).toBeNull();
    expect(upgradeHint({ edition: 'ENTERPRISE' }, pro)).toBeNull();
  });
  it('PRO를 팔지 않으면(가격 없음) null', () => {
    expect(upgradeHint(free, { monthlyPriceKrw: null })).toBeNull();
    expect(upgradeHint(free, null)).toBeNull();
  });
});

describe('createLimitError (판별 만들기 한도)', () => {
  const none = { maxWorkspaces: null, maxProjectsPerWorkspace: null, maxFilesPerProject: null };
  const table = {
    FREE: { maxWorkspaces: 1, maxProjectsPerWorkspace: 2, maxFilesPerProject: 10 },
    PRO: { maxWorkspaces: 1, maxProjectsPerWorkspace: 20, maxFilesPerProject: 30 },
    MAX: none,
    ENTERPRISE: none,
  };

  it('한도 아래면 통과, NULL은 제한 없음', () => {
    expect(createLimitError('FREE', 'maxProjectsPerWorkspace', 1, table)).toBeNull();
    expect(createLimitError('MAX', 'maxWorkspaces', 999, table)).toBeNull();
  });

  it('닿으면 막고, 한도가 더 큰 첫 윗판을 안내한다 (같은 한도인 판은 건너뜀)', () => {
    expect(createLimitError('FREE', 'maxWorkspaces', 1, table)).toBe(
      'FREE 요금제는 작업실 1개까지 만들 수 있어요. MAX로 올리면 더 만들 수 있어요.',
    );
    expect(createLimitError('FREE', 'maxProjectsPerWorkspace', 2, table)).toBe(
      'FREE 요금제는 작업실마다 프로젝트 2개까지 만들 수 있어요. PRO로 올리면 더 만들 수 있어요.',
    );
  });

  it('올려도 안 풀리면 업그레이드 안내를 붙이지 않는다', () => {
    const capped = { ...table, MAX: table.PRO, ENTERPRISE: table.PRO };
    expect(createLimitError('PRO', 'maxWorkspaces', 1, capped)).toBe(
      'PRO 요금제는 작업실 1개까지 만들 수 있어요.',
    );
  });

  it('자료 수 한도: 올리기 문구 + 지우기 안내', () => {
    expect(createLimitError('FREE', 'maxFilesPerProject', 9, table)).toBeNull();
    expect(createLimitError('FREE', 'maxFilesPerProject', 10, table)).toBe(
      'FREE 요금제는 프로젝트마다 자료를 10개까지 올릴 수 있어요. 안 쓰는 자료를 지우거나 PRO로 올리면 더 올릴 수 있어요.',
    );
  });

  it('대표 넘기기로 받는 쪽 문구', () => {
    expect(createLimitError('FREE', 'maxWorkspaces', 1, table, true)).toBe(
      '받는 분이 FREE 요금제라 대표인 작업실을 1개보다 더 가질 수 없어요. 그분이 MAX로 올리면 넘길 수 있어요.',
    );
  });
});
