// 감사 기록 (소유자만): 관리자가 한 쓰기와 로그인 성공·실패를 최근 순으로. 사람·동작 종류·대상 id로 거른다.
// '조회 기록'으로 바꾸면 관리자가 본 일(목록·상세·내려받기)을 보여 준다: 누가·언제·어디서·무엇을·누구의 정보를 (BE admin-access-log.interceptor.ts,
// 개인정보의 안전성 확보조치 기준 제8조 접속기록). 대상 id로 거르면 그 사용자가 응답에 담긴 기록까지 나온다.
// 요약에는 비밀번호·인증 코드·토큰·제품 키 글자가 들어가지 않는다 (BE admin-policy.ts auditSummary)
import { useState } from 'react';
import { DateSelect } from '../../core/DateSelect';
import { Dialog, Empty, I, Icon, IconButton, Loaded, useLoad } from '../../core/ui';
import { admin, qs, when } from '../api';
import { changesOf, detailText, fieldLabel, fmt, sentence, targetText } from '../auditText';
import { copyText } from '../../core/platform';
import { Head, Kpis, Pager, Search, useOverview } from '../parts';
import type { AdminRow } from './Admins';

type AccessRow = {
  id: string;
  createdAt: string;
  admin: { id: string; username: string; name: string };
  action: 'read' | 'download' | 'write';
  method: string;
  path: string;
  targetId: string | null;
  query: Record<string, unknown> | null;
  subjects: string[];
  status: number;
  ip: string | null;
};
const ACCESS_ACTIONS: [string, string][] = [
  ['', '모든 업무'],
  ['read', '조회'],
  ['download', '내려받기'],
  ['write', '바꾸기'],
];

type Row = {
  id: string;
  createdAt: string;
  admin: { id: string; username: string; name: string } | null;
  action: string;
  targetType: string | null;
  targetId: string | null;
  summary: Record<string, unknown> | null;
  ip: string | null;
  // 대상의 사람이 읽는 이름·요청 id·브라우저 요약 (BE admin-audit.service.ts가 남길 때 붙인다. 예전 기록은 null)
  targetLabel: string | null;
  requestId: string | null;
  userAgent: string | null;
};

// 동작 종류 거르기 (서버는 앞부분 일치)
const GROUPS: [string, string][] = [
  ['', '모든 동작'],
  ['auth.', '로그인·보안'],
  ['admin.', '관리자 계정'],
  ['user.', '사용자'],
  ['account.', '요금제(계정)'],
  ['workspace.', '작업실'],
  ['code.', '코드'],
  ['grant.', '혜택'],
  ['plan.', '요금제'],
  ['billing.', '결제'], // 관리자 카드 환불(billing.refund): 회사 돈이 나가는 일이라 따로 모아 본다
  ['share_link.', '공유 링크'],
  ['system.', '긴급 설정'],
  ['notice.', '사이트 공지'],
  ['report.', '신고'],
  ['ai_model.', 'AI 모델'],
];

const ACTION: Record<string, string> = {
  'auth.login': '로그인',
  'auth.login.fail': '로그인 실패',
  'auth.lock': '계정 잠김',
  'auth.logout': '로그아웃',
  'auth.totp.enable': '2단계 인증 켬',
  'auth.password.change': '비밀번호 변경',
  'auth.bootstrap.fail': '첫 관리자 만들기 실패',
  'admin.bootstrap': '첫 관리자 만듦',
  'admin.create': '관리자 만듦',
  'admin.update': '관리자 정보 변경',
  'admin.disable': '관리자 비활성화',
  'admin.enable': '관리자 활성화',
  'admin.totp.reset': '2단계 인증 초기화',
  'admin.sessions.revoke': '관리자 세션 끊음',
  'user.suspend': '사용자 정지',
  'user.unsuspend': '사용자 정지 해제',
  'user.sessions.revoke': '사용자 세션 끊음',
  'account.usage': '사용량 설정',
  'account.license.grant': '라이선스 부여',
  'account.license.revoke': '라이선스 종료',
  'code.create': '코드 만듦',
  'code.disable': '코드 비활성화',
  'code.enable': '코드 다시 켬',
  'grant.revoke': '혜택 회수',
  'plan.put': '요금제 변경',
  'plan.price': '요금제 가격 변경',
  'ai_model.create': 'AI 모델 추가',
  'ai_model.update': 'AI 모델 변경',
  'billing.refund': '카드 환불',
  'account.credit': '크레딧 조정',
  'share_link.revoke': '공유 링크 사용 중지',
  'user.message': '쪽지 보냄',
  'system.switch': '긴급 설정 변경',
  'notice.create': '공지 씀',
  'notice.update': '공지 고침',
  'notice.delete': '공지 지움',
  'code.delete': '코드 지움',
  'plan.weekly_credit': '기본 제공 크레딧 변경',
  'account.weekly_credit': '계정 주간 크레딧 변경',
  'plan.limits': '요금제 한도 변경',
  'ai_model.delete': 'AI 모델 지움',
  'admin.profile.update': '내 계정 정보 변경',
  'report.update': '신고 처리',
  'report.hide': '신고된 쪽지 숨김',
};
const FILTER_ICON = 'M3 5h18l-7 8v6l-4 2v-8z'; // 깔때기 (필터·이 대상만 보기)
const FAIL = new Set(['auth.login.fail', 'auth.lock', 'auth.bootstrap.fail']);

