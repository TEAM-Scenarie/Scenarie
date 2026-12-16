// 작업실 차단 목록 칸 (작업실 설정, 대표·관리자). 예전 WsMore.tsx에서 나눴다 (NotifyLevel.tsx 머리 주석)
import { api } from '../../core/api';
import { day } from '../../core/labels';
import { ConfirmButton, Loaded, useLoad } from '../../core/ui';

type Ban = { user: { id: string; name: string }; reason: string | null; bannedBy: { id: string; name: string }; createdAt: string };

/** 차단한 사람 목록 (대표·관리자). 풀면 다시 초대·링크로 들어올 수 있다 (자동으로 다시 넣지는 않는다) */
export function BanList({ wid }: { wid: string }) {
  const bans = useLoad(() => api.get<Ban[]>(`/workspaces/${wid}/bans`), [wid]);
  return (
    <div className="wing__box stack">
      <h3>차단한 사람</h3>
      <Loaded state={bans} rows={1}>
        {(bs) =>
          bs.length === 0 ? (
            <p className="muted">차단한 사람이 없어요. 팀원 목록의 ⋯ 메뉴에서 차단할 수 있어요.</p>
          ) : (
            <ul className="stack-sm" role="list">
              {bs.map((b) => (
                <li key={b.user.id} className="ws-line">
                  <b data-person={b.user.id}>{b.user.name}</b>
                  <span className="muted">
                    {day(b.createdAt)} · {b.bannedBy.name}
                    {b.reason ? ` · ${b.reason}` : ''}
                  </span>
                  <ConfirmButton label="차단 풀기" question={`${b.user.name}님 차단을 풀까요? 다시 초대받으면 들어올 수 있어요.`} confirmLabel="풀기" className="btn btn--quiet btn--small" onConfirm={() => api.del(`/workspaces/${wid}/bans/${b.user.id}`).then(bans.reload)} />
                </li>
              ))}
            </ul>
          )
        }
      </Loaded>
    </div>
  );
}
