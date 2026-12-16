// AI 모델: 팀원이 시안을 만들 때 고르는 이미지 모델 목록 (BE ai_models, GET·POST·PATCH·DELETE /api/ai-models).
// 공급사(모델 이름 앞부분 google/·openai/…)별 탭으로 나눠 본다. 지우기는 기본 모델이 아니면 언제나 된다: 이미 만든 시안은 모델·단가를 복사해 둔다
// 모델마다 장당 단가를 둔다. 단가를 비우면 기준 단가(모델별 참고 금액)로 청구한다. 둘 중 하나는 꼭 있어야 한다 (요금제마다 단가는 없다).
// 계정에 계약 단가가 있으면 모델 단가보다 그게 먼저이고, 할인 혜택은 모델 단가에도 같이 적용된다 (BE ai-model.rules.ts).
// '기본'으로 정한 켜진 모델이 고르지 않은 요청에 쓰인다. 기본이 없으면 서버 기본 모델(.env AI_IMAGE_MODEL)과 서버 기본 단가.
// 이미 만든 시안 버전은 만들 때의 모델·단가를 그대로 써서(재시도·고쳐서 새로 만들기 포함) 여기서 바꿔도 지난 시안은 안 바뀐다.
// 단가는 돈이라 바꾸기는 재무(FINANCE)·소유자만 (요금제 월 가격과 같은 권한). 다른 역할에게는 읽기 전용으로 보인다
import { useState } from 'react';
import { ConfirmDialog, Dialog, ErrorLine, I, Icon, IconButton, Loaded, Tabs, useLoad, type ConfirmAsk } from '../../core/ui';
import { admin, notNum, toNum, won } from '../api';
import { Head } from '../parts';
import { can } from '../roles';
import { useMe } from '../session';

type Model = {
  id: string;
  model: string;
  label: string;
  description: string | null;
  unitPriceKrw: number | null;
  listPriceKrw: number | null;
  enabled: boolean;
  isDefault: boolean;
  sortOrder: number;
};
type Row = { model: string; label: string; description: string; price: string; list: string; order: string; enabled: boolean; isDefault: boolean };

// 공급사 탭: 모델 이름의 '/' 앞부분으로 가른다 (google/gemini-…, openai/gpt-…). 모르는 공급사는 '기타'
type Vendor = 'all' | 'google' | 'openai' | 'other';
const VENDORS: { key: Vendor; label: string; prefix: string }[] = [
  { key: 'all', label: '전체', prefix: '' },
  { key: 'google', label: 'Google', prefix: 'google/' },
  { key: 'openai', label: 'OpenAI', prefix: 'openai/' },
  { key: 'other', label: '기타', prefix: '' },
];
const vendorOf = (model: string): Exclude<Vendor, 'all'> => {
  const head = model.split('/')[0]?.toLowerCase();
  return head === 'google' || head === 'openai' ? head : 'other';
};
// 마지막에 본 탭을 기억한다 (기기마다). 저장이 막혀도 '전체'로 동작한다
const TAB_KEY = 'scenarie.admin.ai-models.tab';
const readTab = (): Vendor => {
  try {
    const v = localStorage.getItem(TAB_KEY);
    return VENDORS.some((x) => x.key === v) ? (v as Vendor) : 'all';
  } catch {
    return 'all';
  }
};

const rowOf = (m?: Model): Row => ({
  model: m?.model ?? '',
  label: m?.label ?? '',
  description: m?.description ?? '',
  price: m?.unitPriceKrw == null ? '' : String(m.unitPriceKrw),
  list: m?.listPriceKrw == null ? '' : String(m.listPriceKrw),
  order: String(m?.sortOrder ?? 0),
  enabled: m?.enabled ?? true,
  isDefault: m?.isDefault ?? false,
});

export default function AiModels() {
  const d = useLoad(() => admin.get<Model[]>('/ai-models'), []);
  return (
    <>
      <Head en="AI models" title="AI 모델" lead="시안을 만들 때 고르는 이미지 모델과 모델별 장당 단가를 정해요. 단가를 비우면 기준 단가로 청구해요. 둘 중 하나는 꼭 적어야 해요." />
      <Loaded state={d} rows={3}>
        {(list) => <ModelTable list={list} onSaved={d.reload} />}
      </Loaded>
    </>
  );
}

