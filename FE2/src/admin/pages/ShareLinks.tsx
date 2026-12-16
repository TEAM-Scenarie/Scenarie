// 공유 링크: 팀이 로그인 없이 보라고 밖으로 보낸 링크(납품 회차·승인된 시안) 목록과 거두기.
// BE GET /api/share-links?active=&q=, POST /api/share-links/:id/revoke (admin.controller.ts). 보기 OPS·SUPPORT, 거두기 OPS (+OWNER).
// 왜 필요한가: 링크가 엉뚱한 곳에 퍼졌다는 신고가 오면 팀이 직접 취소할 때까지 기다리지 않고 운영자가 바로 막는다.
// 토큰·비밀번호는 서버가 돌려주지 않는다: 여기서는 어느 프로젝트의 어떤 링크인지, 얼마나 열렸는지만 본다
import { useState } from 'react';
import { ConfirmDialog, Empty, Loaded, Tabs, useLoad, type ConfirmAsk } from '../../core/ui';
import { admin, day, num, qs, when } from '../api';
import { Chip, Head, Pager, Search } from '../parts';
import { can } from '../roles';
import { useMe } from '../session';

type Row = {
  id: string;
  project: { id: string; title: string };
  target: 'delivery' | 'draft';
  owner: { id: string; name: string; email: string };
  active: boolean;
  hasPassword: boolean;
  viewCount: number;
  lastViewedAt: string | null;
  expiresAt: string;
  revokedAt: string | null;
  revokedReason: string | null;
  createdAt: string;
};

const STATE = (r: Row) =>
  r.active
    ? { label: '열림', tone: 'olive' as const }
    : r.revokedAt
      ? { label: r.revokedReason === 'ADMIN_REVOKED' ? '운영자가 사용 중지' : '취소됨', tone: 'stone' as const }
      : { label: '기간 끝남', tone: 'stone' as const };

export default function ShareLinks() {
  const me = useMe();
  const [active, setActive] = useState<'1' | '0'>('1');
  const [q, setQ] = useState('');
  const [page, setPage] = useState(1);
  const [ask, setAsk] = useState<ConfirmAsk | null>(null);
  const list = useLoad(() => admin.list<Row>(`/share-links${qs({ active, q, page, size: 50 })}`), [active, q, page]);
  return (
    <>
      <Head en="Share links" title="공유 링크" lead="외부에 공유한 납품물·시안 링크예요. 더 이상 공유하면 안 되는 링크는 여기서 사용을 중지할 수 있어요." />
      <div className="toolbar">
        <Tabs
          label="링크 상태"
          idPrefix="share-state"
          panelId="share-list"
          items={[
            { key: '1' as const, label: '열린 링크' },
            { key: '0' as const, label: '전체' },
          ]}
          value={active}
          onChange={(k) => (setActive(k), setPage(1))}
        />
        <Search placeholder="프로젝트 이름" onSearch={(v) => (setQ(v), setPage(1))} />
      </div>
      <div id="share-list" role="tabpanel" aria-labelledby={`share-state-${active}`}>
        <Loaded state={list} rows={4}>
          {(r) =>
            r.data.length === 0 ? (
              <Empty title="링크가 없어요" line={active === '1' ? '지금 열린 공유 링크가 없어요.' : '만든 공유 링크가 없어요.'} />
            ) : (
              <div className="admin-table" role="region" aria-label="공유 링크 목록 표" tabIndex={0}>
                <table className="table">
                  <thead>
                    <tr>
                      <th scope="col">프로젝트</th>
                      <th scope="col">만든 사람</th>
                      <th scope="col">상태</th>
                      <th scope="col" className="num">
                        조회 수
                      </th>
                      <th scope="col">만료일</th>
                      <th scope="col">
                        <span className="visually-hidden">할 일</span>
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {r.data.map((l) => {
                      const st = STATE(l);
                      return (
                        <tr key={l.id}>
                          <td>
                            <div className="admin-two">
                              <span>{l.project.title}</span>
                              <small>
                                {l.target === 'delivery' ? '납품' : '시안'}
                                {l.hasPassword && ' · 비밀번호'} · {when(l.createdAt)}
                              </small>
                            </div>
                          </td>
                          <td>
                            <div className="admin-two">
                              <span>{l.owner.name}</span>
                              <small>{l.owner.email}</small>
                            </div>
                          </td>
                          <td>
                            <Chip tone={st.tone}>{st.label}</Chip>
                          </td>
                          <td className="num">
                            {num(l.viewCount)}
                            {l.lastViewedAt && <small className="muted"> · {when(l.lastViewedAt)}</small>}
                          </td>
                          <td className="admin-nowrap">{day(l.expiresAt)}</td>
                          <td>
                            {l.active && can(me.role, 'shareLinksRevoke') && (
                              <button
                                type="button"
                                className="btn btn--small btn--quiet"
                                onClick={() =>
                                  setAsk({
                                    title: '링크 사용 중지',
                                    question: `'${l.project.title}' 프로젝트의 공유 링크 사용을 중지해요. 링크를 가진 사람도 더 이상 열 수 없고, 되돌릴 수 없어요.`,
                                    confirmLabel: '사용 중지',
                                    danger: true,
                                    onConfirm: () => admin.post(`/share-links/${l.id}/revoke`, {}).then(list.reload),
                                  })
                                }
                              >
                                사용 중지
                              </button>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
                <Pager meta={r.meta} onPage={setPage} />
              </div>
            )
          }
        </Loaded>
      </div>
      <ConfirmDialog ask={ask} onClose={() => setAsk(null)} />
    </>
  );
}
