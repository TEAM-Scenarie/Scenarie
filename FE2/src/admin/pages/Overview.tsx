// 개요: 서비스 전체 숫자를 한눈에. Stripe·Vercel 같은 관리 화면처럼 위에 작은 지표 카드(숫자 + 최근 추세 선)를 한 줄로 두고,
// 카드를 누르면 아래 큰 그래프가 그 지표로 바뀐다 (기간 7·30·90일). 나머지 숫자는 한 줄짜리 목록으로 접어 블록을 줄였다.
// 서버가 스키마에 없는 값은 null로 보낸다(지어내지 않는다는 약속) → '-'로 보이고 0과 구분된다.
// 그래프는 의존성 없이 SVG로 그린다 (막대 하나 = 하루, 막대에 올리면 날짜·값)
import { useState, type ReactNode } from 'react';
import { openExternal, reportPlatformError } from '../../core/platform';
import { Loaded, Tabs, useLoad } from '../../core/ui';
import { Chip } from '../parts';
import { admin, num, won } from '../api';

type OverviewData = {
  users: { total: number | null; new7d: number | null; suspended: number | null };
  workspaces: { total: number | null; deleted: number | null };
  projects: { total: number | null; active: number | null };
  // 원가·청구·크레딧은 돈 숫자라 재무·소유자만 값 (다른 역할 null)
  drafts: { imagesThisMonth: number | null; costThisMonthKrw?: number | null; billedThisMonthKrw?: number | null; creditThisMonthKrw?: number | null };
  // 운영 스위치 (관리자 '긴급 설정', BE system-settings.service.ts)
  switches?: { signup_blocked: boolean; ai_paused: boolean; share_links_paused: boolean };
  // 서버 설정 요약: 소유자만, 아니면 null (BE admin.service.ts settingsView. 비밀값 없음)
  settings?: Settings | null;
  codes: { active: number | null; redemptions7d: number | null };
  // 지금 효과 있는 라이선스가 있는 계정 수 (판별)
  licenses?: { pro: number | null; max: number | null; enterprise: number | null };
  errors: { last24h: number | null };
  // 돈 숫자: 재무·소유자만 값, 다른 역할은 null → '-' (BE admin.service.ts billingNumbers, 역할 표 roles.ts money)
  billing?: { mrrKrw: number | null; pastDue: number | null; licensesEnding7d: number | null };
};

/** 하루별 숫자 (BE GET /api/overview/series). 돈 줄은 재무·소유자만, 아니면 null */
type Series = {
  days: string[];
  signups: number[];
  workspaces: number[];
  projects: number[];
  images: number[];
  errors: number[];
  costKrw: number[] | null;
  billedKrw: number[] | null;
};
type MetricKey = 'signups' | 'workspaces' | 'projects' | 'images' | 'costKrw' | 'billedKrw' | 'errors';

type Settings = {
  aiProvider: string;
  aiImageModel: string | null;
  mailDriver: string;
  storageDriver: string;
  errorAlertEmail: boolean;
  deliveryAutoAcceptDays: number;
  deliveryReminderDays: number[] | number;
  freeCreditOnly: boolean;
  freeWeeklyCreditKrw: number;
};

const SWITCH_LABEL = { signup_blocked: '새 가입 막음', ai_paused: 'AI 시안 멈춤', share_links_paused: '공유 링크 멈춤' } as const;
const RANGES = [7, 30, 90] as const;

