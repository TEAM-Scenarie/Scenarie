// 작업실의 내 알림 단계 칸 (디스코드 서버 알림 설정과 같은 자리). Team.tsx(작업실 설정)가 끼워 쓴다.
// 예전 WsMore.tsx에서 나눴다: 칸마다 파일을 두어 고칠 곳을 바로 찾고, 링크 진입 화면(InviteLinkPage)이 따로 늦게 불리게
import { api } from '../../core/api';
import { ErrorLine, I, Icon, Loaded, useAction, useLoad } from '../../core/ui';

type Level = 'ALL' | 'MENTIONS' | 'MUTE';
const LEVELS: { v: Level; label: string; icon: string }[] = [
  { v: 'ALL', label: '모든 알림', icon: I.bell },
  { v: 'MENTIONS', label: '나에 관한 것만', icon: I.bell },
  { v: 'MUTE', label: '끄기', icon: I.bellOff },
];

/** 이 작업실의 내 알림 단계 (디스코드 서버 알림 설정). 프로젝트별 끄기와 함께 BE가 벨 알림을 만들 때 거른다 */
export function NotifyLevel({ wid }: { wid: string }) {
  const cur = useLoad(() => api.get<{ level: Level }>(`/workspaces/${wid}/notification-setting`), [wid]);
  const act = useAction();
  return (
    <div className="wing__box stack" id="ws-notify">
      <h3>알림</h3>
      <p className="muted">이 작업실에서 벨 알림을 얼마나 받을지 골라요. &lsquo;나에 관한 것만&rsquo;은 내 역할·담당·초대가 바뀔 때만 알려요.</p>
      <Loaded state={cur} rows={1}>
      {() => <div className="actions actions--start" role="group" aria-label="작업실 알림">
        {LEVELS.map((l) => (
          <button
            key={l.v}
            type="button"
            aria-pressed={cur.data?.level === l.v}
            className={cur.data?.level === l.v ? 'btn btn--small' : 'btn btn--quiet btn--small'}
            disabled={act.busy || !cur.data}
            onClick={() => void act.run(() => api.put(`/workspaces/${wid}/notification-setting`, { level: l.v }).then(cur.reload))}
          >
            <Icon d={l.icon} />
            {l.label}
          </button>
        ))}
      </div>}
      </Loaded>
      {act.error && <ErrorLine text={act.error} />}
    </div>
  );
}
