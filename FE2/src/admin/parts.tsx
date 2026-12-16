// 관리자 화면들이 같이 쓰는 작은 조각: 화면 머리, 찾기 칸, 쪽 넘기기, 상태 칩, 사유를 받는 확인 창.
import { useState, type ReactNode } from 'react';
import { Dialog, ErrorLine, Field, I, Icon, IconButton, useAction, useLoad } from '../core/ui';
import { admin, type Meta } from './api';
import { copyText } from '../core/platform';

/** 화면 머리: 영어 머리말(data-en) + 한국어 제목 + 한 줄 설명. 사용자 앱의 화면 머리와 같은 짜임 */
export function Head({ en, title, lead, children }: { en: string; title: string; lead: string; children?: ReactNode }) {
  return (
    <div className="page-head">
      <div>
        <h1 data-en={en}>{title}</h1>
        <p className="lead">{lead}</p>
      </div>
      {children}
    </div>
  );
}

/**
 * 찾기 칸. 글자를 칠 때마다가 아니라 Enter(또는 돋보기)로 찾는다: 운영 DB에 글자마다 LIKE 검색을 보내지 않게
 */
/** 찾기 칸. extra = 돋보기 옆에 같은 크기로 붙일 단추 (예: 조건 거르기) */
export function Search({ placeholder, onSearch, extra }: { placeholder: string; onSearch: (q: string) => void; extra?: React.ReactNode }) {
  const [v, setV] = useState('');
  return (
    <form
      className="admin-search"
      role="search"
      onSubmit={(e) => {
        e.preventDefault();
        onSearch(v.trim());
      }}
    >
      <input className="input" type="search" maxLength={100} placeholder={placeholder} aria-label={placeholder} value={v} onChange={(e) => setV(e.target.value)} />
      <IconButton icon={I.search} label="찾기" type="submit" />
      {extra}
    </form>
  );
}

/** 쪽 넘기기 (meta가 있는 목록만). 전체 수를 같이 보여 지금 몇 개 중 어디인지 안다 */
export function Pager({ meta, onPage }: { meta?: Meta; onPage: (p: number) => void }) {
  if (!meta) return null;
  const last = Math.max(1, Math.ceil(meta.total / meta.size));
  return (
    <div className="admin-pager">
      <span className="muted num">
        전체 {meta.total.toLocaleString('ko-KR')}개 · {meta.page} / {last}쪽
      </span>
      <IconButton icon={I.chevronLeft} label="이전 쪽" disabled={meta.page <= 1} onClick={() => onPage(meta.page - 1)} />
      <IconButton icon={I.chevronRight} label="다음 쪽" disabled={meta.page >= last} onClick={() => onPage(meta.page + 1)} />
    </div>
  );
}

/** 상태 칩. tone은 app.css의 파스텔(tint-*)을 빌린다: 좋음 olive, 주의 honey, 멈춤 clay, 끝남 stone */
export function Chip({ tone, children }: { tone: 'olive' | 'honey' | 'clay' | 'stone'; children: ReactNode }) {
  return <span className={`chip chip--small admin-chip admin-chip--${tone}`}>{children}</span>;
}

/**
 * 사유(또는 금액 등)를 받고 실행하는 확인 창. 정지·취소·환불처럼 되돌리기 어려운 일은 이 창 하나에서 쓰고 누른다
 * (화면을 옮기지 않고 그 자리에 뜨는 창: 운영자 요청 "이동 대신 떠 있는 창")
 */