export default function Overview() {
  const state = useLoad(() => admin.get<OverviewData>('/overview'), []);
  const [days, setDays] = useState<(typeof RANGES)[number]>(30);
  const series = useLoad(() => admin.get<Series>(`/overview/series?days=${days}`), [days]);
  const [metric, setMetric] = useState<MetricKey>('signups');
  const today = new Date().toLocaleDateString('ko-KR', { month: 'long', day: 'numeric', weekday: 'short' });
  return (
    <Loaded state={state} rows={4}>
      {(d) => {
        const s = series.data;
        const on = d.switches ? (Object.keys(SWITCH_LABEL) as (keyof typeof SWITCH_LABEL)[]).filter((k) => d.switches![k]) : [];
        // 위 지표 카드: 숫자는 지금 값, 선은 최근 기간의 하루별 값. 돈 줄을 못 보는 역할에는 돈 카드를 빼지 않고 '-'로 둔다
        const cards: { key: MetricKey; label: string; value: string; sub: string; money?: boolean }[] = [
          { key: 'signups', label: '사용자', value: num(d.users?.total), sub: `7일 +${num(d.users?.new7d)}` },
          { key: 'workspaces', label: '작업실', value: num(d.workspaces?.total), sub: `삭제됨 ${num(d.workspaces?.deleted)}` },
          { key: 'projects', label: '진행 중 프로젝트', value: num(d.projects?.active), sub: `전체 ${num(d.projects?.total)}` },
          { key: 'images', label: '이번 달 AI 이미지', value: num(d.drafts?.imagesThisMonth), sub: '장' },
          { key: 'costKrw', label: '이번 달 AI 원가', value: won(d.drafts?.costThisMonthKrw), sub: `크레딧 ${won(d.drafts?.creditThisMonthKrw)}`, money: true },
          { key: 'billedKrw', label: '이번 달 청구', value: won(d.drafts?.billedThisMonthKrw), sub: `MRR ${won(d.billing?.mrrKrw)}`, money: true },
          { key: 'errors', label: '오류 (24시간)', value: num(d.errors?.last24h), sub: '서로 다른 오류' },
        ];
        const now = cards.find((c) => c.key === metric)!;
        const line = s ? s[metric] : null;
        return (
          <>
            <header className="ov-head">
              <div>
                <p className="ov-head__date">
                  <span className="board__tag">Admin</span>
                  {today}
                </p>
                <h1>서비스 개요</h1>
              </div>
              <div className="ov-head__state" aria-label="운영 상태">
                {d.switches &&
                  (on.length === 0 ? (
                    <Chip tone="olive">모두 정상</Chip>
                  ) : (
                    on.map((k) => (
                      <a key={k} href="#/emergency" className="ov-head__alert">
                        <Chip tone="clay">{SWITCH_LABEL[k]}</Chip>
                      </a>
                    ))
                  ))}
              </div>
            </header>

            <div className="ov-kpis" role="list">
              {cards.map((c) => {
                const points = s ? s[c.key] : null;
                return (
                  <button
                    key={c.key}
                    type="button"
                    role="listitem"
                    className="ov-kpi"
                    aria-pressed={metric === c.key}
                    onClick={() => setMetric(c.key)}
                  >
                    <span className="ov-kpi__label">{c.label}</span>
                    <span className="ov-kpi__value num">{c.value}</span>
                    <span className="ov-kpi__sub muted">{c.sub}</span>
                    {points ? <Spark points={points} /> : <span className="ov-kpi__spark" aria-hidden="true" />}
                  </button>
                );
              })}
            </div>

            <section className="ov-chart wing__box" aria-label={`${now.label} 그래프`}>
              <div className="ov-chart__head">
                <h2 className="wing__title" data-en="Trend">
                  {SERIES_LABEL[metric]}
                </h2>
                <Tabs
                  label="기간"
                  idPrefix="ov-range"
                  items={RANGES.map((r) => ({ key: String(r), label: `${r}일` }))}
                  value={String(days)}
                  onChange={(k) => setDays(Number(k) as (typeof RANGES)[number])}
                />
              </div>
              {line && s ? (
                <Bars days={s.days} points={line} money={metric === 'costKrw' || metric === 'billedKrw'} />
              ) : series.error ? (
                <p className="muted">그래프를 불러오지 못했어요.</p>
              ) : now.money && s ? (
                <p className="muted">돈 숫자는 재무·소유자만 볼 수 있어요.</p>
              ) : (
                <div className="ov-bars ov-bars--loading" aria-busy="true" />
              )}
            </section>

            <div className="ov-lists">
              <List
                en="Accounts"
                title="계정·작업실"
                rows={[
                  ['정지된 사용자', num(d.users?.suspended), '#/users'],
                  ['최근 7일 가입', num(d.users?.new7d), '#/users'],
                  ['삭제된 작업실', num(d.workspaces?.deleted), '#/workspaces'],
                  ['사용 가능한 코드', num(d.codes?.active), '#/codes'],
                  ['최근 7일 코드 등록', num(d.codes?.redemptions7d), '#/codes'],
                ]}
              />
              <List
                en="Plans"
                title="요금제·결제"
                rows={[
                  ['PRO 계정', num(d.licenses?.pro)],
                  ['MAX 계정', num(d.licenses?.max)],
                  ['ENTERPRISE 계정', num(d.licenses?.enterprise)],
                  ['결제 연체', num(d.billing?.pastDue), '#/billing'],
                  ['7일 안에 끝나는 라이선스', num(d.billing?.licensesEnding7d)],
                ]}
              />
              {d.settings && <SettingsList s={d.settings} />}
            </div>
          </>
        );
      }}
    </Loaded>
  );
}

const SERIES_LABEL: Record<MetricKey, string> = {
  signups: '하루 가입',
  workspaces: '하루 새 작업실',
  projects: '하루 새 프로젝트',
  images: '하루 AI 이미지 (장)',
  costKrw: '하루 AI 원가',
  billedKrw: '하루 청구 금액',
  errors: '하루 새 오류',
};

