import { reportPlatformError } from '../../core/platform';
// 코드(프로모션 코드·제품 키): 예전 관리자 페이지(BE src/admin/admin-page.html)의 기능을 그대로 옮겼다.
//   큰 탭 두 개(프로모션 코드 | 제품 키, 주소 #/codes/promo · #/codes/key에 남겨 새로고침해도 그대로) 안에
//   상태 탭 · 찾기 · CSV, 제품 키 탭만 판(PRO·MAX·기업용)·기간 열과 판 거르기 (혜택 열은 프로모션만).
//   만들기(프로모션 1개 = 혜택 1~3개 / 제품 키 N개 = 판 + 기간, 둘 다 최대 사용·기한·안내 글) · 방금 만든 코드 복사·CSV
//   · 사용 중지·다시 켜기 · 지우기(등록 안 된 코드, 또는 혜택·라이선스를 모두 거둔 코드) · 등록한 사람과 받은 작업실(프로모션: 혜택, 제품 키: 라이선스 기간) · 혜택 회수
// 서버 API: GET /api/codes(·/counts·.csv), POST /api/codes, PATCH /api/codes/:code, GET /api/codes/:code/redemptions, POST /api/grants/:id/revoke
// 혜택의 숫자와 키의 기간은 운영자가 여기서 정한다. 판별 기본 기간(editionPresets.ts)은 미리 채워 주는 임시 값일 뿐이다 (BE license.rules.ts)
import { useState, type ReactNode } from 'react';
import { ConfirmDialog, Dialog, Empty, ErrorLine, I, Icon, IconButton, Loaded, Tabs, useAction, useLoad, type ConfirmAsk } from '../../core/ui';
import { benefitLabel, EDITION, GRANT_STATUS, periodLabel, type Benefit, type BenefitType, type Edition, type Grant, type Period } from '../../core/labels';
import { admin, day, download, num, qs, when } from '../api';
import { EDITION_PRESETS, KEY_EDITIONS, PROMO_PRESET, type KeyEdition, type PresetBenefit } from '../editionPresets';
import { Chip, Head, Kpis, Search, useOverview } from '../parts';
import { DateSelect } from '../../core/DateSelect';
import { can } from '../roles';
import { useMe } from '../session';
import { copyText } from '../../core/platform';

type Kind = 'promo' | 'key';
type Code = {
  code: string;
  display: string; // 제품 키는 XXXXX-XXXXX-... (복사·안내용)
  kind: Kind;
  edition: Edition | null; // 제품 키의 판 (프로모션은 null)
  period: Period | null; // 제품 키의 라이선스 기간 (프로모션은 null)
  note: string;
  benefits: Benefit[]; // 프로모션만 (제품 키는 빈 목록)
  maxUses: number | null;
  usedCount: number;
  expiresAt: string | null;
  disabledAt: string | null;
  createdAt: string;
  status: 'active' | 'disabled' | 'expired' | 'used_up';
};
type Redemption = {
  userId: string;
  email: string;
  name: string;
  redeemedAt: string;
  grants: Grant[]; // 프로모션 코드의 혜택 (제품 키는 빈 목록)
  license: LicenseRow | null; // 제품 키: 이 등록으로 생긴 라이선스
};
const BENEFIT: Record<BenefitType, { label: string; unit: string; help: string; max: number; icon: string }> = {
  FREE_IMAGES: { label: '무료 AI 시안', unit: '장', help: '무료 시안이 크레딧보다 먼저 쓰여요 (0원)', max: 100000, icon: I.sparkles },
  PRICE_DISCOUNT: { label: '단가 할인', unit: '%', help: '혜택 기간에 새로 생성하는 시안의 장당 단가에 적용돼요', max: 100, icon: I.tag },
  CREDIT: { label: '크레딧', unit: '원', help: '등록하면 바로 계정 크레딧에 더해져요. AI 시안 비용이 크레딧에서 먼저 차감돼요', max: 10_000_000, icon: I.receipt },
};
const TYPES = Object.keys(BENEFIT) as BenefitType[];
const EDITIONS = Object.keys(EDITION) as Edition[];
export const EDITION_ICON: Record<Edition, string> = { PRO: I.star, MAX: I.sparkles, ENTERPRISE: I.crown };
const KIND_LABEL: Record<Kind, string> = { promo: '프로모션 코드', key: '제품 키' };
/** 라이선스 한 행 (BE redeem-code.service.ts LicenseHistoryView). 작업실 상세(Workspaces.tsx)도 쓴다 */
export type LicenseRow = {
  edition: Edition;
  source: 'key' | 'admin' | 'subscription'; // 제품 키 · 운영자 켜기 · 자동결제 구독
  note: string | null; // 운영자 켜기의 메모
  startsAt: string;
  endsAt: string;
  revokedAt: string | null;
  status: 'active' | 'ended' | 'revoked';
  period: Period | null;
  code: string | null; // 제품 키 앞 5자 (운영자 켜기·구독은 null)
  createdAt: string;
};
export const LICENSE_SOURCE = { key: '제품 키', admin: '운영자', subscription: '구독 결제' } as const;
export const LICENSE_STATUS = {
  active: { label: '사용 중', tone: 'olive' },
  ended: { label: '만료', tone: 'stone' },
  revoked: { label: '회수됨', tone: 'clay' },
} as const;
const PERIOD_MAX = { day: 1095, month: 36 }; // BE license.rules.ts PERIOD_LIMITS
const GRANT_TONE = { active: 'olive', used_up: 'honey', expired: 'stone', revoked: 'clay' } as const;

