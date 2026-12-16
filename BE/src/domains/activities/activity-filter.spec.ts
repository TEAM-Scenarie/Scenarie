import { kstDayStart } from '../../core/common/utils/month';
import {
  ACTION_FILTER_PATTERN,
  ACTIONS_FILTER_PATTERN,
  actionsWhere,
  workspaceActivityWhere,
} from './activity-filter';

describe('activity-filter', () => {
  describe('ACTION_FILTER_PATTERN', () => {
    it('정확한 동작 이름과 대상 단위(.*)를 받는다', () => {
      for (const ok of ['member.removed', 'member.*', 'share_link.created', 'draft_version.*']) {
        expect(ACTION_FILTER_PATTERN.test(ok)).toBe(true);
      }
    });

    it('규칙에 맞지 않는 값은 거절한다', () => {
      for (const bad of ['member', '*', 'member.%', 'Member.removed', 'a.b.c', '.removed', '%.*']) {
        expect(ACTION_FILTER_PATTERN.test(bad)).toBe(false);
      }
      expect(ACTION_FILTER_PATTERN.test(`${'a'.repeat(45)}.abcde`)).toBe(false); // 51자
    });
  });

  describe('kstDayStart', () => {
    it('한국 날짜의 0시를 UTC로 돌려준다', () => {
      expect(kstDayStart('2026-10-01').toISOString()).toBe('2026-09-30T15:00:00.000Z');
    });

    it('며칠 뒤를 더하면 월·연도 경계를 넘어간다', () => {
      expect(kstDayStart('2026-10-31', 1).toISOString()).toBe('2026-10-31T15:00:00.000Z');
      expect(kstDayStart('2026-12-31', 1).toISOString()).toBe('2026-12-31T15:00:00.000Z');
    });
  });

  describe('workspaceActivityWhere', () => {
    it('필터가 없으면 워크스페이스 조건만 둔다', () => {
      expect(workspaceActivityWhere(3n, { scope: 'all' })).toEqual({ workspaceId: 3n });
    });

    it('범위: workspace는 프로젝트 밖 활동, project는 프로젝트 활동만', () => {
      expect(workspaceActivityWhere(3n, { scope: 'workspace' })).toEqual({
        workspaceId: 3n,
        projectId: null,
      });
      expect(workspaceActivityWhere(3n, { scope: 'project' })).toEqual({
        workspaceId: 3n,
        projectId: { not: null },
      });
    });

    it('action은 정확히 같거나, .*이면 그 대상으로 시작하는 것을 고른다 (밑줄은 글자 그대로)', () => {
      expect(workspaceActivityWhere(3n, { scope: 'all', action: 'member.removed' })).toEqual({
        workspaceId: 3n,
        action: 'member.removed',
      });
      expect(workspaceActivityWhere(3n, { scope: 'all', action: 'share_link.*' })).toEqual({
        workspaceId: 3n,
        action: { startsWith: 'share\\_link.' },
      });
    });

    it('기간은 한국 날짜 기준이며 to 날짜 하루를 포함한다', () => {
      expect(
        workspaceActivityWhere(3n, { scope: 'all', from: '2026-10-01', to: '2026-10-31' }),
      ).toEqual({
        workspaceId: 3n,
        createdAt: {
          gte: new Date('2026-09-30T15:00:00.000Z'),
          lt: new Date('2026-10-31T15:00:00.000Z'),
        },
      });
      expect(workspaceActivityWhere(3n, { scope: 'all', to: '2026-10-01' })).toEqual({
        workspaceId: 3n,
        createdAt: { lt: new Date('2026-10-01T15:00:00.000Z') },
      });
    });

    it('from과 to가 같은 날이면 그 하루, from이 더 늦으면 null', () => {
      expect(
        workspaceActivityWhere(3n, { scope: 'all', from: '2026-10-05', to: '2026-10-05' }),
      ).not.toBeNull();
      expect(
        workspaceActivityWhere(3n, { scope: 'all', from: '2026-10-06', to: '2026-10-05' }),
      ).toBeNull();
    });
  });
});

describe('actionsWhere / ACTIONS_FILTER_PATTERN (프로젝트 기록 종류 필터)', () => {
  it('쉼표로 묶은 여러 필터를 OR로, *는 접두어로 (밑줄은 글자 그대로)', () => {
    expect(actionsWhere('draft.*,draft_version.*,file.uploaded')).toEqual({
      OR: [
        { action: { startsWith: 'draft.' } },
        { action: { startsWith: 'draft\\_version.' } },
        { action: 'file.uploaded' },
      ],
    });
  });
  it('형식: 다섯 개까지, 빈 칸·대문자·여섯 개는 거절', () => {
    expect(ACTIONS_FILTER_PATTERN.test('a.*,b.*,c.*,d.*,e.*')).toBe(true);
    expect(ACTIONS_FILTER_PATTERN.test('a.*,b.*,c.*,d.*,e.*,f.*')).toBe(false);
    expect(ACTIONS_FILTER_PATTERN.test('draft.*,')).toBe(false);
    expect(ACTIONS_FILTER_PATTERN.test('Draft.*')).toBe(false);
  });
});
