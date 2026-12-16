// 요금제: 판(FREE·PRO·MAX·ENTERPRISE)마다 월 구독 가격·기본 제공 크레딧·만들기 한도(작업실 수·프로젝트 수) (BE plan_entitlements, GET /api/plans).
// 장당 단가는 판마다 두지 않는다: 계정 계약 단가 → 모델 단가 → 모델 기준 단가 (AI 모델 화면, BE ai-model.rules.ts).
// 월 한도도 없다: 생성은 크레딧으로만 조절한다 (BE usage.service.ts [월 한도는 없다]).
// 판마다 따로 저장한다(열마다 저장 단추): 한 판을 고치다가 다른 판 값까지 같이 바뀌는 일이 없게. 저장 전에 확인 창으로 한 번 더 말한다
// (다음 생성 요청부터 그 판의 모든 계정에 적용되는 값이라서).
// 범위·소수 자리 검증은 서버가 한다 (계정 설정과 같은 함수): 여기서 같은 규칙을 다시 쓰면 둘이 어긋날 때 헷갈린다
// 월 구독 가격(자동결제, PUT /api/plans/price)은 PRO·MAX 칸만 있다 (MAX는 PRO의 윗판, ENTERPRISE는 영업, FREE는 팔지 않음). 역할이 달라 저장 단추도 따로다:
//   월 가격·기본 제공 크레딧 = 재무(FINANCE)·소유자. 바꿀 수 없는 역할에게는 칸을 읽기 전용으로 두고 저장 단추를 숨긴다(막는 것은 서버)
//
// [배치]  넓은 화면: 판 네 열은 늘 같은 폭(표 table-layout: fixed + colgroup) — 칸 폭을 글자 길이에 맡기면 MAX 열만 좁아져 입력칸이 잘렸다.
//   규칙 날개는 표 오른쪽 (먼저 표를 보고, 헷갈릴 때 옆을 본다). 1500px 아래는 표가 좁아지지 않게 날개를 표 아래로.
//   좁은 화면(760px 아래): 판마다 카드 하나로 쌓는다.
//   표와 카드는 같은 칸 그리기 함수(field)를 써서 내용이 어긋나지 않는다 (한쪽은 CSS로 숨긴다)
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { ConfirmDialog, ErrorLine, I, Icon, Loaded, useLoad, type ConfirmAsk } from '../../core/ui';
import { admin, when, won } from '../api';
import { Head } from '../parts';
import { can } from '../roles';
import { useMe } from '../session';

type Edition = 'FREE' | 'PRO' | 'MAX' | 'ENTERPRISE';
type Plan = {
  edition: Edition;
  label: string;
  monthlyPriceKrw: number | null;
  weeklyCreditKrw: number | null; // 기본 제공 크레딧(원/주). null = 없음 (FREE만 서버 기본값)
  maxWorkspaces: number | null; // 계정이 대표인 작업실 수 한도. null = 제한 없음
  maxProjectsPerWorkspace: number | null; // 작업실마다 프로젝트 수 한도 (보관 포함). null = 제한 없음
  maxFilesPerProject: number | null; // 프로젝트마다 올린 자료 수 한도 (휴지통 제외). null = 제한 없음
  updatedAt: string | null;
  updatedBy: string | null;
};
// 표 칸에 적는 중인 값 (문자열 그대로, 빈 칸 = 정하지 않음). 판마다 한 줄
type Row = { month: string; weekly: string; ws: string; proj: string; files: string };
type Draft = Record<Edition, Row>;
type Plans = { defaults: { freeWeeklyCreditKrw: number }; plans: Plan[] };

/** 표의 줄 (넓은 화면은 줄, 좁은 화면은 카드 안의 칸) */
const FIELDS = [
  { key: 'month', label: '월 구독 가격 (원)' },
  { key: 'weekly', label: '기본 제공 크레딧 (원/주)' },
  { key: 'ws', label: '작업실 수 (계정당)' },
  { key: 'proj', label: '프로젝트 수 (작업실당)' },
  { key: 'files', label: '자료 수 (프로젝트당)' },
] as const;
type FieldKey = (typeof FIELDS)[number]['key'];