export function ReasonDialog({
  open,
  title,
  question,
  label,
  confirmLabel,
  danger = true,
  required = true,
  onClose,
  onConfirm,
}: {
  open: boolean;
  title: string;
  question: string;
  label: string;
  confirmLabel: string;
  danger?: boolean;
  required?: boolean;
  onClose: () => void;
  onConfirm: (reason: string) => Promise<unknown>;
}) {
  const [reason, setReason] = useState('');
  const act = useAction();
  const close = () => {
    setReason('');
    act.setError('');
    onClose();
  };
  return (
    <Dialog open={open} title={title} onClose={close} dirty={!!reason.trim()}>
      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault();
          if (required && !reason.trim()) return;
          void act.run(() => onConfirm(reason.trim())).then((ok) => ok && close());
        }}
      >
        <p>{question}</p>
        <Field label={label}>
          <textarea className="input" rows={3} maxLength={1000} value={reason} onChange={(e) => setReason(e.target.value)} required={required} />
        </Field>
        {act.error && <ErrorLine text={act.error} />}
        <div className="actions">
          <button type="button" className="btn btn--quiet" onClick={close}>
            취소
          </button>
          <button type="submit" className={danger ? 'btn btn--danger' : 'btn'} disabled={act.busy || (required && !reason.trim())} aria-busy={act.busy}>
            {confirmLabel}
          </button>
        </div>
      </form>
    </Dialog>
  );
}

/**
 * 눌러서 복사하는 글자 (UID·ID). 복사하면 잠깐 '복사했어요'로 바뀐다 (화면 읽기 프로그램에도 알린다)
 */
export function CopyText({ text, label = '복사' }: { text: string; label?: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      className="admin-copy"
      title={`${label}: ${text}`}
      onClick={(e) => {
        e.stopPropagation();
        void copyText(text).then(() => {
          setDone(true);
          setTimeout(() => setDone(false), 1500);
        }, () => undefined);
      }}
    >
      <span className="admin-copy__text">{text}</span>
      {/* 눌러서 복사된다는 걸 보이게 옆에 복사 아이콘 (글자만 있으면 복사 기능이 있는지 몰랐다). 복사하면 체크로 바뀐다 */}
      <Icon d={done ? I.check : I.copy} className="admin-copy__icon" />
      <span className="admin-copy__tip" aria-live="polite">
        {done ? '복사했어요' : ''}
      </span>
    </button>
  );
}

/** 상세 창 안의 이름–값 목록 */
export function Facts({ rows }: { rows: [string, ReactNode][] }) {
  return (
    <dl className="admin-facts">
      {rows.map(([k, v]) => (
        <div key={k}>
          <dt>{k}</dt>
          <dd>{v}</dd>
        </div>
      ))}
    </dl>
  );
}

/**
 * 목록 화면 머리의 요약 숫자 줄 (사용자·작업실·코드·오류·감사 기록·결제).
 * 표만 있으면 화면이 비어 보이고 '지금 상황'을 표를 다 읽어야 알았다 → 표 위에 큰 숫자 몇 개를 먼저 둔다 (dataviz: 차트 대신 숫자 칸).
 * 값은 개요와 같은 GET /overview 하나에서 읽는다 (화면마다 따로 세는 API를 만들지 않는다). null = 내 역할이 못 보는 숫자 → '-'
 */
export type OverviewNums = {
  users: { total: number; new7d: number; suspended: number };
  workspaces: { total: number; deleted: number };
  licenses: { pro: number; max: number; enterprise: number };
  codes: { active: number; redemptions7d: number };
  errors: { last24h: number };
  billing: { mrrKrw: number | null; pastDue: number | null; licensesEnding7d: number | null };
  audit: { changesToday: number; loginFailsToday: number; failIpsToday: number; topFailIps: { ip: string; count: number }[] } | null;
};
export const useOverview = () => useLoad(() => admin.get<OverviewNums>('/overview'), []);

export function Kpis({ items }: { items: [label: string, value: ReactNode, hint?: string][] }) {
  return (
    <ul className="plain admin-kpis">
      {items.map(([label, value, hint]) => (
        <li key={label} className="admin-kpi">
          <span className="admin-kpi__label">{label}</span>
          <b className="admin-kpi__value">{value ?? '-'}</b>
          {hint && <small className="admin-kpi__hint">{hint}</small>}
        </li>
      ))}
    </ul>
  );
}

