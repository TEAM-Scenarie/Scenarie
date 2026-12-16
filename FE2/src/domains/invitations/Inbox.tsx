import { useEffect, useState } from 'react';
import { membershipChanged } from '../../core/membership';
import { ApiError, api, type Invitation } from '../../core/api';
import { ROLE, day } from '../../core/labels';
import { Link, go, settingsUrl } from '../../core/router';
import { Resend } from '../auth/Auth';
import { Empty, ErrorLine, I, Icon, Loaded, useAction, useLoad, PageHead } from '../../core/ui';
import { DeclineButton } from './DeclineButton';
import type { AcceptResult } from './InvitationPage';

/**
 * 나에게 온 초대: 팀 초대와 광고주 초대를 한곳에서.
 * onPick: 팀 초대를 수락하면 그 작업실로 옮겨 간다 (App의 작업실 고르기: 기억·홈 이동 포함). 디스코드가 수락한 서버를 바로 여는 것처럼
 */
export default function Inbox({ onChange, onPick }: { onChange: () => Promise<void>; onPick: (workspaceId: string) => void }) {
  const list = useLoad(() => api.get<Invitation[]>('/me/invitations'), []);
  const [stale, setStale] = useState(false);
  // 다른 탭이나 메일 링크에서 처리한 초대가 남지 않게, 창에 돌아오면 목록을 새로 받는다
  useEffect(() => {
    addEventListener('focus', list.reload);
    return () => removeEventListener('focus', list.reload);
  }, [list.reload]);
  return (
    <div className="container stack-xl">
      <PageHead title="받은 초대" lead="수락하면 그 팀이나 프로젝트에 바로 들어가요." />
      {stale && (
        <p className="notice" role="status">
          이미 처리됐거나 취소된 초대라 목록에서 뺐어요.
        </p>
      )}
      <Loaded state={list} rows={2}>
        {(is) =>
          is.length === 0 ? (
            // 초대받는 길을 알린다: 내 UID를 팀에 알려 주면 이메일 없이도 초대받는다. UID 보기·복사는 프로필에만 둔다 (입구를 하나로)
            <Empty title="받은 초대가 없어요" line="누군가 나를 팀이나 프로젝트에 초대하면 여기에 보여요. 내 UID를 알려 주면 초대받을 수 있어요.">
              <Link to={settingsUrl('profile')} className="btn btn--quiet">
                <Icon d={I.copy} />
                내 UID 보기
              </Link>
            </Empty>
          ) : (
            <ul className="invites" role="list">
              {is.map((i) => (
                <InviteCard
                  key={i.id}
                  i={i}
                  onDone={async (result) => {
                    await onChange();
                    if (result?.projectId) go(`/projects/${result.projectId}`);
                    else if (result?.workspaceId) onPick(result.workspaceId);
                    else list.reload();
                  }}
                  onStale={() => {
                    // 404 = 다른 곳에서 처리·취소·대체된 초대: 같은 죽은 카드를 남기지 않고 목록과 초대 수를 새로 받는다
                    setStale(true);
                    list.reload();
                    onChange().catch(() => undefined);
                  }}
                />
              ))}
            </ul>
          )
        }
      </Loaded>
    </div>
  );
}

export function InviteCard({ i, onDone, onStale }: { i: Invitation; onDone: (r: AcceptResult | null) => Promise<void>; onStale: () => void }) {
  const act = useAction();
  const [unverified, setUnverified] = useState(false);
  const client = i.type === 'PROJECT_CLIENT';
  const where = client ? (i.project?.title ?? '프로젝트') : i.workspace.name;
  // 수락·거절 요청과 뒤따르는 목록 갱신이 끝날 때까지 한 덩어리로 잠근다 (중간에 버튼이 다시 켜져 두 번 보내지 않게)
  const send = async (path: 'accept' | 'decline') => {
    try {
      const r = await api.post<AcceptResult | undefined>(`/me/invitations/${i.id}/${path}`);
      // 수락하면 새 작업실·'광고주로 받음' 프로젝트가 사이드바에 바로 보이게 (홈·설정 어느 카드에서 눌러도 같게)
      if (path === 'accept') membershipChanged();
      await onDone(r ?? null);
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) onStale();
      // 이메일 인증 전인 계정의 수락은 403 EMAIL_NOT_VERIFIED: 초대 링크 화면과 같이 그 자리에서 인증 메일을 다시 받게 한다 (초대 이메일 = 내 이메일)
      setUnverified(e instanceof ApiError && e.code === 'EMAIL_NOT_VERIFIED');
      throw e;
    }
  };
  return (
    <li className="invite stock">
      <div className="stack-sm">
        <h3>{where}</h3>
        <p>
          {i.invitedBy.name}님이 {client ? `${i.workspace.name}의 프로젝트에 광고주로` : `팀에 ${ROLE[i.role as 'MEMBER']}${i.role === 'MEMBER' ? '으로' : '로'}`} 초대했어요.
        </p>
        <p className="muted">{day(i.expiresAt)}까지 답할 수 있어요.</p>
      </div>
      <div className="actions actions--start">
        <button type="button" className="btn" disabled={act.busy} aria-busy={act.busy} onClick={() => act.run(() => send('accept'))}>
          <Icon d={I.check} />
          수락하기
        </button>
        {/* 한 번 더 묻기·수락 중 잠금은 DeclineButton 주석 참고 */}
        <DeclineButton where={where} disabled={act.busy} onConfirm={() => send('decline')} />
      </div>
      {act.error && <ErrorLine text={act.error} />}
      {unverified && <Resend initialEmail={i.email} />}
    </li>
  );
}