export default function Plans() {
  const d = useLoad(() => admin.get<Plans>('/plans'), []);
  return (
    <>
      <Head en="Plans" title="요금제" lead="요금제별 PRO·MAX 월 구독 가격, 기본 제공 크레딧, 작업실·프로젝트 수 한도를 정해요. 장당 단가는 AI 모델 화면에서 모델마다 정해요." />
      <div className="admin-plans__layout">
        <div className="admin-plans__main">
          <Loaded state={d} rows={4}>
            {(p) => <PlanTable data={p} onSaved={d.reload} />}
          </Loaded>
        </div>
        {/* 규칙은 표 오른쪽 날개에 펼쳐 둔다: 표 위에 두면 표가 아래로 밀리고, 접어 두면 아무도 안 열어 봤다 */}
        <aside className="sheet stock stack-sm admin-plans__how" aria-labelledby="plan-rules">
          <h2 className="h3" id="plan-rules">
            규칙
          </h2>
          <ul className="admin-plans__steps">
            <li>
              <b>단가 적용 순서</b> 계정 계약 단가 → 모델 단가 → 모델 기준 단가 (요금제마다 단가는 없어요)
            </li>
            <li>
              <b>기본 제공 크레딧</b> 매주 수요일 12시에 초기화돼요. 사용하지 않은 크레딧은 다음 주로 이월되지 않아요.
            </li>
            <li>
              <b>크레딧 사용 순서</b> 주간 크레딧 → 코드·운영자 크레딧 → 유료 요금제는 초과 금액 청구
            </li>
            <li>
              <b>FREE</b> 크레딧이 곧 상한이에요. 다 쓰면 다음 수요일까지 만들 수 없어요.
            </li>
            <li>
              <b>작업실·프로젝트·자료 수</b> 대표인 작업실 수, 작업실마다 프로젝트 수(보관 포함), 프로젝트마다 올린 자료 수(휴지통 제외)예요. 비우면 제한 없음. 한도를 낮춰도 이미 만든 작업실과 프로젝트는 유지돼요. 한도를 넘으면 새로 만들 수 없어요.
            </li>
            <li>바꾼 값은 다음 생성 요청부터 적용돼요.</li>
          </ul>
        </aside>
      </div>
    </>
  );
}

