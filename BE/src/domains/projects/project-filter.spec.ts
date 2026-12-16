import { currentKstDate } from '../../core/common/utils/month';
import { FINISHED_STATUSES, projectListFilterWhere } from './project-filter';

const day = (s: string) => new Date(`${s}T00:00:00.000Z`);

describe('project-filter', () => {
  describe('currentKstDate', () => {
    it('한국 시간 자정을 넘으면 UTC로는 전날이어도 다음 날이다', () => {
      expect(currentKstDate(new Date('2026-10-30T14:59:59.999Z'))).toBe('2026-10-30');
      expect(currentKstDate(new Date('2026-10-30T15:00:00.000Z'))).toBe('2026-10-31');
      expect(currentKstDate(new Date('2026-12-31T15:00:00.000Z'))).toBe('2027-01-01');
    });
  });

  describe('projectListFilterWhere', () => {
    const today = '2026-10-30';

    it('필터가 없으면 조건도 없다', () => {
      expect(projectListFilterWhere({}, today)).toEqual([]);
      expect(projectListFilterWhere({ overdue: false }, today)).toEqual([]);
    });

    it('dueBefore는 그 날짜를 포함한다 (DATE 컬럼과 같은 UTC 자정으로 비교)', () => {
      expect(projectListFilterWhere({ dueBefore: '2026-11-07' }, today)).toEqual([
        { dueDate: { lte: day('2026-11-07') } },
      ]);
    });

    it('overdue는 오늘(한국 날짜) 전 납기이고 끝나지 않은 상태만', () => {
      expect(projectListFilterWhere({ overdue: true }, today)).toEqual([
        { dueDate: { lt: day('2026-10-30') } },
        { status: { notIn: ['DELIVERED', 'CLOSED'] } },
      ]);
      expect(FINISHED_STATUSES).toEqual(['DELIVERED', 'CLOSED']);
    });

    it('assigneeId는 그 사람이 담당자로 배정된 프로젝트', () => {
      expect(projectListFilterWhere({ assigneeId: '01ABC' }, today)).toEqual([
        { members: { some: { role: 'ASSIGNEE', user: { publicId: '01ABC' } } } },
      ]);
    });

    it('여러 필터는 각각 따로 AND로 묶인다 (같은 키가 서로 덮어쓰지 않게)', () => {
      const where = projectListFilterWhere(
        { dueBefore: '2026-11-07', overdue: true, assigneeId: '01ABC' },
        today,
      );
      expect(where).toHaveLength(4);
      expect(where[0]).toEqual({ dueDate: { lte: day('2026-11-07') } });
      expect(where[1]).toEqual({ dueDate: { lt: day('2026-10-30') } });
    });
  });
});
