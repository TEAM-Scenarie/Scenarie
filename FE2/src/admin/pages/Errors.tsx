// 오류 보고: 사용자 화면에서 보낸 오류(FE2 core/reportError.ts → BE error-reports)를 최근 순으로 본다.
// 줄을 누르면 떠 있는 창에서 스택·브라우저·직전 화면·원인 짐작까지 보고, '복사'로 이슈·채팅에 붙일 보고서를 한 번에 가져간다
// (줄 끝의 복사 아이콘도 같은 보고서). 보고서 모양·원인 짐작은 순수 함수 ../errorReport.ts (테스트 있음)
import { useState } from 'react';
import { copyText } from '../../core/platform';
import { Dialog, Empty, I, Icon, IconButton, Loaded, useLoad } from '../../core/ui';
import { admin, num, qs, when } from '../api';
import { browserOf, formatReport, hintOf, kindLabel, type ErrorRow } from '../errorReport';
import { Head, Kpis, Pager, useOverview } from '../parts';

export default function Errors() {
  const [page, setPage] = useState(1);
  const [open, setOpen] = useState<ErrorRow | null>(null);
  const list = useLoad(() => admin.list<ErrorRow>(`/errors${qs({ page, size: 50 })}`), [page]);
  return (
    <>
      <Head en="Errors" title="오류" lead="사용자 화면에서 발생한 오류를 최근 발생 순으로 표시해요. 같은 오류는 하나로 묶어 표시해요. 줄을 누르면 자세히 보고 복사할 수 있어요." />
      <ErrKpis />
      <Loaded state={list} rows={6}>
        {(r) => {
          // 횟수 열은 서버가 count를 보낼 때만 (줄마다 다시 세지 않게 한 번만 본다)
          const counted = r.data.some((e) => e.count !== undefined);
          return r.data.length === 0 ? (
            <Empty title="오류가 없어요" line="사용자 화면에서 보낸 오류가 아직 없어요." />
          ) : (
            <div className="admin-table" role="region" aria-label="오류 목록 표" tabIndex={0}>
              <table className="table">
                <thead>
                  <tr>
                    <th scope="col">마지막 · 처음</th>
                    <th scope="col">내용</th>
                    <th scope="col">주소</th>
                    <th scope="col">사용자</th>
                    {counted && (
                      <th scope="col" className="num">
                        횟수
                      </th>
                    )}
                    <th scope="col">
                      <span className="visually-hidden">복사</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {r.data.map((e) => (
                    // 줄 전체를 눌러도 자세히 연다(마우스 지름길). 키보드는 줄 끝 '자세히' 단추로
                    <tr key={e.id} className="admin-row-click" onClick={() => setOpen(e)}>
                      <td className="admin-nowrap">
                        <div className="admin-two">
                          <span>{when(e.lastAt ?? e.createdAt)}</span>
                          {e.lastAt && <small>처음 {when(e.createdAt)}</small>}
                        </div>
                      </td>
                      <td className="admin-note">
                        <span className="admin-mono">{e.message}</span>
                        <small>
                          {[e.context?.chunk ? '화면 파일' : kindLabel(e.context?.kind), e.source, e.release].filter(Boolean).join(' · ')}
                        </small>
                      </td>
                      <td className="admin-note">{e.url ?? '-'}</td>
                      <td>{e.userId ? <code>{e.userEmail ?? e.userId}</code> : '-'}</td>
                      {counted && <td className="num">{num(e.count)}</td>}
                      <td>
                        {/* 다른 목록과 같은 줄 끝 단추 묶음: 자세히(👁)·복사. 내용 글자는 링크로 두지 않는다 */}
                        <div className="admin-rowacts">
                          <IconButton
                            icon={I.eye}
                            label="자세히"
                            onClick={(ev) => {
                              ev.stopPropagation();
                              setOpen(e);
                            }}
                          />
                          <CopyReport e={e} />
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <Pager meta={r.meta} onPage={setPage} />
            </div>
          );
        }}
      </Loaded>
      <Dialog open={!!open} title="오류 자세히" onClose={() => setOpen(null)}>
        {open && <ErrorDetail e={open} />}
      </Dialog>
    </>
  );
}

/** 오류 하나의 모든 정보. 맨 위 '원인 짐작' → 사실들 → 스택 순서 (먼저 판단, 그다음 근거) */
function ErrorDetail({ e }: { e: ErrorRow }) {
  const c = e.context ?? {};
  const hint = hintOf(e);
  const rows: [string, React.ReactNode][] = [
    ['종류', [c.name, c.chunk ? '화면 파일 로딩' : kindLabel(c.kind)].filter(Boolean).join(' · ')],
    ['오류 출처 · 배포 버전', [e.source, e.release].filter(Boolean).join(' · ')],
    ['횟수', e.count === undefined ? '' : `${num(e.count)}번`],
    ['처음 · 마지막', `${when(e.createdAt)}${e.lastAt ? ` · ${when(e.lastAt)}` : ''}`],
    ['주소', e.url],
    ['쿼리 이름', c.queryKeys?.join(', ')],
    ['직전 화면', c.routes?.join(' ← ')],
    ['브라우저', browserOf(e.userAgent)],
    ['화면 · 온라인', [c.screen, c.online === undefined ? '' : c.online ? '온라인' : '오프라인'].filter(Boolean).join(' · ')],
    ['페이지를 연 뒤', c.sinceLoadMs === undefined ? '' : `${Math.round(c.sinceLoadMs / 1000)}초`],
    ['사용자', e.userId ? <a href={`#/users?q=${encodeURIComponent(e.userId)}`}>{e.userEmail ?? e.userId}</a> : ''],
  ];
  return (
    <div className="stack-sm admin-error">
      <p className="admin-mono admin-error__msg">{e.message}</p>
      {hint && <p className="admin-error__hint">예상 원인: {hint}</p>}
      <dl className="admin-error__facts">
        {rows
          .filter(([, v]) => v !== '' && v !== null && v !== undefined)
          .map(([k, v]) => (
            <div key={k}>
              <dt>{k}</dt>
              <dd>{v}</dd>
            </div>
          ))}
      </dl>
      {e.stack && <pre className="admin-error__stack">{e.stack}</pre>}
      <div className="actions">
        <CopyReport e={e} big />
        <span className="muted">메시지·상황·스택을 한 번에 복사해요 (이슈·채팅에 붙여 넣기 좋게)</span>
      </div>
    </div>
  );
}

/**
 * 보고서 복사 단추. parts.tsx CopyText는 복사할 글자를 단추 안에 그대로 보여 줘서(UID용) 여러 줄 보고서에는 맞지 않는다:
 * 줄에서는 아이콘만, 창에서는 '복사' 글자 단추. 복사하면 잠깐 체크로 바뀐다 (줄 클릭이 창을 여는 것과 겹치지 않게 전파를 막는다)
 */
function CopyReport({ e, big = false }: { e: ErrorRow; big?: boolean }) {
  const [done, setDone] = useState(false);
  const copy = (ev: React.MouseEvent) => {
    ev.stopPropagation();
    void copyText(formatReport(e, location.origin)).then(() => {
      setDone(true);
      setTimeout(() => setDone(false), 1500);
    }, () => undefined);
  };
  return big ? (
    <button type="button" className="btn btn--small" onClick={copy}>
      <Icon d={done ? I.check : I.copy} />
      {done ? '복사했어요' : '복사'}
    </button>
  ) : (
    <IconButton icon={done ? I.check : I.copy} label={done ? '복사했어요' : '보고서 복사'} onClick={copy} />
  );
}

function ErrKpis() {
  const o = useOverview().data;
  return <Kpis items={[['24시간 안에 난 오류', n(o?.errors.last24h), '같은 오류는 하나로 셈']]} />;
}
const n = (v: number | null | undefined) => (v == null ? '-' : v.toLocaleString('ko-KR'));