const STATUS = {
  active: { label: '사용 가능', tone: 'olive' },
  disabled: { label: '사용 중지', tone: 'clay' },
  expired: { label: '만료', tone: 'stone' },
  used_up: { label: '소진', tone: 'honey' },
} as const;
const LIMIT = 500; // 서버 목록 상한 (redeem-code.service.ts ADMIN_LIST_LIMIT)

/** CSV 칸: 수식으로 읽히는 첫 글자(= + - @)를 막고 쉼표·따옴표를 감싼다 (예전 페이지와 같은 규칙) */
const csvCell = (v: unknown) => {
  let s = String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

// 큰 탭은 주소 해시 두 번째 조각(#/codes/key). 해시를 바꿀 때 replaceState를 쓴다: hashchange가 나면 AdminApp이 맨 위로 올려
// 탭을 누를 때마다 화면이 튄다. 뒤로 가기 기록에 탭 이동을 쌓을 이유도 없다
const readKind = (): Kind => (location.hash.split('/')[2] === 'key' ? 'key' : 'promo');

/** 판 배지 (FREE / PRO / MAX / ENTERPRISE) */
// FREE(라이선스 없음)도 같은 모양의 칩으로: 글자만 두면 표에서 다른 판과 줄이 안 맞고 빠진 값처럼 보였다
const FREE_ICON = 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z';
export function EditionChip({ edition }: { edition: Edition | 'FREE' }) {
  return (
    <span className={`chip chip--small admin-edition admin-edition--${edition.toLowerCase()}`}>
      <Icon d={edition === 'FREE' ? FREE_ICON : EDITION_ICON[edition]} />
      {edition === 'FREE' ? 'FREE' : EDITION[edition]}
    </span>
  );
}

export default function Codes() {
  // 만들기·사용 중지·다시 켜기는 운영(OPS)·소유자만 (roles.ts = BE ADMIN_ACTIONS). 지원(SUPPORT)은 보기·CSV만
  const canWrite = can(useMe().role, 'codesWrite');
  const [kind, setKindState] = useState<Kind>(readKind);
  const setKind = (k: Kind) => {
    setKindState(k);
    setEdition('');
    history.replaceState(null, '', `#/codes/${k}`);
  };
  const [edition, setEdition] = useState<'' | Edition>('');
  const [status, setStatus] = useState<'all' | keyof typeof STATUS>('all');
  const [q, setQ] = useState('');
  const query = qs({ kind, edition: kind === 'key' ? edition : '', status: status === 'all' ? '' : status, q });
  const list = useLoad(() => admin.get<Code[]>(`/codes${query}`), [query]);
  const counts = useLoad(() => admin.get<{ promo: number; key: number }>('/codes/counts'), []);
  const reload = () => (list.reload(), counts.reload());
  const [creating, setCreating] = useState(false);
  const [who, setWho] = useState<Code | null>(null);
  const [ask, setAsk] = useState<ConfirmAsk | null>(null);
  const act = useAction(); // CSV 받기·다시 켜기처럼 확인 창 없이 바로 하는 일
  const isKey = kind === 'key';

  const toggle = (c: Code) => {
    const off = !c.disabledAt;
    const run = () => admin.patch(`/codes/${encodeURIComponent(c.code)}`, { disabled: off }).then(reload);
    // 다시 켜기는 바로, 끄기만 묻는다: 이미 나눠 준 코드가 갑자기 안 되는 일이라서
    if (!off) return void act.run(run);
    setAsk({ title: '사용 중지', question: `${c.display} 코드를 사용 중지할까요? 이미 등록한 사람은 그대로예요.`, confirmLabel: '사용 중지', onConfirm: run });
  };

  // 지우기: 등록 안 된 코드(잘못 만든 코드)나 혜택·라이선스를 모두 거둔 코드 (BE DELETE /api/codes/:code).
  // 효과가 남은 코드는 409 CODE_IN_USE → 확인 창에 서버 문구가 뜬다 (목록에 살아 있는 혜택 수가 없어 단추는 늘 보인다)
  const remove = (c: Code) =>
    setAsk({
      title: `${KIND_LABEL[kind]} 지우기`,
      question:
        c.usedCount === 0
          ? `${c.display}를 지울까요? 아무도 등록하지 않은 코드라 기록 없이 사라지고, 되돌릴 수 없어요.`
          : `${c.display}를 지울까요? 거둔 혜택·라이선스와 등록 기록(${c.usedCount}건)도 같이 지워지고, 되돌릴 수 없어요. 아직 효과가 남았으면 지워지지 않아요.`,
      confirmLabel: '지우기',
      onConfirm: () => admin.del(`/codes/${encodeURIComponent(c.code)}`).then(reload),
    });

  return (
    <>
      <Head en="Codes" title="코드" lead="프로모션 코드와 제품 키를 만들고, 등록 내역과 사용 여부를 관리해요.">
        {canWrite && (
          <button type="button" className="btn" onClick={() => setCreating(true)}>
            <Icon d={I.plus} />
            {KIND_LABEL[kind]} 만들기
          </button>
        )}
      </Head>
      <CodesKpis />
      <div className="admin-kindtabs">
        <Tabs
          label="코드 종류"
          idPrefix="code-kind"
          panelId="code-kind-panel"
          items={(['promo', 'key'] as Kind[]).map((k) => ({
            key: k,
            label: KIND_LABEL[k],
            icon: k === 'key' ? I.key : I.sparkles,
            count: counts.data?.[k],
          }))}
          value={kind}
          onChange={setKind}
        />
      </div>
      <div id="code-kind-panel" role="tabpanel" aria-labelledby={`code-kind-${kind}`} className="stack">
        <div className="toolbar">
          <Tabs
            label="코드 상태"
            idPrefix="code-status"
            panelId="code-list"
            items={[{ key: 'all' as const, label: '전체' }, ...(Object.keys(STATUS) as (keyof typeof STATUS)[]).map((k) => ({ key: k, label: STATUS[k].label }))]}
            value={status}
            onChange={setStatus}
          />
          <div className="list-filters">
            {isKey && (
              <select className="input" aria-label="요금제" value={edition} onChange={(e) => setEdition(e.target.value as typeof edition)}>
                <option value="">모든 요금제</option>
                {EDITIONS.map((e) => (
                  <option key={e} value={e}>
                    {EDITION[e]}
                  </option>
                ))}
              </select>
            )}
            <Search placeholder={isKey ? '키·안내 글' : '코드·안내 글'} onSearch={setQ} />
            <IconButton
              icon={I.download}
              label="이 조건으로 CSV 받기"
              disabled={act.busy}
              onClick={() => act.run(() => admin.blob(`/codes.csv${query}`).then((b) => download(b, `scenarie-${kind}-codes.csv`)))}
            />
          </div>
        </div>
        {act.error && <ErrorLine text={act.error} />}
        <div id="code-list" role="tabpanel" aria-labelledby={`code-status-${status}`}>
          <Loaded state={list} rows={6}>
            {(rows) =>
              rows.length === 0 ? (
                <Empty title={`${KIND_LABEL[kind]}가 없어요`} line="조건을 바꾸거나 새로 만들어 보세요." />
              ) : (
                <div className="admin-table" role="region" aria-label="코드 목록 표" tabIndex={0}>
                  <table className="table">
                    <thead>
                      <tr>
                        <th scope="col">{isKey ? '키' : '코드'}</th>
                        {isKey && <th scope="col">요금제</th>}
                        <th scope="col">상태</th>
                        <th scope="col" className="num">
                          사용
                        </th>
                        <th scope="col">기한</th>
                        <th scope="col">{isKey ? '기간' : '혜택'}</th>
                        <th scope="col">만든 시각</th>
                        <th scope="col">
                          <span className="visually-hidden">동작</span>
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {rows.map((c) => (
                        <tr key={c.code}>
                          <td>
                            <code className="admin-code">{c.display}</code>
                          </td>
                          {isKey && <td>{c.edition && <EditionChip edition={c.edition} />}</td>}
                          <td>
                            <Chip tone={STATUS[c.status].tone}>{STATUS[c.status].label}</Chip>
                          </td>
                          <td className="num">
                            {num(c.usedCount)} / {c.maxUses === null ? '∞' : num(c.maxUses)}
                          </td>
                          <td>{when(c.expiresAt)}</td>
                          <td className="admin-note">
                            {c.period && <b className="admin-benefit-line">{periodLabel(c.period)}</b>}
                            {c.benefits.map((b) => (
                              <b key={b.type} className="admin-benefit-line">
                                <Icon d={BENEFIT[b.type].icon} />
                                {b.label}
                              </b>
                            ))}
                            {c.note && <small>{c.note}</small>}
                          </td>
                          <td>{when(c.createdAt)}</td>
                          <td>
                            <div className="admin-rowacts">
                              <IconButton icon={I.copy} label="코드 복사" onClick={() => void copyText(c.display).catch(() => undefined)} />
                              <IconButton icon={I.users} label="등록한 사람" onClick={() => setWho(c)} />
                              {canWrite &&
                                (c.disabledAt ? (
                                  <IconButton icon={I.undo} label="다시 켜기" onClick={() => toggle(c)} />
                                ) : (
                                  <IconButton icon={I.lock} label="사용 중지" tone="danger" onClick={() => toggle(c)} />
                                ))}
                              {canWrite && <IconButton icon={I.trash} label="지우기" tone="danger" onClick={() => remove(c)} />}
                            </div>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  <p className="muted admin-pager">
                    {rows.length}개{rows.length >= LIMIT && ' (최근 500개까지만 보여요)'}
                  </p>
                </div>
              )
            }
          </Loaded>
        </div>
      </div>

      {creating && <CreateDialog initialKind={kind} onClose={() => setCreating(false)} onMade={reload} />}
      {who && <RedemptionsDialog code={who} onClose={() => setWho(null)} />}
      <ConfirmDialog ask={ask} onClose={() => setAsk(null)} />
    </>
  );
}

/**
 * 만들기 창의 칸 하나. 이름 줄 하나 + 입력 줄 하나로 고정한다: 도움말을 칸 아래에 두면 도움말이 있는 칸만 키가 커져
 * 한 줄에 놓인 이웃 칸과 높이가 어긋났다(운영자: '혜택만 위로 올라갔다'). 그래서 짧은 도움말은 이름 줄 오른쪽에 흐리게 붙이고,
 * 긴 것은 title(마우스를 올리면 보임)로 둔다. group = 단추 묶음(판·종류)이라 <label> 대신 role=group으로 감싼다
 */
function Cell({ label, hint, group, children }: { label: string; hint?: string; group?: boolean; children: ReactNode }) {
  const head = (
    <span className="admin-cell__label" title={hint}>
      {label}
      {hint && <small>{hint}</small>}
    </span>
  );
  return group ? (
    <div className="admin-cell" role="group" aria-label={label}>
      {head}
      {children}
    </div>
  ) : (
    <label className="admin-cell">
      {head}
      {children}
    </label>
  );
}

/** 단추 묶음에서 하나 고르기 (사용자 앱의 .seg와 같은 모양, 라디오라 키보드 ←→도 된다) */
export function Seg<K extends string>({ name, items, value, onChange }: { name: string; items: { key: K; label: string; icon: string }[]; value: K; onChange: (k: K) => void }) {
  return (
    <div className="seg admin-seg">
      {items.map((it) => (
        <label key={it.key} className="seg__item">
          <input type="radio" name={name} value={it.key} checked={value === it.key} onChange={() => onChange(it.key)} />
          <Icon d={it.icon} />
          {it.label}
        </label>
      ))}
    </div>
  );
}

type Row = { id: number; type: BenefitType; amount: string; months: string };
let rowSeq = 0;
const toRows = (list: PresetBenefit[], months: number): Row[] =>
  list.map((b) => ({ id: ++rowSeq, type: b.type, amount: String(b.amount), months: String(b.months ?? months) }));

/** 혜택 한 줄이 틀렸으면 그 이유 (서버와 같은 범위, BE benefit.rules.ts benefitError) */
function rowError(r: Row): string {
  const n = Number(r.amount);
  const m = Number(r.months);
  const b = BENEFIT[r.type];
  if (!Number.isInteger(n) || n < 1 || n > b.max) return `${b.label}: 1~${b.max.toLocaleString('ko-KR')} 사이 정수로 적어 주세요.`;
  if (r.type !== 'FREE_IMAGES' && r.type !== 'CREDIT' && (!Number.isInteger(m) || m < 1 || m > 24)) return `${b.label}: 기간은 1~24개월이에요.`;
  return '';
}
/** 종류를 고를 때 채우는 숫자: 크레딧은 원이라 장수 기본값(10)이 너무 작다 */
const defaultAmount = (t: BenefitType) => (t === 'CREDIT' ? '5000' : '10');
const rowBenefit = (r: Row) => ({ type: r.type, amount: Number(r.amount), months: r.type === 'FREE_IMAGES' || r.type === 'CREDIT' ? null : Number(r.months) });

/** 만들기 창. 다 만들면 같은 창이 '방금 만든 코드'로 바뀐다: 제품 키는 이때만 한눈에 받을 수 있어 복사·CSV를 바로 옆에 둔다 */
function CreateDialog({ initialKind, onClose, onMade }: { initialKind: Kind; onClose: () => void; onMade: () => void }) {
  const [kind, setKind] = useState<Kind>(initialKind);
  const [edition, setEdition] = useState<KeyEdition>('PRO');
  const [count, setCount] = useState('10');
  const [code, setCode] = useState('');
  const [maxUses, setMaxUses] = useState('');
  const [expires, setExpires] = useState('');
  const [note, setNote] = useState('');
  const [rows, setRows] = useState<Row[]>(() => toRows(PROMO_PRESET.benefits, PROMO_PRESET.months));
  // 제품 키의 기간: 숫자 + 단위. 판을 바꾸면 그 판의 [임시] 기본 기간으로 다시 채운다
  const [periodValue, setPeriodValue] = useState(String(EDITION_PRESETS.PRO.value));
  const [periodUnit, setPeriodUnit] = useState<Period['unit']>(EDITION_PRESETS.PRO.unit);
  const [made, setMade] = useState<Code[] | null>(null);
  const [copied, setCopied] = useState('');
  const act = useAction();
  const promo = kind === 'promo';
  // 판을 바꾸면 그 판의 기본 기간으로 다시 채운다 (판마다 기간이 다를 수 있어 이전 값을 남기면 헷갈린다)
  const pickEdition = (e: KeyEdition) => {
    setEdition(e);
    setPeriodValue(String(EDITION_PRESETS[e].value));
    setPeriodUnit(EDITION_PRESETS[e].unit);
  };
  const period: Period = { value: Number(periodValue), unit: periodUnit };
  const setRow = (id: number, patch: Partial<Row>) => setRows((rs) => rs.map((r) => (r.id === id ? { ...r, ...patch } : r)));
  const unused = TYPES.filter((t) => !rows.some((r) => r.type === t));
  // 서버와 같은 범위 (BE benefit.rules.ts benefitError · license.rules.ts periodError)
  const periodWrong =
    !Number.isInteger(period.value) || period.value < 1 || period.value > PERIOD_MAX[periodUnit]
      ? `기간은 1~${PERIOD_MAX[periodUnit]}${periodUnit === 'day' ? '일' : '개월'} 사이로 적어 주세요.`
      : '';
  const wrong = promo ? (rows.map(rowError).find(Boolean) ?? '') : periodWrong;

  const submit = () =>
    act.run(async () => {
      // 두 종류는 주는 것이 다르다: 프로모션 = 혜택, 제품 키 = 판 + 기간 (서버는 키에 혜택을 보내면 400)
      const body: Record<string, unknown> = { kind, note };
      if (promo) {
        body.benefits = rows.map(rowBenefit);
        if (code) body.code = code;
      } else {
        body.count = Number(count);
        body.edition = edition;
        body.period = period;
      }
      if (maxUses) body.maxUses = Number(maxUses);
      if (expires) body.expiresAt = new Date(`${expires}T23:59:59+09:00`).toISOString();
      setMade(await admin.post<Code[]>('/codes', body));
      onMade();
    });

  if (made)
    return (
      <Dialog open title="방금 만든 코드" onClose={onClose}>
        <p className="muted">
          {made[0]?.edition && <EditionChip edition={made[0].edition} />} {made[0]?.period && <b>{periodLabel(made[0].period)}</b>} {made.length}개를 만들었어요. 이 목록은 지금만 보여요. 복사하거나 CSV로 받아 두세요.
        </p>
        <div className="admin-keys" tabIndex={0} aria-label="만든 코드 목록">
          {made.map((c) => (
            <div key={c.code}>{c.display}</div>
          ))}
        </div>
        {copied && (
          <p className="muted" role="status">
            {copied}
          </p>
        )}
        <div className="actions">
          <button
            type="button"
            className="btn btn--quiet"
            onClick={() => {
              const rows = [
                ['코드', '종류', '요금제', '기간', '혜택', '안내 글', '최대 사용', '기한'],
                ...made.map((c) => [c.display, c.kind, c.edition ?? '', c.period ? periodLabel(c.period) : '', c.benefits.map((b) => b.label).join(' + '), c.note, c.maxUses ?? '', c.expiresAt ?? '']),
              ];
              const text = `\uFEFF${rows.map((r) => r.map(csvCell).join(',')).join('\r\n')}\r\n`; // BOM: 엑셀이 한글을 UTF-8로 읽게
              void download(new Blob([text], { type: 'text/csv;charset=utf-8' }), 'scenarie-new-codes.csv').catch(reportPlatformError);
            }}
          >
            <Icon d={I.download} />
            CSV로 받기
          </button>
          <button
            type="button"
            className="btn"
            onClick={() =>
              copyText(made.map((c) => c.display).join('\n')).then(
                () => setCopied('복사했어요.'),
                () => setCopied('복사하지 못했어요. 목록을 직접 골라 복사해 주세요.'),
              )
            }
          >
            <Icon d={I.copy} />
            모두 복사
          </button>
        </div>
      </Dialog>
    );

  return (
    <Dialog open title="코드 만들기" onClose={onClose} dirty={!!note.trim() || !!code}>
      <form
        className="admin-form"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        {/* 줄 1: 무엇을 만들지. 제품 키 = 종류 · 판 · 기간 세 칸, 프로모션 = 종류 · 코드 두 칸 (창 폭에 맞춰 고르게 나눈다) */}
        <div className={promo ? 'admin-grid' : 'admin-grid admin-grid--even3'}>
          <Cell label="종류" group>
            <Seg
              name="code-kind"
              items={[
                { key: 'promo' as Kind, label: '프로모션', icon: I.sparkles },
                { key: 'key' as Kind, label: '제품 키', icon: I.key },
              ]}
              value={kind}
              onChange={setKind}
            />
          </Cell>
          {promo ? (
            <Cell label="코드" hint="비우면 자동 10자 · 영문·숫자 4~32자">
              <input className="input admin-code" maxLength={32} autoComplete="off" placeholder="WELCOME2026" value={code} onChange={(e) => setCode(e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, ''))} />
            </Cell>
          ) : (
            <>
              <Cell label="요금제" group>
                <Seg name="code-edition" items={KEY_EDITIONS.map((e) => ({ key: e, label: EDITION[e], icon: EDITION_ICON[e] }))} value={edition} onChange={pickEdition} />
              </Cell>
              {/* 기간: 숫자 + 일/개월. 판을 고르면 [임시] 기본 기간이 채워진다 (editionPresets.ts) */}
              <div className="admin-cell" role="group" aria-label="기간">
                <span className="admin-cell__label">
                  기간
                  <span className="chip chip--small admin-chip admin-chip--honey">[임시] 기본값</span>
                </span>
                <span className="admin-period">
                  <input className="input num" inputMode="numeric"  aria-label={`기간 (${periodUnit === 'day' ? '일' : '개월'})`} value={periodValue} onChange={(e) => setPeriodValue(e.target.value)} required />
                  <Seg
                    name="code-period-unit"
                    items={[
                      { key: 'day' as const, label: '일', icon: I.clock },
                      { key: 'month' as const, label: '개월', icon: I.calendar },
                    ]}
                    value={periodUnit}
                    onChange={setPeriodUnit}
                  />
                </span>
              </div>
            </>
          )}
        </div>
        {/* 줄 2: 개수·횟수·기한. 같은 폭으로 한 줄에 (프로모션은 개수가 없어 두 칸) */}
        <div className={promo ? 'admin-grid' : 'admin-grid admin-grid--even3'}>
          {!promo && (
            <Cell label="개수" hint="1~1000">
              <input className="input num" inputMode="numeric" value={count} onChange={(e) => setCount(e.target.value)} required />
            </Cell>
          )}
          <Cell label="최대 사용" hint={promo ? '비우면 제한 없음' : '비우면 키마다 1회'}>
            <input className="input num" inputMode="numeric" placeholder={promo ? '제한 없음' : '1회'} value={maxUses} onChange={(e) => setMaxUses(e.target.value)} />
          </Cell>
          <Cell label="등록 기한" hint="그날 밤 12시까지 · 비우면 없음">
            {/* 시각까지 고를 일은 거의 없어 날짜만 고른다 (그날 23:59:59 한국 시간까지 등록 가능) */}
            <DateSelect label="등록 기한" value={expires} onChange={setExpires} />
          </Cell>
        </div>
        {/* 혜택은 프로모션 코드만. 한 줄 = 아이콘 · 종류 · 숫자 · 기간 · 빼기. 같은 종류는 한 번만 (서버도 막는다) */}
        {promo && (
          <div className="admin-benefits" role="group" aria-labelledby="benefits-label">
            <div className="admin-benefits__head">
              <span id="benefits-label" className="admin-cell__label">
                혜택
                <small>1~3개, 같은 종류는 하나</small>
              </span>
            </div>
            <div className="admin-brow admin-brow--head" aria-hidden="true">
              <span />
              <span>종류</span>
              <span>숫자</span>
              <span>기간</span>
              <span />
            </div>
            {rows.map((r) => {
              const b = BENEFIT[r.type];
              // 무료 장수·크레딧은 기간이 없다 (받는 순간 쓰는 것)
              const free = r.type === 'FREE_IMAGES' || r.type === 'CREDIT';
              return (
                <div key={r.id} className="admin-brow" title={b.help}>
                  <span className="admin-brow__icon" aria-hidden="true">
                    <Icon d={b.icon} />
                  </span>
                  <select className="input" aria-label="혜택 종류" value={r.type} onChange={(e) => setRow(r.id, { type: e.target.value as BenefitType, amount: defaultAmount(e.target.value as BenefitType), months: r.months || String(PROMO_PRESET.months) })}>
                    {TYPES.filter((t) => t === r.type || unused.includes(t)).map((t) => (
                      <option key={t} value={t}>
                        {BENEFIT[t].label}
                      </option>
                    ))}
                  </select>
                  <span className="admin-unit">
                    <input className="input num" inputMode="numeric" aria-label={`${b.label} 숫자 (${b.unit})`} value={r.amount} onChange={(e) => setRow(r.id, { amount: e.target.value })} required />
                    <i aria-hidden="true">{b.unit}</i>
                  </span>
                  <span className="admin-unit">
                    <input
                      className="input num"
                      inputMode="numeric"
                      aria-label="기간 (개월)"
                      disabled={free}
                      value={free ? '' : r.months}
                      placeholder={free ? '—' : ''}
                      onChange={(e) => setRow(r.id, { months: e.target.value })}
                      required={!free}
                    />
                    <i aria-hidden="true">개월</i>
                  </span>
                  <IconButton icon={I.close} label="혜택 빼기" disabled={rows.length === 1} onClick={() => setRows((rs) => rs.filter((x) => x.id !== r.id))} />
                </div>
              );
            })}
            {unused.length > 0 && (
              <button
                type="button"
                className="btn btn--quiet btn--small admin-benefits__add"
                onClick={() => setRows((rs) => [...rs, { id: ++rowSeq, type: unused[0], amount: defaultAmount(unused[0]), months: String(PROMO_PRESET.months) }])}
              >
                <Icon d={I.plus} />
                혜택 추가
              </button>
            )}
          </div>
        )}
        <Cell label="안내 글" hint={promo ? '사용자에게 혜택과 함께 보여요' : '사용자의 등록한 코드 목록에 보여요'}>
          <input className="input" maxLength={500} placeholder={promo ? '예: 출시 기념 혜택이에요' : '예: 2026 계약 라이선스'} value={note} onChange={(e) => setNote(e.target.value)} required />
        </Cell>
        {act.error && <ErrorLine text={act.error} />}
        {/* 아래 고정: 미리보기(사용자 화면·목록에 그대로 보이는 문장) + 단추. 창이 길어져도 늘 보인다 */}
        <div className="admin-foot">
          <p className={wrong ? 'error-line admin-foot__preview' : 'muted admin-foot__preview'} role="status">
            {wrong || (
              <>
                {promo ? (
                  rows.map((r) => <b key={r.id}>{benefitLabel(rowBenefit(r))}</b>)
                ) : (
                  <>
                    <EditionChip edition={edition} />
                    <b>{periodLabel(period)} 라이선스</b>
                  </>
                )}
              </>
            )}
          </p>
          <button type="button" className="btn btn--quiet" onClick={onClose}>
            취소
          </button>
          <button type="submit" className="btn" disabled={act.busy || !note.trim() || !!wrong} aria-busy={act.busy}>
            만들기
          </button>
        </div>
      </form>
    </Dialog>
  );
}

function RedemptionsDialog({ code, onClose }: { code: Code; onClose: () => void }) {
  const d = useLoad(() => admin.get<Redemption[]>(`/codes/${encodeURIComponent(code.code)}/redemptions`), [code.code]);
  const [ask, setAsk] = useState<ConfirmAsk | null>(null);
  const canRevoke = can(useMe().role, 'grantsRevoke'); // 지원(SUPPORT)은 보기만
  // 거두기: 이후 효과만 멈추고 지난 사용량은 그대로라 확인 창에서 그 말을 한 번 더 한다. 혜택마다 따로 거둔다
  const revoke = (r: Redemption, g: Grant) =>
    setAsk({
      title: '혜택 회수',
      question: `${r.name}님의 '${g.label}' 혜택을 회수할까요? 지금부터 적용되지 않고, 이미 쓴 내역은 그대로예요.`,
      confirmLabel: '회수',
      onConfirm: () => admin.post(`/grants/${encodeURIComponent(g.id)}/revoke`).then(d.reload),
    });
  return (
    <Dialog open title={`등록 기록 · ${code.display}`} onClose={onClose}>
      <p className="muted">
        {code.edition && <EditionChip edition={code.edition} />} {code.period ? `${periodLabel(code.period)} 라이선스` : code.benefits.map((b) => b.label).join(' · ')}
      </p>
      <Loaded state={d}>
        {(rows) =>
          rows.length === 0 ? (
            <p className="muted">아직 등록한 사람이 없어요.</p>
          ) : (
            <ul className="wing__list">
              {rows.map((r) => (
                <li key={`${r.userId}-${r.redeemedAt}`} className="admin-redemption">
                  <span className="admin-two admin-ellipsis">
                    {/* 혜택은 계정에 붙는다: 등록한 사람을 굵게 보인다 */}
                    <b>{r.name}</b>
                    <small>
                      {r.email} · {when(r.redeemedAt)}
                    </small>
                  </span>
                  {/* 제품 키: 이 등록으로 생긴 라이선스 기간 (같은 판 연장이면 끝이 이어 붙은 날짜) */}
                  {r.license && (
                    <ul className="plain admin-grants">
                      <li>
                        <span className="admin-two">
                          {/* 판은 다른 곳과 같은 아이콘 칩으로 (글자만 두면 같은 판이 화면마다 다르게 보였다) */}
                          <b>
                            <EditionChip edition={r.license.edition} /> {day(r.license.startsAt)} ~ {day(r.license.endsAt)}
                          </b>
                          {r.license.revokedAt && <small>{when(r.license.revokedAt)}에 종료</small>}
                        </span>
                        <Chip tone={LICENSE_STATUS[r.license.status].tone}>{LICENSE_STATUS[r.license.status].label}</Chip>
                      </li>
                    </ul>
                  )}
                  <ul className="plain admin-grants">
                    {r.grants.map((g) => (
                      <li key={g.id}>
                        <span className="admin-two">
                          <b>{g.label}</b>
                          <small>
                            {g.remaining !== null && `남은 ${num(g.remaining)}장`}
                            {g.endsAt && `${day(g.endsAt)} 전까지`}
                          </small>
                        </span>
                        <span className="admin-rowacts">
                          <Chip tone={GRANT_TONE[g.status]}>{GRANT_STATUS[g.status]}</Chip>
                          {canRevoke && g.status !== 'revoked' && <IconButton icon={I.lock} label="혜택 회수" tone="danger" onClick={() => revoke(r, g)} />}
                        </span>
                      </li>
                    ))}
                  </ul>
                </li>
              ))}
            </ul>
          )
        }
      </Loaded>
      <ConfirmDialog ask={ask} onClose={() => setAsk(null)} />
    </Dialog>
  );
}

/** 코드 화면 머리 요약 (GET /overview codes·licenses) */
function CodesKpis() {
  const o = useOverview().data;
  const n = (v: number | null | undefined) => (v == null ? '-' : v.toLocaleString('ko-KR'));
  return <Kpis items={[['지금 쓸 수 있는 코드', n(o?.codes.active)], ['7일 등록', n(o?.codes.redemptions7d)], ['유료 라이선스 계정', n(o && o.licenses.pro + o.licenses.max + o.licenses.enterprise)]]} />;
}

