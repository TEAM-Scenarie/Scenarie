// /invite/:code 초대 링크로 들어오는 화면. App.tsx가 lazy로 부른다: 링크를 연 사람만 받는 화면이라 첫 화면 JS에 넣지 않는다.
// 예전에는 WsMore.tsx 안에 있었는데, 사이드바가 같은 파일의 leaveWs를 바로 import해서 lazy가 듣지 않았다(빌드 경고 INEFFECTIVE_DYNAMIC_IMPORT, 감사 O5)
import { useState } from 'react';
import { WHY } from './inviteLinkWhy';
import { api, ApiError } from '../../core/api';
import { membershipChanged } from '../../core/membership';
import { Link, go } from '../../core/router';
import { ErrorLine, Loaded, Sheet, useAction, useLoad } from '../../core/ui';

type Preview = { valid: boolean; reason: string | null; workspace: { id: string; name: string; icon: string | null; memberCount: number } | null };

/** /invite/:code 초대 링크로 들어오기 (로그인한 사람). 들어오면 그 작업실을 고르고 홈으로 */
export function InviteLinkPage({ code, onJoined }: { code: string; onJoined: (wid: string) => Promise<void> | void }) {
  const p = useLoad(() => api.get<Preview>(`/invite-links/${encodeURIComponent(code)}`), [code]);
  const act = useAction();
  const [banned, setBanned] = useState(false);
  return (
    <Sheet title="작업실 초대">
      <Loaded state={p} rows={2}>
        {(v) =>
          !v.valid || !v.workspace ? (
            <div className="stack">
              <p>이 초대 링크는 쓸 수 없어요{v.reason ? ` (${WHY[v.reason] ?? '없는 링크'})` : ''}. 초대한 사람에게 새 링크를 받아 주세요.</p>
              <Link to="/" className="btn btn--quiet">홈으로</Link>
            </div>
          ) : (
            <div className="stack">
              <p>
                <b>{v.workspace.name}</b> 작업실에 팀원으로 들어갈까요? (지금 {v.workspace.memberCount}명)
              </p>
              {banned ? (
                <ErrorLine text="이 작업실에서 차단되어 들어갈 수 없어요." />
              ) : (
                act.error && <ErrorLine text={act.error} />
              )}
              <div className="actions actions--start">
                <button
                  type="button"
                  className="btn"
                  disabled={act.busy || banned}
                  onClick={() =>
                    void act.run(() =>
                      api.post<{ workspaceId: string }>(`/invite-links/${encodeURIComponent(code)}/join`).then(
                        async (r) => {
                          membershipChanged();
                          await onJoined(r.workspaceId);
                        },
                        (e) => {
                          if (e instanceof ApiError && e.code === 'BANNED_FROM_WORKSPACE') setBanned(true);
                          throw e;
                        },
                      ),
                    )
                  }
                >
                  들어가기
                </button>
                <button type="button" className="btn btn--quiet" onClick={() => go('/')}>
                  나중에
                </button>
              </div>
            </div>
          )
        }
      </Loaded>
    </Sheet>
  );
}
