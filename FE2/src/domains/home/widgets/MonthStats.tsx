import type { ReactNode } from 'react';
import { api, type Me, type Project } from '../../../core/api';
import { wonWhole } from '../../../core/labels';
import { Link, settingsUrl } from '../../../core/router';
import { useLoad } from '../../../core/ui';
import { daysBetween, todayKST } from '../../../core/kstDate';

type TeamRow = { ws: Me['workspaces'][number]; list: Project[] | null };
type Usage = { confirmed: { images: number; amountKrw: number }; creditBalanceKrw: number; weeklyCredit: { remainingKrw: number } | null };

/** 이번 달 'YYYY-MM' (한국 시간). BE 사용량의 달이 KST 기준이라 UTC로 구하면 매달 1일 아침에 지난달이 잡힌다 (Money.tsx와 같은 까닭) */
// 포맷터는 한 번만 만든다 (#8-3: 렌더마다 Intl.DateTimeFormat을 새로 만들었다)
const MONTH_FMT = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit' });
const thisMonth = () => MONTH_FMT.format(new Date());
const live = (p: Project) => !p.archivedAt && p.status !== 'CLOSED';

/**
 * 홈 '이번 달 요약': 작업실별이 아니라 내가 속한 모든 작업실을 더한 숫자 타일.
 * - 이번 달 끝낸 수는 셀 수 없다: 프로젝트에 '언제 끝났나' 필드가 없고 updatedAt은 아무 수정에나 바뀌어 지어낸 숫자가 된다.
 *   그래서 지금 상태로 센다: 진행 중, 이번 달 마감(다가오는 마감의 2주 창과 달리 달 전체 — 내 담당만이 아니라 팀 전체)
 * - AI 시안 장수·금액은 내 계정의 사용량 (요금제는 계정 단위, 내가 대표인 작업실 전부의 합계, GET /me/usage). 대표인 작업실이 없으면 타일을 숨긴다
 * teams는 홈이 이미 받은 목록을 그대로 받아 요청을 두 번 하지 않는다
 */
export default function MonthStats({ me, teams }: { me: Me; teams: TeamRow[] | undefined }) {
  const month = thisMonth();
  // 작업실이 없는 새 계정도 0으로 보여 준다
  const owned = me.workspaces.length === 0 || me.workspaces.some((w) => w.role === 'OWNER');
  const usage = useLoad(() => (owned ? api.get<Usage>(`/me/usage?month=${month}`) : Promise.resolve(null)), [owned, month]);

  const active = (teams ?? []).flatMap((t) => (t.list ?? []).filter(live));
  // 한 작업실이라도 목록을 못 받았으면 합계가 작게 틀리므로 숫자 대신 '—'
  const teamsOk = !!teams && teams.every((t) => t.list);
  // 이번 주 마감: 오늘(한국 날짜)부터 6일 안, 아직 납품하지 않은 것 (홈 옆 칸 맨 위: 지금 급한 것부터 본다)
  const today = todayKST();
  const dueThisWeek = active.filter((p) => p.status !== 'DELIVERED' && !!p.dueDate && daysBetween(today, p.dueDate.slice(0, 10)) >= 0 && daysBetween(today, p.dueDate.slice(0, 10)) <= 6).length;
  const images = usage.data?.confirmed.images;
  const amount = usage.data?.confirmed.amountKrw;
  // 남은 금액: 이번 주 크레딧 남은 몫 + 따로 받은 크레딧 (둘 다 다음 시안 비용을 먼저 내는 돈)
  const left = usage.data ? (usage.data.weeklyCredit?.remainingKrw ?? 0) + usage.data.creditBalanceKrw : undefined;
  // 사용량: 내 설정의 사용량 (계정 단위)
  const usageTo = settingsUrl('usage');

  return (
    <section className="wing__box stack-sm" aria-labelledby="home-w-month-title">
      <h2 data-en="Monthly" id="home-w-month-title" className="wing__title">
        이번 주·{Number(month.slice(5))}월
      </h2>
      <ul className="home-w-stats" role="list">
        {/* 순서: 이번 주 마감 → AI 시안 → 사용 금액 → 남은 금액 (급한 일 먼저, 돈은 쓴 것 다음 남은 것) */}
        <Tile label="이번 주 마감" value={teams && dueThisWeek} failed={!!teams && !teamsOk} to="/projects?sort=dueDate" />
        {owned && (
          <>
            <Tile label="AI 시안" value={images === undefined ? undefined : `${images}장`} to={usageTo} failed={!!usage.error} />
            <Tile label="사용 금액" value={amount === undefined ? undefined : wonWhole(amount)} to={usageTo} failed={!!usage.error} />
            <Tile label="남은 금액" value={left === undefined ? undefined : wonWhole(left)} to={usageTo} failed={!!usage.error} />
          </>
        )}
      </ul>
    </section>
  );
}

/** 큰 숫자 + 작은 라벨. 값이 아직 없으면 '…', 못 받았으면 '—' (0으로 보이면 지어낸 숫자가 된다) */
function Tile({ label, value, to, onClick, failed }: { label: string; value: ReactNode; to?: string; onClick?: () => void; failed?: boolean }) {
  const body = (
    <>
      <b className="home-w-stats__num figure">{failed ? '—' : (value ?? '…')}</b>
      <span className="home-w-stats__label">{label}</span>
    </>
  );
  return (
    <li>
      {to ? (
        <Link to={to} className="home-w-stats__tile">
          {body}
        </Link>
      ) : onClick ? (
        <button type="button" className="home-w-stats__tile" onClick={onClick}>
          {body}
        </button>
      ) : (
        <div className="home-w-stats__tile">{body}</div>
      )}
    </li>
  );
}