function PlanTable({ data, onSaved }: { data: Plans; onSaved: () => void }) {
  const init = () =>
    Object.fromEntries(
      data.plans.map((p) => [
        p.edition,
        {
          month: p.monthlyPriceKrw === null ? '' : String(p.monthlyPriceKrw),
          weekly: p.weeklyCreditKrw === null ? '' : String(p.weeklyCreditKrw),
          ws: p.maxWorkspaces === null ? '' : String(p.maxWorkspaces),
          proj: p.maxProjectsPerWorkspace === null ? '' : String(p.maxProjectsPerWorkspace),
          files: p.maxFilesPerProject === null ? '' : String(p.maxFilesPerProject),
        },
      ]),
    ) as Draft;
  const me = useMe();
  const canPrice = can(me.role, 'planPrice');
  const [form, setForm] = useState(init);
  // 저장 뒤 onSaved로 다시 읽어 새 data가 오면 칸을 서버 값으로 맞춘다: Loaded는 다시 읽는 동안 이 표를 그대로 두어 처음 값(useState)이 남는다.
  // 서버 값이 바뀐 칸만 바꾼다: 표 전체를 덮으면 한 판(또는 월 가격)을 저장할 때 아직 저장하지 않은 다른 칸에 적던 값까지 사라진다
  const base = useRef(form);
  useEffect(() => {
    const prev = base.current;
    const next = init();
    base.current = next;
    setForm((f) => {
      const out = { ...f };
      for (const e of Object.keys(next) as Edition[]) {
        const keep = <K extends keyof Row>(k: K) => (prev[e]?.[k] === next[e][k] && f[e] ? f[e][k] : next[e][k]);
        out[e] = { month: keep('month'), weekly: keep('weekly'), ws: keep('ws'), proj: keep('proj'), files: keep('files') };
      }
      return out;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 서버 값(data)이 새로 올 때만 칸을 맞춘다 (init은 data로 만드는 함수)
  }, [data]);
  const [ask, setAsk] = useState<ConfirmAsk | null>(null);
  const [error, setError] = useState('');
  const def = data.defaults;
  const set = (e: Edition, k: keyof Row, v: string) => setForm((f) => ({ ...f, [e]: { ...f[e], [k]: v } }));
  /** 이 판의 기본 제공 크레딧 빈 칸이 뜻하는 값: FREE는 서버 기본값, 다른 판은 없음 */
  const weeklyFallback = (e: Edition) => (e === 'FREE' ? won(def.freeWeeklyCreditKrw) : '없음');

  /** 월 구독 가격 저장 (PRO·MAX). 빈 칸 = 팔지 않음. 새로 시작하는 구독부터 적용된다는 것을 확인 창에서 한 번 더 말한다 */
  const savePrice = (p: Plan) => {
    const v = form[p.edition].month.trim();
    setError('');
    if (v !== '' && !/^\d+$/.test(v)) return setError('월 가격은 원 단위 숫자로 입력해 주세요.');
    const price = v === '' ? null : Number(v);
    setAsk({
      title: `${p.label} 월 가격 저장`,
      question:
        price === null
          ? `${p.label}의 신규 구독을 중지할까요? 기존 구독의 자동결제는 그대로 유지돼요.`
          : `${p.label} 월 가격을 ${won(price)}으로 저장할까요? 새로 시작하는 구독부터 적용돼요. 쓰는 중인 구독은 시작할 때의 가격으로 계속 결제돼요.`,
      confirmLabel: '저장',
      danger: false,
      onConfirm: () => admin.put('/plans/price', { edition: p.edition, monthlyPriceKrw: price }).then(onSaved),
    });
  };

  /**
   * 판 하나 저장 (열의 저장 단추): 기본 제공 크레딧 + 만들기 한도(작업실 수·프로젝트 수). 재무·소유자 — 막는 것은 서버.
   * 바뀐 묶음만 보낸다 (PUT /api/plans/weekly-credit · /api/plans/limits): 안 바뀐 값까지 보내면 감사 기록에 같은 값이 계속 쌓인다
   */
  const save = (p: Plan) => {
    const v = form[p.edition];
    setError('');
    const num = (raw: string) => (raw.trim() === '' ? null : Number(raw.trim()));
    if ([v.weekly, v.ws, v.proj, v.files].some((x) => x.trim() !== '' && !/^\d+$/.test(x.trim())))
      return setError('숫자만 입력해 주세요. 비우면 크레딧은 없음, 한도는 제한 없음이에요.');
    if ((num(v.ws) ?? 1) < 1 || (num(v.proj) ?? 1) < 1 || (num(v.files) ?? 1) < 1)
      return setError('작업실·프로젝트·자료 수는 1개 이상이에요. 제한이 없으면 비워 두세요.');
    const weekly = num(v.weekly);
    const limits = { maxWorkspaces: num(v.ws), maxProjectsPerWorkspace: num(v.proj), maxFilesPerProject: num(v.files) };
    const weeklyChanged = weekly !== p.weeklyCreditKrw;
    const limitsChanged = limits.maxWorkspaces !== p.maxWorkspaces || limits.maxProjectsPerWorkspace !== p.maxProjectsPerWorkspace || limits.maxFilesPerProject !== p.maxFilesPerProject;
    if (!weeklyChanged && !limitsChanged) return setError('변경 항목이 없어요.');
    const cap = (n: number | null, unit: string) => (n === null ? '제한 없음' : `${n}${unit}`);
    const lines = [
      weeklyChanged && `기본 제공 크레딧 주 ${weekly === null ? weeklyFallback(p.edition) : won(weekly)} (이번 주에 쓴 금액은 그대로라 낮추면 이번 주 남은 금액이 0이 될 수 있어요)`,
      limitsChanged && `작업실 ${cap(limits.maxWorkspaces, '개')} · 작업실마다 프로젝트 ${cap(limits.maxProjectsPerWorkspace, '개')} · 프로젝트마다 자료 ${cap(limits.maxFilesPerProject, '개')} (이미 만든 작업실과 프로젝트는 유지되고, 한도를 넘으면 새로 만들 수 없어요)`,
    ].filter(Boolean);
    setAsk({
      title: `${p.label} 요금제 저장`,
      question: `${p.label}: ${lines.join(' / ')}. 해당 요금제를 사용하는 모든 계정에 바로 적용돼요 (계정마다 따로 정한 크레딧은 빼고).`,
      confirmLabel: '저장',
      danger: false,
      onConfirm: async () => {
        if (weeklyChanged) await admin.put('/plans/weekly-credit', { edition: p.edition, weeklyCreditKrw: weekly });
        if (limitsChanged) await admin.put('/plans/limits', { edition: p.edition, ...limits });
        onSaved();
      },
    });
  };

  /** 줄 이름 아래 작은 안내 (표의 왼쪽 칸, 카드의 칸 이름 아래) */
  const hint = (k: FieldKey): string =>
    ({
      month: '카드 자동결제 · 비우면 신규 구독 중지',
      weekly: '수요일 12시 초기화 · 비우면 없음',
      ws: '대표인 작업실 · 비우면 제한 없음',
      proj: '보관 포함 · 비우면 제한 없음',
      files: '휴지통 제외 · 비우면 제한 없음',
    })[k];

  /** 판 하나의 칸 하나 (표와 카드가 같이 쓴다) */
  const field = (p: Plan, k: FieldKey): ReactNode => {
    if (k === 'month')
      return p.edition === 'PRO' || p.edition === 'MAX' ? (
        <div className="admin-plans__price">
          <input className="input num" inputMode="numeric" aria-label={`${p.label} 월 구독 가격`} placeholder="신규 구독 중지" readOnly={!canPrice} value={form[p.edition].month} onChange={(e) => set(p.edition, 'month', e.target.value)} />
          {canPrice ? (
            <button type="button" className="btn btn--small btn--quiet" onClick={() => savePrice(p)}>
              <Icon d={I.save} />
              가격 저장
            </button>
          ) : (
            <small className="muted admin-plans__hint">재무·소유자만 바꿀 수 있어요</small>
          )}
        </div>
      ) : (
        <span className="muted admin-plans__none">{p.edition === 'FREE' ? '—' : '영업 계약'}</span>
      );
    // 만들기 한도: 빈 칸 = 제한 없음. 이미 넘게 가진 데이터는 그대로, 새로 만드는 것만 막는다 (BE plans/billing-account.ts)
    if (k === 'ws' || k === 'proj' || k === 'files')
      return (
        <input className="input num" inputMode="numeric" aria-label={`${p.label} ${{ ws: '작업실 수 한도', proj: '작업실마다 프로젝트 수 한도', files: '프로젝트마다 자료 수 한도' }[k]}`} placeholder="제한 없음" readOnly={!canPrice} value={form[p.edition][k]} onChange={(e) => set(p.edition, k, e.target.value)} />
      );
    // 주간 크레딧을 먼저 쓰고, 모자라면 프로모션·운영자 크레딧, 그다음 (유료 판) 일반 청구 (BE usage.service.ts drawCredit)
    return (
      <input className="input num" inputMode="numeric" aria-label={`${p.label} 기본 제공 크레딧`} placeholder={weeklyFallback(p.edition)} readOnly={!canPrice} value={form[p.edition].weekly} onChange={(e) => set(p.edition, 'weekly', e.target.value)} />
    );
  };
  const saveButton = (p: Plan) =>
    canPrice && (
      <button type="button" className="btn btn--small admin-plans__save" aria-label={`${p.label} 저장`} onClick={() => save(p)}>
        <Icon d={I.save} />
        저장
      </button>
    );
  // 날짜와 바꾼 사람을 두 줄로: 한 줄로 이으면 같은 폭 칸에서 넘쳐 옆 칸 글자와 겹쳤다. 긴 이메일은 칸 안에서 줄을 바꾼다
  const changed = (p: Plan) =>
    p.updatedAt ? (
      <>
        {when(p.updatedAt)}
        {p.updatedBy && <span className="admin-plans__who">{p.updatedBy}</span>}
      </>
    ) : (
      '변경 기록 없음'
    );

  return (
    <div className="stack-sm">
      {/* 넓은 화면: 판 네 열을 같은 폭으로 */}
      <div className="admin-table admin-plans admin-plans--table" role="region" aria-label="요금제 설정 표" tabIndex={0}>
        <table className="table">
          <colgroup>
            <col className="admin-plans__labelcol" />
            {data.plans.map((p) => (
              <col key={p.edition} />
            ))}
          </colgroup>
          <thead>
            <tr>
              <th scope="col">
                <span className="visually-hidden">항목</span>
              </th>
              {data.plans.map((p) => (
                <th key={p.edition} scope="col">
                  {p.label}
                  {/* 마지막 변경은 판 이름 아래 작게 (따로 줄을 두면 표가 길어졌다) */}
                  <small className="muted admin-plans__hint">{changed(p)}</small>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {FIELDS.map((f) => (
              <tr key={f.key}>
                <th scope="row">
                  {f.label}
                  <small className="muted admin-plans__hint">{hint(f.key)}</small>
                </th>
                {data.plans.map((p) => (
                  <td key={p.edition}>{field(p, f.key)}</td>
                ))}
              </tr>
            ))}
            <tr>
              <th scope="row">
                <span className="visually-hidden">요금제별 저장</span>
              </th>
              {data.plans.map((p) => (
                <td key={p.edition}>{saveButton(p)}</td>
              ))}
            </tr>
          </tbody>
        </table>
      </div>
      {/* 좁은 화면: 판마다 카드 하나 (표의 다섯 열이 390px에 들어가지 않는다) */}
      <div className="admin-plans--cards">
        {data.plans.map((p) => (
          <section key={p.edition} className="sheet stock stack-sm admin-plans__card" aria-label={`${p.label} 요금제`}>
            <h3 className="h3">
              {p.label}
              <small className="muted admin-plans__hint">{changed(p)}</small>
            </h3>
            {FIELDS.map((f) => (
              <div key={f.key} className="admin-plans__cardfield">
                <span className="admin-cell__label">
                  {f.label}
                  <small className="muted admin-plans__hint">{hint(f.key)}</small>
                </span>
                {field(p, f.key)}
              </div>
            ))}
            {saveButton(p)}
          </section>
        ))}
      </div>
      {error && <ErrorLine text={error} />}
      <ConfirmDialog ask={ask} onClose={() => setAsk(null)} />
    </div>
  );
}