function ModelTable({ list, onSaved }: { list: Model[]; onSaved: () => void }) {
  const me = useMe();
  const canEdit = can(me.role, 'planPrice');
  // 칸마다 고친 값. 키 '' = 새 모델 줄
  const [rows, setRows] = useState<Record<string, Row>>({});
  const [ask, setAsk] = useState<ConfirmAsk | null>(null);
  const [error, setError] = useState('');
  // 새 모델 칸은 늘 펼쳐 두면 화면이 길어져, '모델 추가' 단추로 띄우는 창 안에 둔다
  const [adding, setAdding] = useState(false);
  const [tab, setTabState] = useState<Vendor>(readTab);
  const setTab = (k: Vendor) => {
    setTabState(k);
    try {
      localStorage.setItem(TAB_KEY, k);
    } catch {
      /* 저장이 막혀도 이번 화면에서는 바뀐다 */
    }
  };
  const shown = tab === 'all' ? list : list.filter((m) => vendorOf(m.model) === tab);
  const row = (id: string, m?: Model) => rows[id] ?? rowOf(m);
  const set = (id: string, m: Model | undefined, patch: Partial<Row>) => setRows((r) => ({ ...r, [id]: { ...row(id, m), ...patch } }));

  const save = (id: string, m?: Model) => {
    const v = row(id, m);
    setError('');
    if (!v.model.trim() || !v.label.trim()) return setError('공급사 모델 이름과 화면에 표시할 이름을 입력해 주세요.');
    if (notNum(v.price) || notNum(v.list) || notNum(v.order)) return setError('단가·순서는 숫자만 넣어 주세요.');
    const body = {
      model: v.model.trim(),
      label: v.label.trim(),
      description: v.description.trim() || null,
      unitPriceKrw: toNum(v.price),
      listPriceKrw: toNum(v.list),
      sortOrder: Number(v.order) || 0,
      enabled: v.enabled,
      isDefault: v.isDefault,
    };
    // 둘 다 비우면 서버가 400으로 막는다 (요금제마다 단가가 없어 청구할 값이 없다). 먼저 여기서 알려 준다
    if (body.unitPriceKrw === null && body.listPriceKrw === null) return setError('장당 단가나 기준 단가 중 하나는 적어 주세요.');
    // 실제로 청구될 단가: 모델 단가 → 없으면 기준 단가 (BE ai-model.service.ts choiceOf와 같은 순서)
    const billed = body.unitPriceKrw !== null ? won(body.unitPriceKrw) : `기준 단가 ${won(body.listPriceKrw!)}`;
    const flags = `${body.isDefault ? ', 기본 모델' : ''}${body.enabled ? '' : ' (비활성)'}`;
    setAsk({
      title: m ? `${m.label} 저장` : '모델 추가',
      question:
        `${body.label}: 장당 ${billed}${flags}. ` +
        '다음 생성 요청부터 적용되고, 이미 만든 시안은 그대로예요.',
      confirmLabel: '저장',
      danger: false,
      onConfirm: () =>
        (m ? admin.patch(`/ai-models/${m.id}`, body) : admin.post('/ai-models', body)).then(() => {
          setRows((r) => {
            const next = { ...r };
            delete next[id];
            return next;
          });
          if (!m) setAdding(false);
          onSaved();
        }),
    });
  };

  // 지우기: 기본 모델은 서버가 400으로 막는다 (고르지 않은 요청이 갈 곳이 사라지니 다른 모델을 먼저 기본으로)
  const remove = (m: Model) => {
    setError('');
    if (m.isDefault) return setError(`${m.label}은(는) 기본 모델이라 지울 수 없어요. 다른 모델을 기본으로 정한 뒤 지워 주세요.`);
    setAsk({
      title: `${m.label} 지우기`,
      question: `${m.label} (${m.model})을(를) 목록에서 지워요. 이미 만든 시안과 청구 내역은 그대로예요. 되돌릴 수 없어요.`,
      confirmLabel: '지우기',
      onConfirm: () => admin.del(`/ai-models/${m.id}`).then(onSaved),
    });
  };

  // 모델 하나 = 한 줄 카드. 넓은 화면에서는 모든 칸이 한 줄에 들어가고, 좁으면 줄을 바꾼다 (칸마다 작은 이름표)
  const card = (id: string, m?: Model) => {
    const v = row(id, m);
    // 단가 칸을 비우면 기준 단가로 청구한다 (BE ai-model.service.ts choiceOf). 기준 단가도 없으면 저장할 수 없다
    const listNum = v.list.trim() === '' || notNum(v.list) ? null : Number(v.list);
    const priceHint = listNum === null ? '단가나 기준 단가 필수' : `약 ${won(listNum)} (비우면 이 금액)`;
    const field = (label: string, input: React.ReactNode, wide = false) => (
      <label className={wide ? 'admin-cell ai-model__wide' : 'admin-cell'}>
        <span className="admin-cell__label">{label}</span>
        {input}
      </label>
    );
    return (
      <section key={id || 'new'} className={m ? 'ai-model' : 'ai-model ai-model--new'} aria-label={m ? m.label : '새 모델'}>
        {m && (
          <h3 className="ai-model__title">
            {m.label}
            {m.isDefault && <span className="chip chip--small">기본</span>}
            {!m.enabled && <span className="chip chip--small">비활성</span>}
          </h3>
        )}
        <div className="ai-model__grid">
          {field('표시 이름', <input className="input" placeholder="예: GPT 이미지 2.6" readOnly={!canEdit} value={v.label} onChange={(e) => set(id, m, { label: e.target.value })} />)}
          {field('공급사 모델', <input className="input" placeholder="openai/gpt-image-2.6-flare" readOnly={!canEdit} value={v.model} onChange={(e) => set(id, m, { model: e.target.value })} />)}
          {field('짧은 설명 (선택)', <input className="input" placeholder="예: 라벨 글자가 깔끔해요" readOnly={!canEdit} value={v.description} onChange={(e) => set(id, m, { description: e.target.value })} />, true)}
          {field('기준 단가 (원)', <input className="input num" inputMode="decimal" placeholder="예: 85" readOnly={!canEdit} value={v.list} onChange={(e) => set(id, m, { list: e.target.value })} />)}
          {field('장당 단가 (원)', <input className="input num" inputMode="decimal" placeholder={priceHint} readOnly={!canEdit} value={v.price} onChange={(e) => set(id, m, { price: e.target.value })} />)}
          {field('순서', <input className="input num" inputMode="numeric" readOnly={!canEdit} value={v.order} onChange={(e) => set(id, m, { order: e.target.value })} />)}
        </div>
        <div className="ai-model__foot">
          <label className="check">
            <input type="checkbox" disabled={!canEdit} checked={v.enabled} onChange={(e) => set(id, m, { enabled: e.target.checked })} />
            켜기
          </label>
          <label className="check">
            <input type="checkbox" disabled={!canEdit} checked={v.isDefault} onChange={(e) => set(id, m, { isDefault: e.target.checked })} />
            기본 모델
          </label>
          {canEdit && m && <IconButton icon={I.trash} label={`${m.label} 지우기`} tone="danger" onClick={() => remove(m)} />}
          {canEdit && (
            <button type="button" className="btn btn--small" onClick={() => save(id, m)}>
              <Icon d={m ? I.save : I.plus} />
              {m ? '저장' : '추가'}
            </button>
          )}
        </div>
      </section>
    );
  };

  return (
    <div className="ai-models">
      {canEdit && (
        <div>
          <button
            type="button"
            className="btn btn--small"
            onClick={() => {
              // 공급사 탭 안에서 추가하면 모델 이름 앞부분을 미리 채운다 (google/·openai/)
              const prefix = VENDORS.find((x) => x.key === tab)?.prefix ?? '';
              setRows((r) => ({ ...r, '': { ...rowOf(), ...r[''], model: r['']?.model || prefix } }));
              setAdding(true);
            }}
          >
            <Icon d={I.plus} />
            모델 추가
          </button>
        </div>
      )}
      <Tabs
        label="공급사"
        idPrefix="ai-vendor"
        panelId="ai-vendor-panel"
        items={VENDORS.map((x) => ({ key: x.key, label: x.label, count: x.key === 'all' ? list.length : list.filter((m) => vendorOf(m.model) === x.key).length }))}
        value={tab}
        onChange={setTab}
      />
      <div id="ai-vendor-panel" role="tabpanel" aria-labelledby={`ai-vendor-${tab}`} className="ai-models">
        {shown.map((m) => card(m.id, m))}
        {list.length > 0 && shown.length === 0 && <p className="muted">이 공급사 모델이 없어요.</p>}
      </div>
      {adding && (
        <Dialog open title="모델 추가" onClose={() => setAdding(false)}>
          {card('')}
          {error && <ErrorLine text={error} />}
        </Dialog>
      )}
      {list.length === 0 && <p className="muted">아직 모델이 없어요. 지금은 모든 시안을 서버 기본 모델과 서버 기본 단가로 만들어요.</p>}
      {!canEdit && <p className="muted">모델 단가는 재무·소유자만 바꿔요.</p>}
      {error && <ErrorLine text={error} />}
      <ConfirmDialog ask={ask} onClose={() => setAsk(null)} />
    </div>
  );
}