/**
 * 감사 기록 한 줄의 '내용' 칸: 사람이 읽는 한 문장(auditText.ts sentence) + 펼치면 바뀐 칸의 전→후 표와 요청 정보 + 전체 복사.
 * 펼침은 <details>라 따로 상태를 두지 않는다 (줄마다 열고 닫기만 하면 된다)
 */
function AuditDetail({ row, label, open, onToggle }: { row: Row; label: string; open: boolean; onToggle: (open: boolean) => void }) {
  const [copied, setCopied] = useState(false);
  const changes = changesOf(row);
  return (
    // 줄 어디를 눌러도 펼치게 열림 상태는 위(줄)에서 쥔다. <details>의 기본 토글과 맞추려고 onToggle로 되돌려 준다
    <details className="audit-detail" open={open} onToggle={(e) => e.currentTarget.open !== open && onToggle(e.currentTarget.open)}>
      <summary>{sentence(row, label)}</summary>
      {changes.length > 0 && (
        <table className="audit-detail__changes">
          <thead>
            <tr>
              <th scope="col">칸</th>
              <th scope="col">전</th>
              <th scope="col">후</th>
            </tr>
          </thead>
          <tbody>
            {changes.map(([k, c]) => (
              <tr key={k}>
                <td>{fieldLabel(k)}</td>
                <td>{fmt(k, c.from)}</td>
                <td>{fmt(k, c.to)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <p className="muted audit-detail__meta">
        브라우저 {row.userAgent ?? '-'} · 요청 id <span className="admin-mono">{row.requestId ?? '-'}</span>
      </p>
      <button
        type="button"
        className="btn btn--quiet btn--small"
        onClick={() => void copyText(detailText(row, label)).then(() => (setCopied(true), setTimeout(() => setCopied(false), 1500)), () => undefined)}
      >
        <Icon d={copied ? I.check : I.copy} />
        {copied ? '복사했어요' : '자세한 내용 복사'}
      </button>
    </details>
  );
}

type Narrow = { from: string; to: string; result: string; ip: string; text: string };

// 필터 창 안의 칸들. 고치는 동안은 목록을 다시 읽지 않고, '적용'을 눌러야 한 번에 반영한다
function FilterForm({ kind, init, onApply }: { kind: 'audit' | 'access'; init: Narrow; onApply: (v: Narrow) => void }) {
  const [v, setV] = useState(init);
  const set = (p: Partial<Narrow>) => setV((o) => ({ ...o, ...p }));
  return (
    <form
      className="stack-sm audit-filter"
      onSubmit={(e) => {
        e.preventDefault();
        onApply({ ...v, ip: v.ip.trim(), text: v.text.trim() });
      }}
    >
      <div className="audit-filter__range">
        <DateSelect label="시작일" value={v.from} onChange={(x) => set({ from: x })} />
        <span aria-hidden="true">~</span>
        <DateSelect label="종료일" value={v.to} onChange={(x) => set({ to: x })} />
      </div>
      {kind === 'audit' && (
        <select className="input" aria-label="결과" value={v.result} onChange={(e) => set({ result: e.target.value })}>
          <option value="">성공·실패 모두</option>
          <option value="ok">성공만</option>
          <option value="fail">실패만</option>
        </select>
      )}
      <input className="input" maxLength={45} placeholder="IP (앞부분)" aria-label="IP 앞부분" value={v.ip} onChange={(e) => set({ ip: e.target.value })} />
      {kind === 'audit' && <input className="input" maxLength={100} placeholder="내용 글자 (예: 이메일·사유)" aria-label="내용 글자" value={v.text} onChange={(e) => set({ text: e.target.value })} />}
      <div className="audit-filter__foot">
        <button type="button" className="text-btn" onClick={() => setV({ from: '', to: '', result: '', ip: '', text: '' })}>
          모두 비우기
        </button>
        <button type="submit" className="btn btn--small">
          적용
        </button>
      </div>
    </form>
  );
}

export default function Audit() {
  // 바꾼 일(감사 기록) / 본 일(조회 기록)
  const [kind, setKind] = useState<'audit' | 'access'>('audit');
  const [adminId, setAdminId] = useState('');
  const [action, setAction] = useState('');
  const [target, setTarget] = useState('');
  // 펼친 줄들 (줄 클릭·요약 클릭 어느 쪽이든 같은 상태)
  const [openIds, setOpenIds] = useState<Set<string>>(() => new Set());
  const toggleOpen = (id: string) =>
    setOpenIds((s) => {
      const n = new Set(s);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });
  // 더 좁히기: 기간(한국 날짜, 포함)·결과(감사 기록만)·IP 앞부분·내용 글자(감사 기록만)
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [result, setResult] = useState('');
  const [ip, setIp] = useState('');
  const [text, setText] = useState('');
  const [page, setPage] = useState(1);
  const people = useLoad(() => admin.get<AdminRow[]>('/admins'), []);
  const narrow = { from, to, ip };
  const list = useLoad(
    () => (kind === 'audit' ? admin.list<Row>(`/audit${qs({ adminId, action, target, ...narrow, result, q: text, page, size: 50 })}`) : Promise.resolve(null)),
    [kind, adminId, action, target, from, to, ip, result, text, page],
  );
  const access = useLoad(
    () => (kind === 'access' ? admin.list<AccessRow>(`/audit/access${qs({ adminId, action, target, ...narrow, page, size: 50 })}`) : Promise.resolve(null)),
    [kind, adminId, action, target, from, to, ip, page],
  );
  const narrowCount = [from || to, result, ip, text].filter(Boolean).length;
  const narrowed = narrowCount > 0;
  const [filterOpen, setFilterOpen] = useState(false);
  const reset = () => setPage(1);
  return (
    <>
      {/* 머리 한 줄 = 제목·설명(왼쪽) + 도구(오른쪽: 종류·관리자·동작·대상 찾기·필터). 예전엔 도구가 세 줄로 흩어져 위가 비어 보였다 */}
      <Head
        en="Audit"
        title={kind === 'audit' ? '감사 기록' : '조회 기록'}
        lead={
          kind === 'audit'
            ? '관리자가 바꾼 일과 로그인을 최근 순으로 보여 줘요. 비밀번호·인증 코드·키 글자는 남기지 않아요.'
            : '관리자가 본 화면·내려받은 파일과, 그 응답에 담긴 사용자를 최근 순으로 보여 줘요. 2년 동안 남아요.'
        }
      >
        <div className="admin-headtools admin-headtools--row">
          <select
            className="input"
            aria-label="기록 종류"
            value={kind}
            onChange={(e) => (setKind(e.target.value as 'audit' | 'access'), setAction(''), reset())}
          >
            <option value="audit">바꾼 일 (감사 기록)</option>
            <option value="access">본 일 (조회 기록)</option>
          </select>
          <select className="input" aria-label="관리자" value={adminId} onChange={(e) => (setAdminId(e.target.value), reset())}>
            <option value="">모든 관리자</option>
            {people.data?.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
              </option>
            ))}
          </select>
          <select className="input" aria-label="동작 종류" value={action} onChange={(e) => (setAction(e.target.value), reset())}>
            {(kind === 'audit' ? GROUPS : ACCESS_ACTIONS).map(([k, label]) => (
              <option key={k} value={k}>
                {label}
              </option>
            ))}
          </select>
          <Search
            placeholder={kind === 'audit' ? '대상 id (사용자·작업실·코드)' : '대상 id (응답에 담긴 사용자도)'}
            onSearch={(v) => (setTarget(v), reset())}
            extra={
              // 더 좁히는 조건(기간·결과·IP·내용)은 돋보기 옆 같은 크기 단추 → 창. 켜진 조건이 있으면 눌린 모양
              <IconButton
                icon={FILTER_ICON}
                label={narrowed ? `필터 (${narrowCount}개 켜짐)` : '필터'}
                aria-pressed={narrowed}
                aria-haspopup="dialog"
                onClick={() => setFilterOpen(true)}
              />
            }
          />
        </div>
      </Head>
      <Dialog open={filterOpen} title="필터" onClose={() => setFilterOpen(false)}>
        <FilterForm
          kind={kind}
          init={{ from, to, result, ip, text }}
          onApply={(v) => (setFrom(v.from), setTo(v.to), setResult(v.result), setIp(v.ip), setText(v.text), reset(), setFilterOpen(false))}
        />
      </Dialog>
      {/* 켜진 조건은 지울 수 있는 칩 한 줄로 (예전 '대상 …만 보는 중' 문장 + 따로 떨어진 '필터 지우기') */}
      {(target || narrowed) && (
        <div className="admin-chips">
          {target && (
            <button type="button" className="chip admin-chip-x" onClick={() => (setTarget(''), reset())} aria-label={`대상 ${target} 조건 지우기`}>
              {/* 글자 사이 띄어쓰기를 문자열로 둔다: 요소 경계의 공백이 정리되면서 "대상01M7…"처럼 붙어 보였다 */}
              {'대상 '}
              <code className="admin-mono">{target}</code>
              {' ×'}
            </button>
          )}
          {(from || to) && <span className="chip">기간 {from || '…'} ~ {to || '…'}</span>}
          {result && <span className="chip">{result === 'fail' ? '실패만' : '성공만'}</span>}
          {ip && <span className="chip">IP {ip}</span>}
          {text && <span className="chip">내용 “{text}”</span>}
          {narrowed && (
            <button type="button" className="text-btn" onClick={() => (setFrom(''), setTo(''), setResult(''), setIp(''), setText(''), reset())}>
              필터 지우기
            </button>
          )}
        </div>
      )}
      {kind === 'audit' && <AuditKpis />}
      {kind === 'access' && (
        <Loaded state={access} rows={8}>
          {(r) =>
            !r || r.data.length === 0 ? (
              <Empty title="기록이 없어요" line="검색 조건을 바꿔 보세요." />
            ) : (
              <div className="admin-table admin-table--wrap" role="region" aria-label="감사 기록 표" tabIndex={0}>
                <table className="table">
                  <thead>
                    <tr>
                      <th scope="col">시각</th>
                      <th scope="col">관리자</th>
                      <th scope="col">업무</th>
                      <th scope="col">대상</th>
                      <th scope="col">담긴 사용자</th>
                      <th scope="col">IP</th>
                    </tr>
                  </thead>
                  <tbody>
                    {r.data.map((e) => (
                      <tr key={e.id}>
                        <td className="admin-nowrap">{when(e.createdAt)}</td>
                        <td>
                          <div className="admin-two">
                            <b>{e.admin.name}</b>
                            <small>{e.admin.username}</small>
                          </div>
                        </td>
                        <td>
                          <div className="admin-two">
                            <b className={e.status >= 400 ? 'admin-warn' : undefined}>
                              {ACCESS_ACTIONS.find(([k]) => k === e.action)?.[1] ?? e.action} · {e.status}
                            </b>
                            <small className="admin-mono">
                              {e.method} {e.path}
                              {e.query ? ` ${JSON.stringify(e.query)}` : ''}
                            </small>
                          </div>
                        </td>
                        <td>
                          {e.targetId ? (
                            <button type="button" className="text-btn admin-mono" title="이 대상만 보기" onClick={() => (setTarget(e.targetId!), reset())}>
                              {e.targetId}
                            </button>
                          ) : (
                            '-'
                          )}
                        </td>
                        <td className="admin-note">
                          {/* 응답에 담긴 사용자(처리한 정보주체). 많으면 앞 3명과 수만 */}
                          <small className="admin-mono">
                            {e.subjects.length === 0 ? '-' : `${e.subjects.slice(0, 3).join(', ')}${e.subjects.length > 3 ? ` 외 ${e.subjects.length - 3}명` : ''}`}
                          </small>
                        </td>
                        <td className="admin-mono admin-nowrap">
                          <small>{e.ip ?? '-'}</small>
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
      )}
      {kind === 'audit' && (
      <Loaded state={list} rows={8}>
        {(r) =>
          !r ? null :
          r.data.length === 0 ? (
            <Empty title="기록이 없어요" line="검색 조건을 바꿔 보세요." />
          ) : (
            <div className="admin-table admin-table--wrap" role="region" aria-label="감사 기록 표" tabIndex={0}>
              <table className="table">
                <thead>
                  <tr>
                    <th scope="col">시각</th>
                    <th scope="col">관리자</th>
                    <th scope="col">동작</th>
                    <th scope="col">대상</th>
                    <th scope="col">내용</th>
                    <th scope="col">IP</th>
                  </tr>
                </thead>
                <tbody>
                  {r.data.map((e) => (
                    // 줄을 누르면 내용이 펼쳐진다(예전엔 대상 id를 눌러 거르기가 먼저 걸려, 펼치려다 목록이 바뀌었다).
                    // 안의 단추·링크·요약 줄을 누른 것은 그 단추가 처리하게 둔다
                    <tr
                      key={e.id}
                      className="admin-clickable"
                      onClick={(ev) => !(ev.target as HTMLElement).closest('button, a, summary, input, select') && toggleOpen(e.id)}
                    >
                      <td className="admin-nowrap">{when(e.createdAt)}</td>
                      <td>
                        {e.admin ? (
                          <div className="admin-two">
                            <b>{e.admin.name}</b>
                            <small>{e.admin.username}</small>
                          </div>
                        ) : (
                          <span className="muted">{typeof e.summary?.username === 'string' ? e.summary.username : '-'}</span>
                        )}
                      </td>
                      <td>
                        <div className="admin-two">
                          <b className={FAIL.has(e.action) ? 'admin-warn' : undefined}>{ACTION[e.action] ?? e.action}</b>
                          <small className="admin-mono" title={e.action}>{e.action}</small>
                        </div>
                      </td>
                      <td>
                        {e.targetId ? (
                          <div className="admin-two">
                            {/* 사람이 읽는 이름을 위에, id는 아래 작게. 거르기는 옆의 작은 깔때기 단추로만 (id 글자를 눌러 거르면 펼치려던 줄이 사라졌다) */}
                            {targetText(e) !== e.targetId && <b title={targetText(e)}>{targetText(e)}</b>}
                            <span className="audit-target">
                              <small className="admin-mono" title={e.targetId}>{e.targetId}</small>
                              <IconButton icon={FILTER_ICON} label="이 대상만 보기" className="audit-target__filter" onClick={() => (setTarget(e.targetId!), reset())} />
                            </span>
                          </div>
                        ) : (
                          '-'
                        )}
                      </td>
                      <td className="admin-note">
                        <AuditDetail row={e} label={ACTION[e.action] ?? e.action} open={openIds.has(e.id)} onToggle={(o) => o !== openIds.has(e.id) && toggleOpen(e.id)} />
                      </td>
                      <td className="admin-mono admin-nowrap">
                        <small>{e.ip ?? '-'}</small>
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
      )}
    </>
  );
}

/** 감사 기록 머리 요약: 오늘 바꾼 일·로그인 실패·실패 IP 수 + 실패 많은 IP (GET /overview audit, 소유자만) */
function AuditKpis() {
  const a = useOverview().data?.audit;
  if (!a) return null;
  const top = a.topFailIps.map((t) => `${t.ip} ${t.count}회`).join(' · ');
  return (
    <Kpis
      items={[
        ['오늘 바꾼 일', a.changesToday.toLocaleString('ko-KR')],
        ['오늘 로그인 실패', a.loginFailsToday.toLocaleString('ko-KR')],
        ['실패한 IP', a.failIpsToday.toLocaleString('ko-KR'), top || undefined],
      ]}
    />
  );
}

