// 신고: 사용자가 신고한 쪽지 (BE admin-reports.controller.ts). 보기는 모든 역할, 처리(처리됨·기각·숨기기)는 운영·지원·소유자.
// [개인정보]  운영자가 볼 수 있는 쪽지는 신고된 쪽지와 앞뒤 5개뿐이다. 받은편지함 전체를 여는 화면은 없다.
// 정지·운영팀 쪽지는 사용자 화면(⋯ 메뉴)에서 한다: 여기서는 신고당한 사람의 UID를 복사해 그 화면에서 찾는다
import { useState } from 'react';
import { Dialog, Empty, ErrorLine, Loaded, Tabs, useAction, useLoad } from '../../core/ui';
import { admin, qs, when } from '../api';
import { Chip, CopyText, Head, Pager } from '../parts';
import { can } from '../roles';
import { useMe } from '../session';

type Who = { userId: string; uid: string; name: string; email: string; status: string } | null;
type Report = {
  id: string;
  status: 'NEW' | 'RESOLVED' | 'DISMISSED';
  reason: 'SPAM' | 'ABUSE' | 'SCAM' | 'OTHER';
  memo: string | null;
  snapshot: string;
  note: string | null;
  reporter: Who;
  target: Who;
  createdAt: string;
  handledAt: string | null;
};
type Ctx = { messages: { id: string; from: 'target' | 'reporter'; text: string | null; hidden: boolean; at: string; reported?: boolean }[] };

const REASON: Record<Report['reason'], string> = { SPAM: '스팸', ABUSE: '욕설·괴롭힘', SCAM: '사기·피싱', OTHER: '기타' };
const STATUS: Record<Report['status'], { label: string; tone: 'honey' | 'olive' | 'stone' }> = {
  NEW: { label: '새로', tone: 'honey' },
  RESOLVED: { label: '처리됨', tone: 'olive' },
  DISMISSED: { label: '기각', tone: 'stone' },
};

