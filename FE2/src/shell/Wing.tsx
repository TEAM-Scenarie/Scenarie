import { useState } from 'react';
import { api, type Meta, type Project, type Ws } from '../core/api';
import { dueIn } from '../core/labels';
import { RecentList, type Log } from '../domains/projects/logSay';
import { InviteBox } from '../domains/home/InviteBox';
import { Link } from '../core/router';
import { I, Icon, Loaded, Tabs, useLoad } from '../core/ui';

/**
 * 모든 화면 오른쪽에 붙는 날개: 서버의 실제 데이터로만 채운다.
 * fresh(탭 복귀·목록 변경 신호)가 바뀔 때만 다시 받는다: 왼쪽 목록과 같은 때 새로 받아 두 칸의 숫자가 어긋나지 않게.
 * 화면 이동(path)마다 4개씩 다시 받던 것은 뺐다 (#1)
 */
export default function Wing({ ws, meUid, fresh }: { ws: Ws; meUid: string; fresh: number }) {
  // '진행 중'·'마감 지남'은 서버가 목록과 같은 범위로 센 meta.counts를 쓴다 (BE ?counts=true, #13).
  // 예전에는 개수만 보려고 같은 목록을 size=1로 두 번 더 불렀다 (overdue=true, status=CLOSED) — 요청 3개가 1개로
  const all = useLoad(async () => {
    const list = await api.list<Project>(`/workspaces/${ws.id}/projects?size=100&sort=dueDate&counts=true`);
    const meta = list.meta as (Meta & { counts?: { overdue: number; closed: number } }) | undefined;
    const total = meta?.total ?? list.data.length;
    return { ps: list.data, live: total - (meta?.counts?.closed ?? 0), overdue: meta?.counts?.overdue ?? 0 };
  }, [ws.id, fresh]);
  // meta.total까지 받아 5건 밖에 더 있을 때만 '더 보기'를 단다
  const feed = useLoad(
    () => (ws.role === 'MEMBER' ? Promise.resolve({ data: [], meta: undefined }) : api.list<Log & { project: { title: string } | null }>(`/workspaces/${ws.id}/activities?feed=1&size=5`)),
    [ws.id, ws.role, fresh],
  );
  const past = (p: Project) => !!dueIn(p.dueDate)?.endsWith('지남');
  // 지연은 BE overdue 필터와 같은 기준: 납품했거나(광고주 확인 대기) 끝난 건은 마감이 지나도 지연이 아니다
  const late = (p: Project) => p.status !== 'DELIVERED' && p.status !== 'CLOSED' && past(p);
  // 마감과 최근 소식은 한 칸에 탭으로 겹쳐 둔다: 날개는 모든 화면에 붙으니 짧게
  const [tab, setTab] = useState<'due' | 'feed'>('due');
  const showFeed = ws.role !== 'MEMBER';
  const now = showFeed ? tab : 'due';

  return (
    <aside className="wing" aria-label="한눈에 보는 정보">
      <section className="wing__box wing__box--board" aria-labelledby="wing-glance">
        <h2 data-en="Overview" id="wing-glance" className="wing__title">
          한눈에 보기
        </h2>
        <Loaded state={all} rows={2}>
          {({ ps, live: liveN, overdue }) => {
            const week = new Date();
            week.setDate(week.getDate() + 7);
            // 로컬(한국) 날짜로: toISOString은 UTC라 오전 9시 전에는 하루 짧게 잡혀 dueIn(로컬 자정 기준)과 어긋난다
            const soon = new Date(week.getTime() - week.getTimezoneOffset() * 60_000).toISOString().slice(0, 10);
            // shortcut: 아래 두 숫자는 받은 100개 안에서 센다. 진행 중이 100개를 넘는 작업실이 생기면 dueBefore·status 쿼리의 meta.total로 바꾼다
            const live = ps.filter((p) => p.status !== 'CLOSED');
            // 네 칸 모두 눌러 가는 링크로 맞춘다: 생김새가 같은데 둘만 눌리면 나머지를 눌러 보고 당황한다.
            // 목록 화면에 '이번 주'·'답 기다림' 보기가 없어 둘은 가장 가까운 진행 중 목록(마감 가까운 순이 기본)으로 보낸다
            const stats = [
              { label: '진행 중', n: liveN, to: '/projects' },
              { label: '마감 지남', n: overdue, to: '/projects?view=late' },
              { label: '이번 주 마감', n: live.filter((p) => p.dueDate && !past(p) && p.dueDate <= soon).length, to: '/projects' },
              { label: '광고주 답 기다림', n: live.filter((p) => p.status === 'REVIEW' || p.status === 'DELIVERED').length, to: '/projects' },
            ];
            return (
              <dl className="glance">
                {stats.map((s) => (
                  <div key={s.label}>
                    <dt>{s.label}</dt>
                    <dd className="figure">
                      <Link to={s.to}>{s.n}</Link>
                    </dd>
                  </div>
                ))}
              </dl>
            );
          }}
        </Loaded>
      </section>

      {/* 초대하기: 작업실 홈과 같은 칸. 프로젝트 목록 등 날개가 붙는 화면 어디서든 바로 초대를 시작한다 */}
      {/* 작업실마다 새로 띄운다: 앞 작업실의 프로젝트 선택이 남아 다른 팀 프로젝트로 초대가 가지 않게 */}
      <InviteBox key={ws.id} ws={ws} meUid={meUid} />
      <section className="wing__box" aria-labelledby={showFeed ? undefined : 'wing-due'} aria-label={showFeed ? '마감과 소식' : undefined}>
        {showFeed ? (
          <Tabs
            label="마감과 소식"
            items={[
              { key: 'due', label: '다가오는 마감', icon: I.calendar },
              { key: 'feed', label: '최근 소식', icon: I.bell },
            ]}
            value={now}
            onChange={setTab}
            idPrefix="wing-tab"
            panelId="wing-panel"
          />
        ) : (
          <h2 data-en="Upcoming" id="wing-due" className="wing__title">
            다가오는 마감
          </h2>
        )}
        <div role={showFeed ? 'tabpanel' : undefined} id="wing-panel" aria-labelledby={showFeed ? `wing-tab-${now}` : undefined}>
          {now === 'due' ? (
            <Loaded state={all} rows={3}>
              {({ ps }) => {
                const next = ps.filter((p) => p.status !== 'CLOSED' && p.dueDate).slice(0, 5);
                return next.length ? (
                  <ol className="wing__list">
                    {next.map((p) => (
                      <li key={p.id}>
                        <Link to={`/projects/${p.id}`}>{p.title}</Link>
                        <span className={late(p) ? 'is-late' : 'muted'}>{dueIn(p.dueDate)}</span>
                      </li>
                    ))}
                  </ol>
                ) : (
                  <p className="muted">마감일을 정한 프로젝트가 없어요.</p>
                );
              }}
            </Loaded>
          ) : (
            <Loaded state={feed} rows={3}>
              {({ data: logs, meta }) => (
                <>
                  <RecentList logs={logs} withProject />
                  {/* 날개는 5건만 보인다. 더 긴 소식은 홈 옆 칸의 '최근 소식'(관리자·대표에게는 첫 탭이라 바로 열린다)에서 더 불러온다 */}
                  {(meta?.total ?? 0) > logs.length && (
                    <Link to="/workspace" className="wing__more">
                      {/* '더 보기'만으로는 화면 읽기에서 어디로 가는지 모른다. 홈으로 옮겨 간다는 사실을 글자에 담는다 */}
                      홈에서 더 보기
                      <Icon d={I.chevronRight} />
                    </Link>
                  )}
                </>
              )}
            </Loaded>
          )}
        </div>
      </section>
    </aside>
  );
}