/** 카드 안 작은 추세 선 (값이 모두 0이면 바닥 선) */
function Spark({ points }: { points: number[] }) {
  const max = Math.max(1, ...points);
  const w = 100;
  const h = 28;
  const step = points.length > 1 ? w / (points.length - 1) : w;
  const d = points.map((p, i) => `${i === 0 ? 'M' : 'L'}${(i * step).toFixed(1)},${(h - 2 - (p / max) * (h - 4)).toFixed(1)}`).join(' ');
  return (
    <svg className="ov-kpi__spark" viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none" aria-hidden="true">
      <path d={`${d} L${w},${h} L0,${h} Z`} className="ov-spark__area" />
      <path d={d} className="ov-spark__line" />
    </svg>
  );
}

/** 큰 그래프: 막대 하나 = 하루. 맨 위 값·합계·평균을 같이 적는다 (막대에 올리면 날짜·값) */
function Bars({ days, points, money }: { days: string[]; points: number[]; money: boolean }) {
  const fmt = (n: number) => (money ? won(n) : num(n));
  const max = Math.max(...points, 0);
  const total = points.reduce((a, b) => a + b, 0);
  const md = (d: string) => `${Number(d.slice(5, 7))}.${Number(d.slice(8, 10))}`;
  return (
    <>
      <p className="ov-chart__sum">
        합계 <b className="num">{fmt(total)}</b>
        <span className="muted"> · 하루 평균 {fmt(Math.round((total / Math.max(1, points.length)) * 10) / 10)} · 가장 많은 날 {fmt(max)}</span>
      </p>
      <div className="ov-bars" role="img" aria-label={`최근 ${days.length}일, 합계 ${fmt(total)}`}>
        {points.map((p, i) => (
          <span key={days[i]} className="ov-bars__bar" title={`${md(days[i])} · ${fmt(p)}`}>
            <span style={{ height: `${max ? Math.max(p ? 4 : 0, (p / max) * 100) : 0}%` }} />
          </span>
        ))}
      </div>
      <div className="ov-bars__axis muted" aria-hidden="true">
        <span>{md(days[0])}</span>
        <span>{md(days[Math.floor(days.length / 2)])}</span>
        <span>오늘</span>
      </div>
    </>
  );
}

/** 한 줄짜리 숫자 목록 (누를 수 있는 줄은 그 화면으로) */
function List({ en, title, rows }: { en: string; title: string; rows: [string, ReactNode, string?][] }) {
  return (
    <section className="wing__box">
      <h2 className="wing__title" data-en={en}>
        {title}
      </h2>
      <dl className="ov-list">
        {rows.map(([k, v, to]) => (
          <div key={k}>
            <dt>{to ? <a href={to}>{k}</a> : k}</dt>
            <dd className="num">{v}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

// 메일은 Resend(SMTP)로 보낸다: 보낸 메일·반송·수신 거부는 Resend 대시보드에서 본다. 키는 넣지 않고 주소만 건다
const RESEND_EMAILS = 'https://resend.com/emails';
/** 메일 드라이버 + Resend 대시보드 링크. 데스크톱 앱에서는 기본 브라우저로 연다 (core/platform.ts openExternal) */
function MailLink({ driver }: { driver: string }) {
  return (
    <>
      {driver}{' '}
      <a
        href={RESEND_EMAILS}
        target="_blank"
        rel="noopener noreferrer"
        onClick={(e) => {
          e.preventDefault();
          void openExternal(RESEND_EMAILS).catch(reportPlatformError);
        }}
      >
        Resend 대시보드 ↗
      </a>
    </>
  );
}

/** 서버 설정 (.env). 바꾸려면 서버의 .env를 고치고 다시 띄운다: 여기서는 지금 어떻게 도는지만 본다 (소유자만) */
function SettingsList({ s }: { s: Settings }) {
  const days = Array.isArray(s.deliveryReminderDays) ? s.deliveryReminderDays : [s.deliveryReminderDays];
  return (
    <List
      en="Server"
      title="서버 설정"
      rows={[
        ['AI', s.aiProvider === 'mock' ? '시험용 (mock)' : `${s.aiProvider}${s.aiImageModel ? ` · ${s.aiImageModel}` : ''}`],
        ['메일', s.mailDriver === 'console' ? '보내지 않음 (console)' : <MailLink driver={s.mailDriver} />],
        ['파일 저장', s.storageDriver],
        ['오류 알림 메일', s.errorAlertEmail ? '켜짐' : '꺼짐'],
        ['납품 자동 확정', `${s.deliveryAutoAcceptDays}일`],
        ['납품 리마인더', days.length ? `${days.join('·')}일째` : '보내지 않음'],
        ['FREE 주간 크레딧', `${won(s.freeWeeklyCreditKrw)} · 요금제 화면에서 바꿔요 · 수요일 12시 초기화${s.freeCreditOnly ? ' (FREE는 크레딧으로만)' : ''}`],
      ]}
    />
  );
}