export default function Reports() {
  const [status, setStatus] = useState<'NEW' | 'RESOLVED' | 'DISMISSED' | ''>('NEW');
  const [page, setPage] = useState(1);
  const [open, setOpen] = useState<Report | null>(null);
  const list = useLoad(() => admin.list<Report>(`/reports${qs({ status, page, size: 50 })}`), [status, page]);
  return (
    <>
      <Head en="Reports" title="신고" lead="사용자가 신고한 쪽지예요. 신고된 쪽지와 앞뒤 대화만 볼 수 있어요." />
      <div className="toolbar">
        <Tabs
          label="신고 상태"
          idPrefix="report-state"
          panelId="report-list"
          items={[
            { key: 'NEW' as const, label: '새로' },
            { key: 'RESOLVED' as const, label: '처리됨' },
            { key: 'DISMISSED' as const, label: '기각' },
            { key: '' as const, label: '전체' },
          ]}
          value={status}
          onChange={(k) => (setStatus(k), setPage(1))}
        />
      </div>
      <div id="report-list" role="tabpanel" aria-labelledby={`report-state-${status}`}>
        <Loaded state={list} rows={4}>
          {(r) =>
            r.data.length === 0 ? (
              <Empty title="신고가 없어요" line="이 상태의 신고가 없어요." />
            ) : (
              <div className="admin-table" role="region" aria-label="신고 목록 표" tabIndex={0}>
                <table className="table">
                  <thead>
                    <tr>
                      <th scope="col">신고 시각</th>
                      <th scope="col">사유</th>
                      <th scope="col">쪽지</th>
                      <th scope="col">신고한 사람 → 신고당한 사람</th>
                      <th scope="col">상태</th>
                    </tr>
                  </thead>
                  <tbody>
                    {r.data.map((x) => (
                      <tr key={x.id} className="admin-clickable" onClick={() => setOpen(x)}>
                        <td className="admin-nowrap">{when(x.createdAt)}</td>
                        <td>{REASON[x.reason]}</td>
                        <td className="admin-note">
                          <button type="button" className="text-btn" onClick={(e) => (e.stopPropagation(), setOpen(x))}>
                            {x.snapshot.length > 60 ? `${x.snapshot.slice(0, 60)}…` : x.snapshot}
                          </button>
                        </td>
                        <td className="admin-note">
                          {x.reporter?.name ?? '-'} → <b>{x.target?.name ?? '-'}</b>
                          <small>{x.target?.email}</small>
                        </td>
                        <td>
                          <Chip tone={STATUS[x.status].tone}>{STATUS[x.status].label}</Chip>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                <Pager meta={r.meta} onPage={setPage} />
              </div>
            )
          }
        </Loaded>
      </div>
      {open && <ReportDialog r={open} onClose={() => setOpen(null)} onDone={() => (setOpen(null), list.reload())} />}
    </>
  );
}

/** 신고 하나: 앞뒤 대화 + 처리 */
function ReportDialog({ r, onClose, onDone }: { r: Report; onClose: () => void; onDone: () => void }) {
  const me = useMe();
  const canAct = can(me.role, 'reports');
  const ctx = useLoad(() => admin.get<Ctx>(`/reports/${r.id}/context`), [r.id]);
  const [note, setNote] = useState(r.note ?? '');
  const act = useAction();
  const setStatus = (status: Report['status']) => void act.run(() => admin.patch(`/reports/${r.id}`, { status, note: note.trim() || undefined })).then((ok) => ok && onDone());
  const hide = () => void act.run(() => admin.post(`/reports/${r.id}/hide`)).then((ok) => ok && ctx.reload());
  return (
    <Dialog open title="신고 보기" onClose={onClose}>
      <div className="admin-report">
        <div className="admin-report__facts">
          <p>
            <b>{REASON[r.reason]}</b> · {when(r.createdAt)} · <Chip tone={STATUS[r.status].tone}>{STATUS[r.status].label}</Chip>
          </p>
          {r.memo && <p className="muted">신고 메모: {r.memo}</p>}
          <p>
            신고당한 사람: <b>{r.target?.name}</b> <span className="muted">{r.target?.email}</span>{' '}
            {r.target?.uid && <CopyText text={r.target.uid} label="UID 복사" />}
          </p>
          <p className="muted">정지·운영팀 쪽지는 '사용자' 화면에서 이 UID로 찾아 ⋯ 메뉴로 해요.</p>
        </div>
        <Loaded state={ctx} rows={3}>
          {(c) => (
            <ol className="admin-report__chat">
              {c.messages.map((m) => (
                <li key={m.id || 'reported'} className={`admin-report__msg${m.from === 'reporter' ? ' is-reporter' : ''}${m.reported ? ' is-reported' : ''}`}>
                  <small>
                    {m.from === 'target' ? r.target?.name : r.reporter?.name} · {when(m.at)}
                    {m.hidden && ' · 숨김'}
                  </small>
                  <span>{m.text ?? '(지운 쪽지)'}</span>
                </li>
              ))}
            </ol>
          )}
        </Loaded>
        {canAct && (
          <>
            <textarea className="input" rows={2} maxLength={1000} placeholder="처리 메모 (선택)" aria-label="처리 메모" value={note} onChange={(e) => setNote(e.target.value)} />
            {act.error && <ErrorLine text={act.error} />}
            <div className="actions">
              <button type="button" className="btn btn--quiet" disabled={act.busy} onClick={hide}>
                쪽지 숨기기
              </button>
              <button type="button" className="btn btn--quiet" disabled={act.busy} onClick={() => setStatus('DISMISSED')}>
                기각
              </button>
              <button type="button" className="btn" disabled={act.busy} onClick={() => setStatus('RESOLVED')}>
                처리됨
              </button>
            </div>
          </>
        )}
      </div>
    </Dialog>
  );
}
